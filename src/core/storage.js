// Persistent storage adapter:
// - Small config/session/API key -> @capacitor/preferences (native Android SharedPreferences)
//   with localStorage fallback when running in a desktop browser.
// - Large index JSON & base index -> IndexedDB (no 2-5MB quota issues).
import { Preferences } from '@capacitor/preferences';

const DB_NAME = 'tele2drive_mobile';
const DB_VERSION = 1;
const STORE = 'kv';
const CONFIG_KEY = 'tele2drive_config_v1';

function openDB() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const r = tx.objectStore(STORE).get(key);
      r.onsuccess = () => resolve(r.result ?? null);
      r.onerror = () => reject(r.error);
    });
  } catch {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
}

async function idbSet(key, val) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const r = tx.objectStore(STORE).put(val, key);
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
    });
  } catch {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }
}

async function idbDel(key) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const r = tx.objectStore(STORE).delete(key);
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
    });
  } catch {
    try { localStorage.removeItem(key); } catch {}
  }
}

export class StorageAdapter {
  /** Synchronous fast read from localStorage so the very first frame never flashes Login/Loading. */
  loadConfigSync() {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  async loadConfig() {
    try {
      const { value } = await Preferences.get({ key: CONFIG_KEY });
      if (value) {
        try { localStorage.setItem(CONFIG_KEY, value); } catch {}
        return JSON.parse(value);
      }
    } catch {}
    return this.loadConfigSync();
  }

  async saveConfig(cfg) {
    const raw = JSON.stringify(cfg || {});
    try {
      await Preferences.set({ key: CONFIG_KEY, value: raw });
    } catch {}
    try {
      localStorage.setItem(CONFIG_KEY, raw);
    } catch {}
  }

  async loadIndex() {
    return await idbGet('indice_json');
  }

  async saveIndex(json) {
    await idbSet('indice_json', json);
  }

  async clearIndex() {
    await idbDel('indice_json');
    await idbDel('indice_base_json');
  }

  async loadBaseIndex() {
    return await idbGet('indice_base_json');
  }

  async saveBaseIndex(json) {
    await idbSet('indice_base_json', json);
  }

  async loadBackupLedger() {
    const data = await idbGet('media_backup_ledger_v1');
    return data && typeof data === 'object' ? data : {};
  }

  async saveBackupLedger(ledger) {
    await idbSet('media_backup_ledger_v1', ledger || {});
  }
}
