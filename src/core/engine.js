// Main engine for MeghSilo: ties Telegram, IndexStore, Sync, Folders, and Encryption Vault together.
import QRCode from 'qrcode';
import { IndexStore, norm, baseOf, tagParte } from './index-store.js';
import { TelegramStorage, guessMime } from './telegram-client.js';
import { StorageAdapter } from './storage.js';
import { FoldersManager } from './folders.js';
import { MediaBackupManager } from './media-backup.js';
import { MediaCache } from './media-cache.js';
import { UpdaterManager } from './updater.js';
import { MemoriesManager } from './memories.js';
import { LicenseManager } from './license.js';
import { createPinRecord, verifyPin, isPathHidden } from './security.js';
import { importarConversas, mesclarIndices, migrarCategorias, reconciliarMensagensPrincipal, nomeSeguro } from './sync.js';
import { keyId, createVault, wrapKey, openVault, bytesToBase64, base64ToBytes } from './crypto-vault.js';

function decodeBuiltinApi() {
  try {
    const raw = typeof __MEGHSILO_BUILTIN_KEY__ !== 'undefined' ? __MEGHSILO_BUILTIN_KEY__ : null;
    if (!raw) return null;
    const bin = atob(raw);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) ^ ((0x5a + i * 7) & 0xff);
    const obj = JSON.parse(new TextDecoder().decode(out));
    if (obj && obj.id && obj.hash) return { apiId: String(obj.id), apiHash: String(obj.hash) };
  } catch {}
  return null;
}

const BUILTIN_API = decodeBuiltinApi();

export function normalizePhone(p) {
  const s = String(p || '').trim();
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  if (d.length < 8) throw new Error('Incomplete number. Include country code, e.g. +880 1700 000000');
  return '+' + d;
}

const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('Request timed out')), ms))]);

export class MobileEngine {
  constructor(onState) {
    this.storage = new StorageAdapter();
    // Synchronous boot check: if a saved session exists, open straight into Files on frame 0
    // with ZERO Login / "Starting MeghSilo..." flash!
    this.config = this.storage.loadConfigSync();
    this.index = new IndexStore(this.storage);
    this.tg = null;
    this.user = this.config.savedUser || null;
    const hasSavedSession = !!(this._api() && this.config.session);
    this.status = hasSavedSession ? 'connected' : 'booting'; // booting | no-key | disconnected | reconnecting | waiting-qr | waiting-code | waiting-password | connected
    this.connecting = hasSavedSession; // subtle background connect indicator while already showing Files
    this.qr = null;
    this.phone = '';
    this.offline = false;
    this.logLines = [];
    this.transfers = []; // { id, type: 'up'|'down', name, done, total, status: 'active'|'done'|'error'|'cancelled', error?, cancelFn? }
    this.syncing = false;
    this.syncProgress = null;
    this.lastCheck = null;
    this._onState = onState || (() => {});
    this._backupTimer = null;
    this._backingUp = false;
    this._pollTimer = null;
    this._queue = Promise.resolve();
    this._qrCancel = null;
    this._wakeReconnect = null;
    this.folders = new FoldersManager(this);
    this.mediaBackup = new MediaBackupManager(this);
    this.mediaCache = new MediaCache();
    this.updater = new UpdaterManager(this);
    this.memories = new MemoriesManager(this);
    this.license = new LicenseManager(this);
    this.thumbUrls = new Map(); // cacheKey -> objectURL or native file:// URI
    this._thumbQueue = [];
    this._thumbInFlight = 0;
    this._scrolling = false;
    this.hiddenUnlocked = false;
    this.appLocked = !!(this.config.appLock && this.config.appLock.enabled);

    this.index.onChange = () => {
      this._scheduleBackup();
      this._emit();
    };
  }

  log(...args) {
    const line = `[${new Date().toLocaleTimeString()}] ` + args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
    this.logLines.push(line);
    if (this.logLines.length > 200) this.logLines.shift();
    this._emit();
  }

