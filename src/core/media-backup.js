// Auto Sync Manager: scans selected Android MediaStore albums and uploads new
// photos/videos to MeghSilo. Optional Background Sync keeps an Android Foreground
// Service running while large batches upload after leaving the app.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { norm } from './index-store.js';
import { nomeSeguro } from './sync.js';
import { base64ToBytes } from './crypto-vault.js';

const MediaBackup = registerPlugin('MediaBackup');

const DEFAULT_SETTINGS = {
  enabled: false,
  paused: false,
  backgroundSync: false,
  wifiOnly: true,
  includeVideos: false,
  destFolder: '/Mobile Photos',
  albumIds: [],
  albumNames: {},
  lastRun: null,
};

function ledgerKey(item) {
  return `${item.id}|${item.size}|${item.dateModified}`;
}

function monthFolder(tsMs) {
  const d = new Date(tsMs || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function isNativeMediaAvailable() {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export class MediaBackupManager {
  constructor(engine) {
    this.e = engine;
    this.ledger = {};
    this._pathToUri = new Map();
    this.albums = [];
    this.running = false;
    this.cancelled = false;
    this.forceReupload = false;
    this.progress = null; // { done, total, currentName, uploaded, failed, skipped }
    this.permissionGranted = false;
    this.partialOnly = false;
    this.lastStatus = '';
    this._bgActive = false;
    this._runPromise = null;
  }

  get settings() {
    if (!this.e.config.mediaBackup) {
      this.e.config.mediaBackup = { ...DEFAULT_SETTINGS };
    }
    return { ...DEFAULT_SETTINGS, ...this.e.config.mediaBackup };
  }

  info() {
    const s = this.settings;
    return {
      available: isNativeMediaAvailable(),
      enabled: !!s.enabled,
      paused: !!s.paused,
      backgroundSync: !!s.backgroundSync,
      wifiOnly: s.wifiOnly !== false,
      includeVideos: !!s.includeVideos,
      destFolder: s.destFolder || '/Mobile Photos',
      albumIds: Array.isArray(s.albumIds) ? s.albumIds : [],
      albumNames: s.albumNames && typeof s.albumNames === 'object' ? s.albumNames : {},
      lastRun: s.lastRun || null,
      backedUpCount: Object.keys(this.ledger).length,
      albums: this.albums,
      permissionGranted: this.permissionGranted,
      partialOnly: this.partialOnly,
      running: this.running,
      progress: this.progress,
      lastStatus: this.lastStatus,
    };
  }

  _rebuildPathIndex() {
    this._pathToUri.clear();
    for (const e of Object.values(this.ledger)) {
      if (e && e.path && e.uri) this._pathToUri.set(e.path, e.uri);
    }
  }

  async init() {
    this.ledger = await this.e.storage.loadBackupLedger();
    this._rebuildPathIndex();
    if (!isNativeMediaAvailable()) return;
    try {
      const st = await MediaBackup.checkStatus();
      this.permissionGranted = !!st.granted;
      this.partialOnly = !!st.partial;
    } catch {}
  }

  async updateSettings(patch) {
    const prevIds = new Set(this.settings.albumIds || []);
    this.e.config.mediaBackup = { ...this.settings, ...patch };
    if (patch && Array.isArray(patch.albumIds)) {
      const nextIds = new Set(patch.albumIds);
      const removedAny = [...prevIds].some((id) => !nextIds.has(id));
      if (removedAny && this.running) {
        this.cancelled = true;
        this.lastStatus = 'Updated folder selection — stopped previous backup.';
      }
      if (!nextIds.size) {
        clearTimeout(this._autoTimer);
      }
    }
    if (patch && patch.backgroundSync === false) {
      await this._stopBgService();
    } else if (patch && patch.backgroundSync === true && this.running && !this._bgActive) {
      const done = this.progress?.done || 0;
      const total = this.progress?.total || 0;
      await this._startBgService('MeghSilo Background Sync', total ? `Uploading ${done}/${total}...` : 'Syncing photos & videos...', done, total);
    }
    await this.e._saveConfig();
    this.e._emit();
  }

  async requestNotificationPermission() {
    if (!isNativeMediaAvailable()) return { granted: false };
    try {
      return await MediaBackup.requestNotificationPermission();
    } catch {
      return { granted: false };
    }
  }

  async _startBgService(title, text, done = 0, total = 0) {
    if (!isNativeMediaAvailable() || !this.settings.backgroundSync) return;
    try {
      const r = await MediaBackup.startBackgroundService({ title, text, done, total });
      this._bgActive = !!r?.started;
    } catch {
      this._bgActive = false;
    }
  }

  _updateBgService(title, text, done = 0, total = 0) {
    if (!isNativeMediaAvailable() || !this._bgActive) return;
    MediaBackup.updateBackgroundService({ title, text, done, total }).catch(() => {});
  }

  async _stopBgService() {
    if (!isNativeMediaAvailable() || !this._bgActive) return;
    this._bgActive = false;
    try {
      await MediaBackup.stopBackgroundService();
    } catch {}
  }

  async requestPermission() {
    if (!isNativeMediaAvailable()) throw new Error('Photos auto-backup is available on Android.');
    const r = await MediaBackup.requestMediaPermissions();
    this.permissionGranted = !!r.granted;
    this.partialOnly = !!r.partial;
    this.e._emit();
    return r;
  }

  async loadAlbums() {
    if (!isNativeMediaAvailable()) return [];
    if (!this.permissionGranted) {
      const perm = await this.requestPermission();
      if (!perm.granted) throw new Error('Photos permission denied.');
    }
    const r = await MediaBackup.listAlbums({ includeVideos: this.settings.includeVideos });
    this.albums = r.albums || [];
    // Update stored display names for already-selected albums without auto-selecting unwanted ones
    const names = { ...(this.settings.albumNames || {}) };
    for (const a of this.albums) names[a.id] = a.name;
    await this.updateSettings({ albumNames: names });
    this.e._emit();
    return this.albums;
  }

  cancel() {
    if (this.running) {
      this.cancelled = true;
      this.lastStatus = 'Stopping backup...';
      this.e._emit();
    }
  }

  async pause() {
    clearTimeout(this._autoTimer);
    if (this.running) {
      this.cancelled = true;
      this.lastStatus = 'Pausing backup...';
    } else {
      this.lastStatus = 'Sync paused. Tap Resume to scan & upload new files.';
    }
    await this.updateSettings({ paused: true });
    this.e._emit();
  }

  async resume() {
    if (this.settings.paused) {
      await this.updateSettings({ paused: false });
    }
    if (this.running && this.cancelled && this._runPromise) {
      await this._runPromise.catch(() => {});
    }
    this.lastStatus = 'Resuming — checking for new files...';
    this.e._emit();
    return this.runBackup({ manual: true });
  }

  async syncNow() {
    if (this.settings.paused) {
      await this.updateSettings({ paused: false });
    }
    if (this.running && this.cancelled && this._runPromise) {
      await this._runPromise.catch(() => {});
    }
    return this.runBackup({ manual: true });
  }

  async resetLedger() {
    this.ledger = {};
    this._pathToUri.clear();
    this.forceReupload = true;
    await this.e.storage.saveBackupLedger(this.ledger);
    this.lastStatus = 'Backup history cleared. Tap Backup Now to re-upload clean copies.';
    this.e.log('Photos backup history cleared for clean re-upload.');
    this.e._emit();
  }

  /** Instant O(1) local read if a remote file path was backed up from this phone. */
  async readLocalIfBackedUp(remotePath, mime, maxBytes = 25 * 1024 * 1024) {
    if (!isNativeMediaAvailable()) return null;
    const uri = this._pathToUri.get(remotePath);
    if (!uri) return null;
    try {
      const r = await MediaBackup.readUriBase64({ uri, maxBytes });
      if (!r?.data) return null;
      const bytes = base64ToBytes(r.data);
      return new Blob([bytes], { type: mime || 'application/octet-stream' });
    } catch {
      return null;
    }
  }

  scheduleAutoRun(delayMs = 1500) {
    clearTimeout(this._autoTimer);
    if (!this.settings.enabled || this.settings.paused || !this.settings.albumIds.length) return;
    this._autoTimer = setTimeout(() => {
      if (!this.running && !this.settings.paused && this.e.tg && this.e.tg.peer) {
        this.runBackup({ manual: false }).catch(() => {});
      }
    }, delayMs);
  }

  async runBackup({ manual = false } = {}) {
    if (!isNativeMediaAvailable() || this.running || !this.e.tg || !this.e.tg.peer) return 0;
    const s = this.settings;
    if (!manual && (!s.enabled || s.paused)) return 0;
    if (!s.albumIds.length) {
      if (manual) this.lastStatus = 'Select at least one album first.';
      this.e._emit();
      return 0;
    }

    try {
      const st = await MediaBackup.checkStatus();
      this.permissionGranted = !!st.granted;
      this.partialOnly = !!st.partial;
      if (!st.granted) {
        if (manual) {
          const p = await this.requestPermission();
          if (!p.granted) {
            this.lastStatus = 'Photos permission is required.';
            this.e._emit();
            return 0;
          }
        } else {
          return 0;
        }
      }
      if (s.wifiOnly && !st.isWifi) {
        this.lastStatus = 'Waiting for Wi-Fi (turn on "Mobile Data & Wi-Fi" to use cellular).';
        this.e._emit();
        return 0;
      }
    } catch (e) {
      if (manual) this.lastStatus = e.message;
      this.e._emit();
      return 0;
    }

    this.running = true;
    this.cancelled = false;
    this.progress = { done: 0, total: 0, currentName: 'Scanning gallery...', uploaded: 0, failed: 0, skipped: 0 };
    this.lastStatus = `Scanning ${s.albumIds.length} album(s)...`;
    this.e._emit();

    const task = this._executeBackup(s);
    this._runPromise = task;
    return task;
  }

  async _executeBackup(s) {

    let uploaded = 0;
    let failed = 0;
    try {
      const res = await MediaBackup.listMedia({
        albumIds: s.albumIds,
        includeVideos: s.includeVideos,
        perAlbumLimit: 1500,
      });
      const all = res.items || [];
      const queue = all.filter((it) => !this.ledger[ledgerKey(it)]);
      const skipped = all.length - queue.length;

      if (!queue.length) {
        this.lastStatus = `Checked ${s.albumIds.length} album(s): all ${all.length} item(s) already backed up.`;
        await this.updateSettings({ lastRun: Date.now() });
        return 0;
      }

      this.progress = { done: 0, total: queue.length, currentName: '', uploaded: 0, failed: 0, skipped };
      this.e.log(`Photos backup: ${queue.length} new item(s) to upload.`);
      this.e._emit();
      if (s.backgroundSync) {
        await this._startBgService(
          'MeghSilo Background Sync',
          `Preparing ${queue.length} item(s)...`,
          0,
          queue.length
        );
      }

      const baseDir = norm(s.destFolder || '/Mobile Photos');
      this.e.index.mkdirp(baseDir, true);

      for (let i = 0; i < queue.length; i++) {
        if (this.cancelled) break;
        // Re-check Wi-Fi mid-run if enabled
        if (s.wifiOnly && i > 0 && i % 3 === 0) {
          const net = await MediaBackup.getNetworkInfo().catch(() => ({ isWifi: true }));
          if (!net.isWifi) {
            this.lastStatus = 'Paused: switched off Wi-Fi (turn on "Mobile Data & Wi-Fi" to continue).';
            this.e.log(this.lastStatus);
            break;
          }
        }
        const item = queue[i];
        this.progress.currentName = item.name;
        this.progress.done = i;
        this.e._emit();
        if (this._bgActive) {
          this._updateBgService(
            `MeghSilo Sync (${i + 1}/${queue.length})`,
            item.name,
            i,
            queue.length
          );
        }

        const albumName = nomeSeguro(item.album, 'Album');
        const month = monthFolder(item.dateModified);
        const targetDir = norm(`${baseDir}/${albumName}/${month}`);
        this.e.index.mkdirp(targetDir, true);
        const safeFile = nomeSeguro(item.name, item.isVideo ? 'video.mp4' : 'photo.jpg');
        const remotePath = norm(`${targetDir}/${safeFile}`);

        try {
          // If the exact path already exists with the same size (and not forcing a clean re-upload),
          // link it in the ledger with the local URI for 0ms instant preview.
          if (!this.forceReupload) {
            const existing = this.e.index.get(remotePath);
            if (existing && existing.type === 'file' && Number(existing.size) === Number(item.size)) {
              this.ledger[ledgerKey(item)] = { path: remotePath, uri: item.uri, at: Date.now() };
              this._pathToUri.set(remotePath, item.uri);
              await this.e.storage.saveBackupLedger(this.ledger);
              this.progress.skipped++;
              continue;
            }
          }

          // Use a single sequential InputStream (no seeking) to guarantee zero JPEG corruption
          const opened = await MediaBackup.openStream({ uri: item.uri });
          const streamId = opened.streamId;
          const streamSize = opened.actualSize > 0 ? Number(opened.actualSize) : Number(item.size);
          try {
            let eof = false;
            await this.e.uploadFromNativeStream({
              name: safeFile,
              size: streamSize,
              lastModified: item.dateModified,
              destDir: targetDir,
              readNextChunk: async (length) => {
                if (eof) return new Uint8Array(0);
                const r = await MediaBackup.readNextChunk({ streamId, length });
                if (r.eof) eof = true;
                return r.data ? base64ToBytes(r.data) : new Uint8Array(0);
              },
              isCancelled: () => this.cancelled,
            });
          } finally {
            await MediaBackup.closeStream({ streamId }).catch(() => {});
          }

          this.ledger[ledgerKey(item)] = { path: remotePath, uri: item.uri, at: Date.now() };
          this._pathToUri.set(remotePath, item.uri);
          await this.e.storage.saveBackupLedger(this.ledger);
          uploaded++;
          this.progress.uploaded = uploaded;
          // Gentle pause to reduce Telegram FLOOD_WAIT risk during large batches
          if (i < queue.length - 1 && !this.cancelled) {
            await new Promise((r) => setTimeout(r, 350));
          }
        } catch (err) {
          if (err.cancelled || this.cancelled) break;
          failed++;
          this.progress.failed = failed;
          this.e.log(`Photos backup error (${item.name}): ${err.message}`);
          if (/FLOOD/i.test(err.message || '')) {
            this.lastStatus = 'Paused briefly due to Telegram rate limit.';
            break;
          }
        }
      }

      this.progress.done = queue.length;
      if (this.cancelled) {
        this.lastStatus = this.settings.paused
          ? `Sync paused (${uploaded} uploaded). Tap Resume to continue.`
          : `Backup stopped (${uploaded} uploaded).`;
      } else if (failed) {
        this.lastStatus = `Done: ${uploaded} uploaded, ${failed} failed.`;
      } else {
        this.lastStatus = `Up to date! Uploaded ${uploaded} new item(s).`;
      }
      await this.updateSettings({ lastRun: Date.now() });
      return uploaded;
    } catch (e) {
      this.lastStatus = `Backup error: ${e.message}`;
      this.e.log(this.lastStatus);
      return uploaded;
    } finally {
      await this._stopBgService();
      this.running = false;
      this.cancelled = false;
      this.forceReupload = false;
      this.progress = null;
      this._runPromise = null;
      this.e._emit();
    }
  }
}
