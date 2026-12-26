// Persistent local LRU cache for instant 0ms opening of synced photos & files.
// On Android: stores cached blobs in Directory.Cache/media_cache/ (up to 300 MB).
// On Web: keeps a small in-memory Map cache (up to 40 MB).
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';

const CACHE_DIR = 'media_cache';
const MAX_NATIVE_BYTES = 300 * 1024 * 1024;
const MAX_MEM_BYTES = 40 * 1024 * 1024;
const MAX_SINGLE_FILE = 40 * 1024 * 1024; // don't cache huge >40 MB videos in base64
const META_KEY = 'tele2drive_media_cache_meta_v1';

function safeKey(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || 'application/octet-stream' });
}

export class MediaCache {
  constructor() {
    this.isNative = Capacitor.isNativePlatform();
    this.mem = new Map(); // key -> { blob, size, at }
    this.memBytes = 0;
    this.uriMem = new Map(); // key -> converted file:// URL (zero base64!)
    this.meta = {}; // key -> { file, size, mime, at }
    this._totalBytes = 0;
    this._saveTimer = null;
    this._loadMeta();
  }

  _loadMeta() {
    try {
      const raw = localStorage.getItem(META_KEY);
      if (raw) this.meta = JSON.parse(raw) || {};
    } catch {
      this.meta = {};
    }
    this._recomputeTotal();
  }

  _recomputeTotal() {
    let sum = 0;
    for (const e of Object.values(this.meta)) sum += Number(e?.size) || 0;
    this._totalBytes = sum;
  }

  _saveMeta() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        localStorage.setItem(META_KEY, JSON.stringify(this.meta));
      } catch {}
    }, 1500);
  }

  _saveMetaNow() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    try {
      localStorage.setItem(META_KEY, JSON.stringify(this.meta));
    } catch {}
  }

  stats() {
    if (!this.isNative) {
      return { count: this.mem.size, bytes: this.memBytes };
    }
    return {
      count: Object.keys(this.meta).length,
      bytes: this._totalBytes,
    };
  }

  /**
   * Zero-copy native thumbnail URI (Capacitor.convertFileSrc) so Android WebView decodes
   * cached thumbnails natively in C++ off the JS main thread — zero atob(), zero Blob!
   */
  async getUri(rawKey) {
    if (!this.isNative) return null;
    const k = safeKey(rawKey);
    if (!k || !this.meta[k]) return null;
    const cached = this.uriMem.get(k);
    if (cached) {
      const entry = this.meta[k];
      if (entry && Date.now() - (entry.at || 0) > 60_000) {
        entry.at = Date.now();
        this._saveMeta();
      }
      return cached;
    }
    const entry = this.meta[k];
    try {
      const r = await Filesystem.getUri({
        path: `${CACHE_DIR}/${entry.file}`,
        directory: Directory.Cache,
      });
      if (r?.uri) {
        const url = Capacitor.convertFileSrc(r.uri);
        this.uriMem.set(k, url);
        if (Date.now() - (entry.at || 0) > 60_000) {
          entry.at = Date.now();
          this._saveMeta();
        }
        return url;
      }
    } catch {
      this._totalBytes = Math.max(0, this._totalBytes - (Number(entry.size) || 0));
      delete this.meta[k];
      this.uriMem.delete(k);
      this._saveMeta();
    }
    return null;
  }

  async get(rawKey, fallbackMime) {
    const k = safeKey(rawKey);
    if (!k) return null;

    // 1) Instant in-memory hit
    const m = this.mem.get(k);
    if (m) {
      m.at = Date.now();
      return m.blob;
    }

    // 2) Persistent Android disk cache hit
    if (this.isNative && this.meta[k]) {
      const entry = this.meta[k];
      try {
        const r = await Filesystem.readFile({
          path: `${CACHE_DIR}/${entry.file}`,
          directory: Directory.Cache,
        });
        if (r?.data) {
          const blob = base64ToBlob(r.data, entry.mime || fallbackMime);
          if (Date.now() - (entry.at || 0) > 60_000) {
            entry.at = Date.now();
            this._saveMeta();
          }
          this._putMem(k, blob);
          return blob;
        }
      } catch {
        this._totalBytes = Math.max(0, this._totalBytes - (Number(entry.size) || 0));
        delete this.meta[k];
        this.uriMem.delete(k);
        this._saveMeta();
      }
    }
    return null;
  }

  _putMem(k, blob) {
    if (!blob || blob.size > 15 * 1024 * 1024) return;
    if (this.mem.has(k)) {
      this.memBytes -= this.mem.get(k).size;
      this.mem.delete(k);
    }
    this.mem.set(k, { blob, size: blob.size, at: Date.now() });
    this.memBytes += blob.size;
    while (this.memBytes > MAX_MEM_BYTES && this.mem.size > 1) {
      const oldestKey = [...this.mem.entries()].sort((a, b) => a[1].at - b[1].at)[0][0];
      const old = this.mem.get(oldestKey);
      this.memBytes -= old.size;
      this.mem.delete(oldestKey);
    }
  }

  async put(rawKey, blob, mime) {
    const k = safeKey(rawKey);
    if (!k || !blob || blob.size === 0 || blob.size > MAX_SINGLE_FILE) return;
    this._putMem(k, blob);

    if (!this.isNative) return;
    try {
      const file = `${k}.bin`;
      const data = await blobToBase64(blob);
      await Filesystem.writeFile({
        path: `${CACHE_DIR}/${file}`,
        data,
        directory: Directory.Cache,
        recursive: true,
      });
      const prevSize = Number(this.meta[k]?.size) || 0;
      this.meta[k] = {
        file,
        size: blob.size,
        mime: mime || blob.type || 'application/octet-stream',
        at: Date.now(),
      };
      this._totalBytes = Math.max(0, this._totalBytes - prevSize) + blob.size;
      this.uriMem.delete(k);
      this._saveMeta();
      if (this._totalBytes > MAX_NATIVE_BYTES) {
        await this._evict();
      }
    } catch {}
  }

  async _evict() {
    if (this._totalBytes <= MAX_NATIVE_BYTES) return;
    const entries = Object.entries(this.meta);
    entries.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    for (const [k, e] of entries) {
      if (this._totalBytes <= MAX_NATIVE_BYTES * 0.85) break;
      try {
        await Filesystem.deleteFile({ path: `${CACHE_DIR}/${e.file}`, directory: Directory.Cache });
      } catch {}
      this._totalBytes = Math.max(0, this._totalBytes - (Number(e.size) || 0));
      delete this.meta[k];
      this.uriMem.delete(k);
    }
    this._saveMeta();
  }

  async clear() {
    this.mem.clear();
    this.memBytes = 0;
    this.uriMem.clear();
    this.meta = {};
    this._totalBytes = 0;
    this._saveMetaNow();
    if (!this.isNative) return;
    try {
      await Filesystem.rmdir({
        path: CACHE_DIR,
        directory: Directory.Cache,
        recursive: true,
      });
    } catch {}
  }
}