  _emit() {
    // True throttle (140ms): updates smoothly without starving during active sync/uploads
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      this._onState(this.state());
    }, 140);
  }

  _emitNow() {
    if (this._emitTimer) {
      clearTimeout(this._emitTimer);
      this._emitTimer = null;
    }
    this._onState(this.state());
  }

  setScrolling(scrolling) {
    const next = !!scrolling;
    if (this._scrolling === next) return;
    this._scrolling = next;
    if (!next) this._pumpThumbQueue();
  }

  _saveConfig() {
    return this.storage.saveConfig(this.config);
  }

  _api() {
    if (this.config.apiId && this.config.apiHash) {
      return { apiId: this.config.apiId, apiHash: this.config.apiHash };
    }
    return BUILTIN_API;
  }

  _apiSource() {
    if (this.config.apiId && this.config.apiHash) return 'user';
    return BUILTIN_API ? 'builtin' : 'none';
  }

  _cryptoInfo() {
    const vault = this.index.meta.cifra;
    const unlocked = !!(this.tg && this.tg.chave);
    return {
      enabled: !!this.config.cifrar && unlocked,
      exists: !!vault,
      unlocked,
      needsPassword: !!vault && !unlocked,
    };
  }

  state() {
    const stats = this.index.detailedStats();
    const sy = this.index.meta.sync || {};
    const chats = Object.values(sy.chats || {});
    return {
      status: this.status,
      connecting: this.connecting,
      offline: this.offline,
      user: this.user,
      hasApi: !!this._api(),
      apiSource: this._apiSource(),
      apiId: this.config.apiId ? String(this.config.apiId) : (BUILTIN_API ? 'built-in' : null),
      phone: this.phone,
      qr: this.qr,
      channel: this.config.channel ? { title: this.config.channel.title } : null,
      stats,
      crypto: this._cryptoInfo(),
      transfers: this.transfers.map((t) => ({
        id: t.id,
        type: t.type,
        name: t.name,
        done: t.done,
        total: t.total,
        status: t.status,
        error: t.error,
        cancellable: t.status === 'active' && typeof t.cancelFn === 'function',
      })),
      sync: {
        running: this.syncing,
        progress: this.syncProgress,
        lastSync: sy.ultimo || null,
        lastCheck: this.lastCheck,
        selectedChats: chats.filter((c) => c.on).length,
        folders: this.folders.list(),
      },
      mediaBackup: this.mediaBackup.info(),
      cache: this.mediaCache.stats(),
      updater: this.updater.info(),
      memories: this.memories.info(),
      license: this.license.info(),
      security: {
        appLockEnabled: !!(this.config.appLock && this.config.appLock.enabled),
        appLocked: this.appLocked,
        hiddenFolders: Array.isArray(this.config.hiddenFolders) ? this.config.hiddenFolders : [],
        hiddenUnlocked: this.hiddenUnlocked,
      },
      log: this.logLines.slice(-100),
    };
  }

  async init() {
    // Load local IndexedDB index immediately so Files show real folders/photos right away
    const idxPromise = this.index.load().then(() => {
      if (this.status === 'connected') this._emit();
    }).catch(() => {});

    // Refresh authoritative config from native Capacitor Preferences
    this.config = await this.storage.loadConfig();
    if (this.config.appLock?.enabled && !this._hasUnlockedOnce) this.appLocked = true;
    if (this.config.savedUser && !this.user) this.user = this.config.savedUser;

    // Detect app updates & verify single-device license IMMEDIATELY (before Telegram login!)
    this.license.syncDeviceIdFromConfig();
    this.updater.init().then(() => {
      if (this.license.info().active) {
        setTimeout(() => { this.updater.check({ force: false }).catch(() => {}); }, 2500);
      }
    }).catch(() => {});
    this.license.verify({ force: false }).catch(() => {});
    this.license.startStream();

    if (!this._api()) {
      this.status = 'no-key';
      this.connecting = false;
      this._emitNow();
      return;
    }
    if (!this.config.session) {
      this.status = 'disconnected';
      this.connecting = false;
      this._emitNow();
      return;
    }

    // Do NOT run background Telegram connect/retry loops until the Activation Code is valid
    // (avoids wasting battery/data and prevents unnecessary re-renders on the Activation screen).
    if (!this.license.info().active) {
      this.status = 'connected';
      this.connecting = false;
      this._emitNow();
      return;
    }

    // Ensure we stay on Files while connecting in background (no login/loading flash!)
    this.status = 'connected';
    this.connecting = true;
    this._emitNow();

    await idxPromise;
    // Initialize backup ledger in background without delaying Files UI
    this.mediaBackup.init().then(() => this._emit()).catch(() => {});

    await this.resume();
  }

  async afterLicenseActivated() {
    this.updater.check({ force: false }).catch(() => {});
    if (!this._api()) {
      this.status = 'no-key';
      this.connecting = false;
      this._emitNow();
      return;
    }
    if (!this.config.session) {
      this.status = 'disconnected';
      this.connecting = false;
      this._emitNow();
      return;
    }
    await this.index.load().catch(() => {});
    this.mediaBackup.init().catch(() => {});
    await this.resume();
  }

  _newClient(session) {
    if (this.tg) this.tg.disconnect();
    const k = this._api();
    if (!k) throw new Error('App key not configured.');
    this.tg = new TelegramStorage({
      apiId: k.apiId,
      apiHash: k.apiHash,
      session: session === undefined ? this.config.session : session,
      log: (...a) => this.log(...a),
    });
    this._loadMasterKey();
  }

  _loadMasterKey() {
    if (!this.tg) return;
    this.tg.chave = null;
    if (!this.config.chaveCifra) return;
    try {
      const k = base64ToBytes(this.config.chaveCifra);
      const vault = this.index.meta.cifra;
      if (k.length === 32 && (!vault || !vault.id || vault.id === keyId(k))) {
        this.tg.chave = k;
      }
    } catch {}
  }

  async setApiKey(apiId, apiHash) {
    const id = String(apiId || '').trim();
    const hash = String(apiHash || '').trim().toLowerCase();
    if (!/^\d{5,12}$/.test(id)) throw new Error('api_id must be 5 to 12 digits.');
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hexadecimal characters (0-9, a-f).');
    const changed = String(this.config.apiId || '') !== id || String(this.config.apiHash || '') !== hash;
    this.config.apiId = id;
    this.config.apiHash = hash;
    if (changed && this.config.session) {
      await this.logout();
    } else {
      await this._saveConfig();
      if (this.status === 'no-key') this.status = 'disconnected';
      this._emit();
    }
    return { apiId: id };
  }

  // ---------- Auth ----------
  async resume() {
    if (!this._api() || !this.config.session) {
      this.status = this._api() ? 'disconnected' : 'no-key';
      this.connecting = false;
      this._emit();
      return false;
    }
    // Never flash the Login / "Connecting to Telegram..." screen when a session is saved!
    // Always stay on Files with a subtle "Connecting..." subtitle in the topbar.
    this.status = 'connected';
    this.connecting = true;
    this.offline = false;
    this._emit();

    this.log('Connecting in background with saved session...');
    this._reconnectingBg = true;
    for (let t = 0; this._reconnectingBg; t++) {
      try {
        this._newClient();
        await withTimeout(this.tg.connect(), 25000);
        const valid = await withTimeout(this.tg.sessaoValida(), 25000);
        if (valid === false) {
          this.log('Session expired or revoked. Please sign in again.');
          this._reconnectingBg = false;
          this.connecting = false;
          this.config.session = '';
          this.config.savedUser = null;
          await this._saveConfig();
          this.status = 'disconnected';
          this._emit();
          return false;
        }
        if (!this._reconnectingBg) return false;
        this._reconnectingBg = false;
        await this._afterLogin();
        return true;
      } catch (e) {
        if (!this._reconnectingBg) return false;
        const sec = Math.min(5 * (t + 1), 25);
        this.offline = true;
        this.log(`Connection failed (${e.errorMessage || e.message}). Retrying in ${sec}s...`);
        this._emit();
        await new Promise((res) => { this._wakeReconnect = res; setTimeout(res, sec * 1000); });
      }
    }
    return false;
  }

  stopReconnect() {
    this._reconnectingBg = false;
    this.connecting = false;
    this.status = 'disconnected';
    if (this._wakeReconnect) this._wakeReconnect();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }

  async sendCode(phone) {
    const clean = normalizePhone(phone);
    this.cancelQr();
    this.phone = clean;
    this._newClient('');
    await this.tg.connect();
    const r = await this.tg.sendCode(clean);
    this.status = 'waiting-code';
    this.log('Verification code sent to', clean, r.viaApp ? '(in Telegram app)' : '(by SMS)');
    this._emit();
    return r;
  }

  async signIn(code) {
    const r = await this.tg.signIn(code);
    if (r.needPassword) {
      this.status = 'waiting-password';
      this._emit();
      return r;
    }
    await this._afterLogin();
    return r;
  }

  async checkPassword(pw) {
    await this.tg.checkPassword(pw);
    await this._afterLogin();
    return { ok: true };
  }

  async startQr() {
    if (this._qrCancel || this.status === 'reconnecting') return;
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg.connect();
      this.status = 'waiting-qr';
      this._emit();
      const r = await this.tg.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, {
          margin: 1,
          width: 280,
          color: { dark: '#04121a', light: '#ffffff' },
        });
        this.qr = { dataUrl, expires };
        this._emit();
      }, cancel);
      this.qr = null;
      if (r.needPassword) {
        this.status = 'waiting-password';
        this._emit();
        return r;
      }
      await this._afterLogin();
      return r;
    } catch (e) {
      this.qr = null;
      if (e.cancelled) return { cancelled: true };
      if (this.status === 'waiting-qr') this.status = 'disconnected';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr() {
    const c = this._qrCancel;
    if (!c) return;
    c.cancelled = true;
    if (c.wake) c.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'waiting-qr') this.status = 'disconnected';
    this._emit();
  }

  async _afterLogin() {
    this.qr = null;
    this.offline = false;
    this.connecting = false;
    this.config.session = this.tg.sessionString();
    this.user = await withTimeout(this.tg.me(), 30000);
    this.config.savedUser = this.user;
    this.license.verify({ force: true }).catch(() => {});
    this.log('Signed in as', this.user.name || this.user.phone);
    const ch = await withTimeout(this.tg.ensureChannel(this.config.channel), 60000);
    if (ch.created) this.log('Created private channel:', ch.title);
    else this.log('Connected to channel:', ch.title || 'MeghSilo');
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || 'MeghSilo' };
    await this._saveConfig();
    await this._loadIndex(ch.created);
    this._loadMasterKey();
    if (this.index.meta.cifra && !this.tg.chave) {
      this.log('Encrypted files detected. Enter your encryption password in Settings.');
    }
    this.status = 'connected';
    this._startTimers();
    this._emit();
    // Lightweight auto-backup on app open (Option 2 — no background service)
    this.mediaBackup.scheduleAutoRun(1800);
  }

  clearFinishedTransfers() {
    this.transfers = this.transfers.filter((t) => t.status === 'active');
    this._emit();
  }

  async _loadIndex(fresh) {
    const hasLocal = await this.index.load();
    if (fresh) {
      if (!hasLocal) await this.index.saveNow();
      return;
    }
    try {
      const remote = await this.tg.findLatestIndex(hasLocal ? this.config.lastBackupMsgId : null);
      if (remote && !remote.igual) {
        if (!hasLocal) {
          this.index.fromJSON(remote.data);
          await this.index.saveNow();
          await this.storage.saveBaseIndex(remote.data);
          this.config.lastBackupMsgId = remote.msgId;
          await this._saveConfig();
          this.log(`Index restored from Telegram (${this.index.stats().files} files).`);
        } else {
          await this._applyRemote(remote);
        }
      }
    } catch (e) {
      this.log('Could not read index from Telegram:', e.message);
    }
    migrarCategorias(this.index, (...a) => this.log(...a));
    this.log(`Loaded ${this.index.stats().files} files in ${this.index.stats().dirs} folders.`);
  }

  async _applyRemote(remote) {
    if (this.config.lastBackupMsgId && remote.msgId <= this.config.lastBackupMsgId) return;
    const base = await this.storage.loadBaseIndex();
    const { json, igualAoRemoto } = mesclarIndices(base, this.index.toJSON(), remote.data);
    const before = this.index.stats().files;
    this.index.fromJSON(json);
    await this.index.saveNow();
    await this.storage.saveBaseIndex(remote.data);
    this.config.lastBackupMsgId = remote.msgId;
    await this._saveConfig();
    if (!igualAoRemoto) this.index.changed();
    this._loadMasterKey();
    const delta = this.index.stats().files - before;
    this.log(`Synced changes from another device (${delta >= 0 ? '+' : ''}${delta} files).`);
    this._emit();
  }

  _serial(fn) {
    const r = this._queue.then(fn, fn);
    this._queue = r.catch(() => {});
    return r;
  }

  _startTimers() {
    this._stopTimers();
    this._pollTimer = setInterval(() => {
      if (!this.syncing && this.status === 'connected') {
        this.checkRemote().catch(() => {});
      }
    }, 60 * 1000);
  }

  _stopTimers() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = null;
    clearTimeout(this._backupTimer);
    this._backupTimer = null;
  }

  _scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => {
      this.backupNow().catch((e) => this.log('Index backup failed:', e.message));
    }, 8000);
  }

  backupNow() {
    if (!this.tg || !this.tg.peer || this._backingUp) return Promise.resolve();
    this._backingUp = true;
    return this._serial(async () => {
      try {
        const remote = await this.tg.findLatestIndex(this.config.lastBackupMsgId);
        if (remote && !remote.igual) await this._applyRemote(remote);
      } catch (e) {
        this.log('Index check warning:', e.message);
      }
      const oldId = this.config.lastBackupMsgId;
      const json = this.index.toJSON();
      const newId = await this.tg.backupIndex(json);
      clearTimeout(this._backupTimer);
      this._backupTimer = null;
      this.config.lastBackupMsgId = newId;
      await this._saveConfig();
      await this.storage.saveBaseIndex(json);
      if (oldId && oldId !== newId) {
        await this.tg.deleteMessages([oldId]).catch(() => {});
      }
      this.log(`Index backed up (rev ${this.index.rev}).`);
    }).finally(() => {
      this._backingUp = false;
    });
  }

  // ---------- Sync & Folders ----------
  checkRemote() {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return false;
      const remote = await this.tg.findLatestIndex(this.config.lastBackupMsgId);
      this.lastCheck = Date.now();
      if (!remote || remote.igual) {
        this._emit();
        return false;
      }
      await this._applyRemote(remote);
      return true;
    });
  }

  async syncAll() {
    if (this.syncing || !this.tg) return 0;
    this.syncing = true;
    this.syncProgress = { chat: 'Checking Telegram...', added: 0, seen: 0 };
    this._emit();
    try {
      await this.checkRemote().catch((e) => this.log('Remote check error:', e.message));
      await this._serial(async () => {
        if (!this.index.meta.pastasMigradas) {
          for (const n of this.index.list('/')) {
            if (n.type === 'dir') {
              const t = this.folders.top(n.path);
              if (t) this.folders.pending.add(t);
            }
          }
          this.index.meta.pastasMigradas = true;
          this.index.changed();
        }
        await this.folders.processPending();
        await this.folders.detect();
        await this.folders.importNew();
        await this.folders.checkDeleted();
        await reconciliarMensagensPrincipal(
          this.tg,
          this.index,
          (...a) => this.log(...a),
          (parts) => this.deleteOrphans(parts)
        );
      });
      const chats = Object.values(this.index.meta.sync?.chats || {}).filter((c) => c.on);
      let added = 0;
      if (chats.length) {
        this.log(`Syncing ${chats.length} chat(s)...`);
        added = await importarConversas(this.tg, this.index, chats, {
          log: (...a) => this.log(...a),
          progresso: (pr) => { this.syncProgress = pr; this._emit(); },
        });
      }
      this.index.meta.sync = this.index.meta.sync || {};
      this.index.meta.sync.ultimo = Date.now();
      this.index.changed();
      await this.backupNow().catch(() => {});
      this.log(`Sync complete (${added} new chat file(s)).`);
      return added;
    } finally {
      this.syncing = false;
      this.syncProgress = null;
      this._emit();
    }
  }

  async listChats() {
    if (!this.tg) throw new Error('Sign in first.');
    const folderIds = new Set(Object.values(this.index.meta.pastas || {}).map((e) => String(e.ref.id)));
    const list = (await this.tg.listarConversas()).filter(
      (c) => !(c.ref.type === 'channel' && (folderIds.has(String(c.ref.id)) || (c.kind === 'canal' && c.criador && c.privado)))
    );
    const saved = this.index.meta.sync?.chats;
    for (const c of list) {
      const s = saved?.[c.key];
      c.on = s ? !!s.on : !saved && (c.kind === 'salvas' || c.criador);
      c.synced = !!(s && s.lastId);
    }
    return list;
  }

  saveSyncChats(chats) {
    const meta = this.index.meta;
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of chats || []) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = {
        ...(old || {}),
        key: c.key,
        title: c.title,
        kind: c.kind,
        ref: c.ref,
        on: !!c.on,
        at: Date.now(),
      };
    }
    this.index.changed();
    this._emit();
  }

  reactivateFolder(key) {
    const e = this.folders.reactivate(key);
    this.log(`Folder ${e.path} restored to drive.`);
    this._emit();
  }

  forgetFolder(key) {
    this.folders.forget(key);
    this._emit();
  }

  // ---------- File Operations ----------
  async createFolder(parentPath, name) {
    const safe = nomeSeguro(name);
    const full = norm((parentPath === '/' ? '' : parentPath) + '/' + safe);
    this.index.mkdir(full);
    this.folders.onCreateFolder(full);
    this.log('Folder created:', full);
    this._emit();
    return full;
  }

  async renameNode(oldPath, newName) {
    const safe = nomeSeguro(newName);
    const p = norm(oldPath);
    const parent = p.slice(0, p.lastIndexOf('/')) || '/';
    const next = norm((parent === '/' ? '' : parent) + '/' + safe);
    this.index.move(p, next, false);
    this.folders.onMove(p, next);
    this.log(`Renamed ${p} -> ${next}`);
    this._emit();
    return next;
  }

  async moveNode(fromPath, destFolder) {
    const name = baseOf(fromPath);
    const next = norm((destFolder === '/' ? '' : destFolder) + '/' + name);
    this.index.move(fromPath, next, false);
    this.folders.onMove(fromPath, next);
    this.log(`Moved ${fromPath} -> ${next}`);
    this._emit();
    return next;
  }

  async deleteNode(p) {
    const keepMessages = this.folders.beforeDelete(p);
    const removedParts = this.index.remove(p);
    if (!keepMessages && removedParts.length) {
      await this.deleteOrphans(removedParts).catch((e) => this.log('Cleanup warning:', e.message));
    }
    this.log('Deleted:', p);
    this._emit();
  }

  async deleteOrphans(parts) {
    if (!parts || !parts.length || !this.tg) return;
    const used = this.index.usedTags();
    const groups = new Map();
    for (const pt of parts) {
      const ref = pt.chat || null;
      if (ref && !(ref.type === 'channel' && pt.dono)) continue;
      const tagKey = ref ? `c${ref.id}:${pt.msgId}` : `tdc:${pt.msgId}`;
      if (used.has(tagKey)) continue;
      const gk = ref ? `c${ref.id}` : 'tdc';
      if (!groups.has(gk)) groups.set(gk, { ref, ids: [] });
      groups.get(gk).ids.push(pt.msgId);
    }
    for (const { ref, ids } of groups.values()) {
      await this.tg.deleteMessages(ids, ref).catch(() => {});
    }
  }

  async uploadFile(file, destDir) {
    if (!this.tg || !this.tg.peer) throw new Error('Not connected to Telegram.');
    const safeName = nomeSeguro(file.name, 'file');
    const remotePath = norm((destDir === '/' ? '' : destDir) + '/' + safeName);
    const id = 'up_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    let cancelled = false;
    const item = {
      id,
      type: 'up',
      name: safeName,
      done: 0,
      total: file.size || 0,
      status: 'active',
      cancelFn: () => { cancelled = true; },
    };
    this.transfers.unshift(item);
    if (this.transfers.length > 30) this.transfers.pop();
    this._emit();

    try {
      const ref = await this.folders.channelFor(remotePath);
      const encryptKey = this.config.cifrar && this.tg.chave ? this.tg.chave : null;
      const res = await this.tg.uploadBlob({
        blob: file,
        fileName: safeName,
        remotePath,
        ref,
        encryptKey,
        isCancelled: () => cancelled,
        onProgress: (done, total) => {
          item.done = done;
          item.total = total;
          this._emit();
        },
      });
      const oldParts = this.index.putFile(remotePath, {
        size: res.size,
        parts: res.parts,
        mtime: file.lastModified || Date.now(),
      });
      if (oldParts.length) await this.deleteOrphans(oldParts).catch(() => {});
      // Cache just-uploaded file so tapping it opens instantly (0ms)
      const cacheKey = this._cacheKeyForParts(res.parts);
      if (cacheKey) this.mediaCache.put(cacheKey, file, guessMime(remotePath)).catch(() => {});
      item.done = item.total;
      item.status = 'done';
      this.log(`Uploaded ${remotePath}${encryptKey ? ' (encrypted)' : ''}.`);
      this._emit();
      return remotePath;
    } catch (e) {
      item.status = e.cancelled ? 'cancelled' : 'error';
      item.error = e.message;
      this.log(e.cancelled ? `Upload cancelled: ${safeName}` : `Upload failed (${safeName}): ${e.message}`);
      this._emit();
      throw e;
    }
  }

  _cacheKeyForParts(parts) {
    if (!parts || !parts.length) return null;
    return parts.map((p) => tagParte(p)).join('+');
  }

  async uploadFromNativeStream({ name, size, lastModified, destDir, readNextChunk, isCancelled }) {
    if (!this.tg || !this.tg.peer) throw new Error('Not connected to Telegram.');
    const safeName = nomeSeguro(name, 'photo.jpg');
    const remotePath = norm((destDir === '/' ? '' : destDir) + '/' + safeName);
    const id = 'bk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const item = {
      id,
      type: 'up',
      name: safeName,
      done: 0,
      total: size || 0,
      status: 'active',
      cancelFn: () => this.mediaBackup.cancel(),
    };
    this.transfers.unshift(item);
    if (this.transfers.length > 30) this.transfers.pop();
    this._emit();

    try {
      const ref = await this.folders.channelFor(remotePath);
      const encryptKey = this.config.cifrar && this.tg.chave ? this.tg.chave : null;
      const res = await this.tg.uploadChunkedSource({
        totalSize: size,
        fileName: safeName,
        remotePath,
        ref,
        encryptKey,
        readChunk: (_off, len) => readNextChunk(len),
        isCancelled,
        onProgress: (done, total) => {
          item.done = done;
          item.total = total;
          this._emit();
        },
      });
      const oldParts = this.index.putFile(remotePath, {
        size: res.size,
        parts: res.parts,
        mtime: lastModified || Date.now(),
      });
      if (oldParts.length) await this.deleteOrphans(oldParts).catch(() => {});
      item.done = item.total;
      item.status = 'done';
      this.log(`Backed up ${remotePath}${encryptKey ? ' (encrypted)' : ''}.`);
      this._emit();
      return remotePath;
    } catch (e) {
      item.status = e.cancelled ? 'cancelled' : 'error';
      item.error = e.message;
      this._emit();
      throw e;
    }
  }

  async downloadFile(node, { onProgress, isCancelled, skipTransferLog = false } = {}) {
    if (!this.tg) throw new Error('Not connected to Telegram.');
    const name = baseOf(node.path);
    const mime = guessMime(node.path);
    const cacheKey = this._cacheKeyForParts(node.parts);

    // 1) Instant 0ms local read if this file was backed up from this phone
    if (mime.startsWith('image/')) {
      const localBlob = await this.mediaBackup.readLocalIfBackedUp(node.path, mime);
      if (localBlob) {
        if (onProgress) onProgress(localBlob.size, localBlob.size);
        return { blob: localBlob, name, mime, fromCache: true };
      }
    }

    // 2) Instant 0ms hit from persistent disk cache
    if (cacheKey) {
      const cached = await this.mediaCache.get(cacheKey, mime);
      if (cached) {
        if (onProgress) onProgress(cached.size, cached.size);
        return { blob: cached, name, mime, fromCache: true };
      }
    }

    let cancelled = false;
    let item = null;
    if (!skipTransferLog) {
      const id = 'dn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      item = {
        id,
        type: 'down',
        name,
        done: 0,
        total: node.size || 0,
        status: 'active',
        cancelFn: () => { cancelled = true; },
      };
      this.transfers.unshift(item);
      if (this.transfers.length > 30) this.transfers.pop();
      this._emit();
    }

    try {
      const blob = await this.tg.downloadNode(node, {
        mime,
        isCancelled: () => cancelled || (isCancelled ? isCancelled() : false),
        onProgress: (done, total) => {
          if (item) {
            item.done = done;
            item.total = total;
          }
          if (onProgress) onProgress(done, total);
          if (item) this._emit();
        },
      });
      if (cacheKey) {
        this.mediaCache.put(cacheKey, blob, mime).catch(() => {});
      }
      if (item) {
        item.done = blob.size;
        item.total = blob.size;
        item.status = 'done';
        this._emit();
      }
      return { blob, name, mime, fromCache: false };
    } catch (e) {
      if (item) {
        item.status = e.cancelled ? 'cancelled' : 'error';
        item.error = e.message;
        this._emit();
      }
      throw e;
    }
  }

  async clearCache() {
    await this.mediaCache.clear();
    for (const u of this.thumbUrls.values()) {
      try { URL.revokeObjectURL(u); } catch {}
    }
    this.thumbUrls.clear();
    this.log('Local preview cache cleared.');
    this._emit();
  }

  // ---------- App Lock PIN & Hidden Folders ----------
  async setAppLockPin(pin) {
    this.config.appLock = createPinRecord(pin);
    await this._saveConfig();
    this.log('App Lock PIN enabled.');
    this._emit();
  }

  async disableAppLock() {
    this.config.appLock = { enabled: false };
    this.appLocked = false;
    this.hiddenUnlocked = false;
    await this._saveConfig();
    this.log('App Lock disabled.');
    this._emit();
  }

  verifyAppLockPin(pin) {
    return verifyPin(this.config.appLock, pin);
  }

  unlockApp(pin) {
    if (verifyPin(this.config.appLock, pin)) {
      this._hasUnlockedOnce = true;
      this.appLocked = false;
      this._emit();
      return true;
    }
    return false;
  }

  lockApp() {
    if (this.config.appLock && this.config.appLock.enabled) {
      this.appLocked = true;
    }
    this.hiddenUnlocked = false;
    this._emit();
  }

  isHidden(path) {
    return isPathHidden(path, this.config.hiddenFolders);
  }

  async toggleHideFolder(folderPath) {
    const p = norm(folderPath);
    const list = Array.isArray(this.config.hiddenFolders) ? [...this.config.hiddenFolders] : [];
    const idx = list.findIndex((x) => x.toLowerCase() === p.toLowerCase());
    let hidden;
    if (idx >= 0) {
      list.splice(idx, 1);
      hidden = false;
      this.log(`Folder unhidden: ${p}`);
    } else {
      list.push(p);
      hidden = true;
      this.log(`Folder hidden: ${p}`);
    }
    this.config.hiddenFolders = list;
    await this._saveConfig();
    this._emit();
    return hidden;
  }

  setHiddenUnlocked(unlocked) {
    this.hiddenUnlocked = !!unlocked;
    this._emit();
  }

  /** Instant cached thumbnail lookup (never blocks UI). */
  peekThumbUrl(node) {
    const k = this._cacheKeyForParts(node?.parts);
    return k ? this.thumbUrls.get(k) || null : null;
  }

  clearThumbQueue() {
    this._thumbQueue.length = 0;
  }

  /**
   * Downscales a large image Blob to a tiny ~220px JPEG thumbnail for instant list/grid rendering
   * (original full-resolution file is never touched; lightbox always opens the lossless original).
   */
  async _makeThumbBlob(blob, maxSize = 220) {
    if (typeof document === 'undefined' || !blob || blob.size <= 45 * 1024) return blob;
    try {
      let w = 0, h = 0, source = null;
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        w = bmp.width;
        h = bmp.height;
        source = bmp;
      } else {
        return blob;
      }
      if (!w || !h) {
        if (source.close) source.close();
        return blob;
      }
      const scale = Math.min(1, maxSize / Math.max(w, h));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(source, 0, 0, tw, th);
      if (source.close) source.close();
      const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.72));
      return out || blob;
    } catch {
      return blob;
    }
  }

  /**
   * Loads a small thumbnail preview URL for an image/video row or gallery grid tile.
   * Priority: in-memory URL -> pre-saved tiny disk thumb -> Telegram server thumb ->
   *           cached full image (downscaled once) -> local phone URI (downscaled once) -> small image fallback.
   */
  loadThumbUrl(node, isAlive) {
    const key = this._cacheKeyForParts(node?.parts);
    if (!key) return Promise.resolve(null);
    if (this.thumbUrls.has(key)) return Promise.resolve(this.thumbUrls.get(key));

    return new Promise((resolve) => {
      if (this._thumbQueue.length > 36) this._thumbQueue.shift().resolve(null);
      this._thumbQueue.push({ node, key, resolve, isAlive });
      this._pumpThumbQueue();
    });
  }

  _pumpThumbQueue() {
    if (this._scrolling) return;
    while (this._thumbInFlight < 2 && this._thumbQueue.length) {
      const task = this._thumbQueue.shift();
      if (this.thumbUrls.has(task.key)) {
        task.resolve(this.thumbUrls.get(task.key));
        continue;
      }
      if (task.isAlive && !task.isAlive()) {
        task.resolve(null);
        continue;
      }
      this._thumbInFlight++;
      this._resolveThumb(task.node, task.key)
        .then((url) => task.resolve(url))
        .catch(() => task.resolve(null))
        .finally(() => {
          this._thumbInFlight--;
          setTimeout(() => this._pumpThumbQueue(), 12);
        });
    }
  }

  async _storeThumb(cacheKey, blob, saveToDisk = false) {
    if (!blob) return null;
    const tiny = saveToDisk ? await this._makeThumbBlob(blob, 220) : blob;
    if (saveToDisk) {
      this.mediaCache.put(`th_${cacheKey}`, tiny, 'image/jpeg').catch(() => {});
    }
    const url = URL.createObjectURL(tiny);
    this.thumbUrls.set(cacheKey, url);
    return url;
  }

  async _resolveThumb(node, cacheKey) {
    const mime = guessMime(node.path);
    const isImg = mime.startsWith('image/');
    const isVid = mime.startsWith('video/');
    if (!isImg && !isVid) return null;

    const thumbCacheKey = `th_${cacheKey}`;

    // 1) Zero-copy native URI (Android WebView decodes off the JS main thread!)
    const nativeUri = await this.mediaCache.getUri(thumbCacheKey);
    if (nativeUri) {
      this.thumbUrls.set(cacheKey, nativeUri);
      return nativeUri;
    }

    // 2) In-memory/web disk thumbnail (~10-25 KB)
    const savedThumb = await this.mediaCache.get(thumbCacheKey, 'image/jpeg');
    if (savedThumb) {
      return this._storeThumb(cacheKey, savedThumb, false);
    }

    // Yield a frame before network/decoding work so taps & scrolls stay silky smooth
    await new Promise((r) => setTimeout(r, 16));

    // 3) Tiny Telegram server-side thumbnail (5-30 KB) when connected
    const firstPart = node.parts?.[0];
    if (this.tg && firstPart) {
      const tgThumb = await this.tg.getThumbnailBlob(firstPart);
      if (tgThumb) {
        return this._storeThumb(cacheKey, tgThumb, true);
      }
    }

    // 4) Cached full image -> downscale once & persist tiny thumb
    if (isImg) {
      const fullCached = await this.mediaCache.get(cacheKey, mime);
      if (fullCached) {
        return this._storeThumb(cacheKey, fullCached, true);
      }
    }

    // 5) Local phone URI (<= 8 MB) -> downscale once & persist tiny thumb
    if (isImg) {
      const local = await this.mediaBackup.readLocalIfBackedUp(node.path, mime, 8 * 1024 * 1024);
      if (local) {
        return this._storeThumb(cacheKey, local, true);
      }
    }

    // 6) Fallback for small unencrypted images (<= 4 MB): download once & cache tiny thumb
    if (this.tg && isImg && firstPart && !firstPart.cx && (node.size || 0) > 0 && (node.size || 0) <= 4 * 1024 * 1024) {
      try {
        const res = await this.downloadFile(node, { skipTransferLog: true });
        if (res?.blob) {
          return this._storeThumb(cacheKey, res.blob, true);
        }
      } catch {}
    }

    return null;
  }

  cancelTransfer(id) {
    const t = this.transfers.find((x) => x.id === id);
    if (t && t.status === 'active' && t.cancelFn) {
      t.cancelFn();
      t.status = 'cancelled';
      this._emit();
    }
  }

  // ---------- Encryption Vault ----------
  async enableEncryption(password) {
    if (!this.tg) throw new Error('Sign in first.');
    await this.checkRemote().catch(() => {});
    let key;
    if (this.index.meta.cifra && this.tg.chave && !password) {
      key = this.tg.chave;
    } else if (this.index.meta.cifra) {
      key = openVault(this.index.meta.cifra, password);
    } else {
      const r = createVault(password);
      key = r.key;
      this.index.meta.cifra = r.vault;
      this.index.changed();
      this.log('Encryption vault created.');
    }
    this.config.chaveCifra = bytesToBase64(key);
    this.config.cifrar = true;
    this.tg.chave = key;
    await this._saveConfig();
    this.log('Encryption enabled for new uploads.');
    this._emit();
    return this._cryptoInfo();
  }

  async disableEncryption() {
    this.config.cifrar = false;
    await this._saveConfig();
    this.log('Encryption turned off for new uploads (existing encrypted files remain readable).');
    this._emit();
    return this._cryptoInfo();
  }

  async unlockEncryption(password) {
    if (!this.index.meta.cifra) throw new Error('No encrypted vault in this account.');
    const key = openVault(this.index.meta.cifra, password);
    this.config.chaveCifra = bytesToBase64(key);
    if (this.tg) this.tg.chave = key;
    await this._saveConfig();
    this.log('Encryption vault unlocked.');
    this._emit();
    return this._cryptoInfo();
  }

  async changeEncryptionPassword(currentPwd, newPwd) {
    if (!this.index.meta.cifra) throw new Error('Encryption is not enabled yet.');
    const key = openVault(this.index.meta.cifra, currentPwd);
    this.index.meta.cifra = wrapKey(key, newPwd);
    this.index.changed();
    this.config.chaveCifra = bytesToBase64(key);
    if (this.tg) this.tg.chave = key;
    await this._saveConfig();
    this.log('Encryption password updated.');
    this._emit();
    return this._cryptoInfo();
  }

  async logout() {
    this._stopTimers();
    if (this.tg) {
      await this.tg.connect().catch(() => {});
      await this.tg.logout();
      await this.tg.disconnect();
      this.tg = null;
    }
    this.config.session = '';
    this.config.channel = null;
    this.config.lastBackupMsgId = null;
    this.config.chaveCifra = '';
    this.config.cifrar = false;
    await this._saveConfig();
    await this.storage.clearIndex();
    this.index._reset();
    this.user = null;
    this.transfers = [];
    this.status = this._api() ? 'disconnected' : 'no-key';
    this._emit();
  }
}
