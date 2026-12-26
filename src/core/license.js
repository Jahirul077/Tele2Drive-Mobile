// MeghSilo Single-Device Activation Code Manager.
// Enforces a valid 1-year, 1-device Activation Code BEFORE Telegram login (even on SHAREit/ShareMe APKs!).
import { Capacitor } from '@capacitor/core';

export const DEFAULT_LICENSE_SERVER =
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_LICENSE_SERVER_URL) ||
  'https://meghsilo-license.onrender.com';

const DEVICE_ID_KEY = 'meghsilo_device_id';
const VERIFY_INTERVAL_MS = 10 * 60 * 1000; // re-verify every 10 min

export function normalizeCode(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

export function maskCode(code) {
  const c = normalizeCode(code);
  const parts = c.split('-');
  if (parts.length === 4) return `${parts[0]}-${parts[1]}-****-${parts[3]}`;
  if (c.length > 8) return `${c.slice(0, 4)}****${c.slice(-4)}`;
  return c;
}

export function parseExpiryEnd(val) {
  if (!val) return null;
  const s = String(val).trim();
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T23:59:59.999Z`) : Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export function daysRemaining(expiresAt, now = Date.now()) {
  const ms = parseExpiryEnd(expiresAt);
  if (!ms) return null;
  return Math.max(0, Math.ceil((ms - now) / 86400000));
}

function generateDeviceId() {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 8; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return `MS-DEV-${hex.toUpperCase()}`;
}

function detectDeviceName() {
  try {
    const ua = String(navigator.userAgent || '');
    const androidMatch = ua.match(/Android\s[\d.]+;\s*([^;)]+)/i);
    if (androidMatch && androidMatch[1]) return androidMatch[1].replace(/Build\/.*/i, '').trim().slice(0, 48);
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Windows/i.test(ua)) return 'Windows PC';
    if (/Macintosh/i.test(ua)) return 'Mac';
    return 'Mobile Device';
  } catch {
    return 'Mobile Device';
  }
}

function detectPlatform() {
  try {
    if (Capacitor.isNativePlatform()) return Capacitor.getPlatform();
    if (/iPhone|iPad|iPod/i.test(navigator.userAgent || '')) return 'ios-web';
    if (/Android/i.test(navigator.userAgent || '')) return 'android-web';
    return 'web';
  } catch {
    return 'unknown';
  }
}

/**
 * Pure local license check (unit-testable).
 * Returns { active, reason, daysLeft }.
 */
export function evaluateLocalLicense(lic, deviceId, now = Date.now()) {
  if (!lic || !lic.code) {
    return { active: false, reason: 'not_activated', daysLeft: null };
  }
  if (lic.status && lic.status !== 'active') {
    return { active: false, reason: lic.status, daysLeft: 0 };
  }
  if (lic.deviceId && deviceId && lic.deviceId !== deviceId) {
    return { active: false, reason: 'device_mismatch', daysLeft: 0 };
  }
  const expMs = parseExpiryEnd(lic.expiresAt);
  if (expMs && now > expMs) {
    return { active: false, reason: 'expired', daysLeft: 0 };
  }
  return {
    active: true,
    reason: 'active',
    daysLeft: expMs ? Math.max(0, Math.ceil((expMs - now) / 86400000)) : null,
  };
}

export class LicenseManager {
  constructor(engine) {
    this.e = engine;
    this.checking = false;
    this.error = '';
    this._stream = null;
    this._streamKey = '';
    this.liveConnected = false;
    this.deviceId = this._initDeviceIdSync();
    this.deviceName = detectDeviceName();
    this.platform = detectPlatform();
  }

  _initDeviceIdSync() {
    if (this.e.config?.deviceId) return this.e.config.deviceId;
    try {
      const stored = localStorage.getItem(DEVICE_ID_KEY);
      if (stored) return stored;
    } catch {}
    const id = generateDeviceId();
    try { localStorage.setItem(DEVICE_ID_KEY, id); } catch {}
    return id;
  }

  syncDeviceIdFromConfig() {
    if (this.e.config?.deviceId) {
      this.deviceId = this.e.config.deviceId;
      try { localStorage.setItem(DEVICE_ID_KEY, this.deviceId); } catch {}
    } else {
      this.e.config.deviceId = this.deviceId;
    }
  }

  serverUrl() {
    const raw = String(this.e.config?.licenseServerUrl || DEFAULT_LICENSE_SERVER || '').trim();
    return raw.replace(/\/+$/, '');
  }

  async setServerUrl(url) {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    this.e.config.licenseServerUrl = clean;
    await this.e._saveConfig();
    this.e._emitNow();
  }

  info() {
    const lic = this.e.config?.license || null;
    const ev = evaluateLocalLicense(lic, this.deviceId);
    const srv = this.serverUrl();
    return {
      active: ev.active,
      isAdmin: !!(ev.active && lic?.isAdmin),
      reason: ev.reason,
      code: lic?.code || '',
      maskedCode: lic?.code ? maskCode(lic.code) : '',
      plan: lic?.plan || '1-Year License',
      activatedAt: lic?.activatedAt || null,
      expiresAt: lic?.expiresAt || null,
      daysLeft: ev.daysLeft,
      lastVerifiedAt: lic?.lastVerifiedAt || null,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: this.platform,
      serverUrl: srv,
      buyUrl: srv ? `${srv}/#buy` : '',
      liveConnected: this.liveConnected,
      checking: this.checking,
      error: this.error,
    };
  }

  /**
   * Opens a lightweight real-time SSE connection so Admin OFF / Delete / Reset Device /
   * Expiry changes take effect in < 1 second inside open user apps!
   */
  startStream() {
    if (typeof EventSource === 'undefined') return;
    const lic = this.e.config?.license;
    const srv = this.serverUrl();
    if (!lic?.code || !srv || !evaluateLocalLicense(lic, this.deviceId).active) {
      this.stopStream();
      return;
    }
    const key = `${srv}|${lic.code}|${this.deviceId}`;
    if (this._stream && this._streamKey === key) return;
    this.stopStream();
    this._streamKey = key;
    const url = `${srv}/api/license/stream?code=${encodeURIComponent(lic.code)}&deviceId=${encodeURIComponent(this.deviceId)}`;
    try {
      const es = new EventSource(url);
      this._stream = es;
      es.addEventListener('open', () => {
        this.liveConnected = true;
        this.e._emit();
      });
      es.addEventListener('error', () => {
        this.liveConnected = false;
      });
      es.addEventListener('license', async (ev) => {
        try {
          const data = JSON.parse(ev.data || '{}');
          const cur = this.e.config?.license;
          if (!cur) return;
          if (data.ok) {
            const nextAdmin = data.isAdmin !== undefined ? !!data.isAdmin : !!cur.isAdmin;
            const changed = data.expiresAt !== cur.expiresAt || cur.status !== 'active' || nextAdmin !== !!cur.isAdmin;
            this.e.config.license = {
              ...cur,
              expiresAt: data.expiresAt ?? cur.expiresAt,
              plan: data.plan || cur.plan,
              isAdmin: nextAdmin,
              status: 'active',
              lastVerifiedAt: Date.now(),
            };
            await this.e._saveConfig();
            if (changed) this.e._emitNow();
          } else {
            // INSTANT real-time lock!
            this.e.config.license = {
              ...cur,
              status: data.reason || 'disabled',
              expiresAt: data.expiresAt ?? cur.expiresAt,
              lastVerifiedAt: Date.now(),
            };
            this.error = data.error || 'Your license was deactivated by admin.';
            this.stopStream();
            await this.e._saveConfig();
            this.e._emitNow();
          }
        } catch {}
      });
    } catch {
      this.liveConnected = false;
    }
  }

  stopStream() {
    if (this._stream) {
      try { this._stream.close(); } catch {}
      this._stream = null;
    }
    this._streamKey = '';
    this.liveConnected = false;
  }

  async activate(rawCode, serverUrlOverride) {
    const code = normalizeCode(rawCode);
    if (!code) {
      this.error = 'Enter your Activation Code (e.g. MS-XXXX-XXXX-XXXX).';
      this.e._emitNow();
      return { ok: false, error: this.error };
    }
    if (serverUrlOverride !== undefined) {
      const clean = String(serverUrlOverride || '').trim().replace(/\/+$/, '');
      this.e.config.licenseServerUrl = clean;
    }
    const srv = this.serverUrl();
    if (!srv) {
      this.error = 'License server URL is not configured yet.';
      this.e._emitNow();
      return { ok: false, error: this.error };
    }

    this.checking = true;
    this.error = '';
    this.e._emitNow();
    try {
      const res = await fetch(`${srv}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          platform: this.platform,
          appVersion: this.e.updater?.currentVersion || '0.8.3',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        this.error = data.error || `Activation failed (HTTP ${res.status})`;
        return { ok: false, reason: data.reason || 'denied', error: this.error };
      }

      this.e.config.deviceId = this.deviceId;
      this.e.config.license = {
        code: data.code,
        deviceId: this.deviceId,
        isAdmin: !!data.isAdmin,
        activatedAt: data.activatedAt,
        expiresAt: data.expiresAt,
        plan: data.plan || '1-Year License',
        status: 'active',
        lastVerifiedAt: Date.now(),
      };
      await this.e._saveConfig();
      this.error = '';
      this.e.log(`License activated: ${maskCode(data.code)} (valid until ${data.expiresAt || 'N/A'})`);
      this.startStream();
      if (typeof this.e.afterLicenseActivated === 'function') {
        this.e.afterLicenseActivated().catch(() => {});
      }
      return { ok: true, license: this.e.config.license };
    } catch (err) {
      this.error = `Could not reach license server: ${err.message || 'Check internet'}`;
      return { ok: false, error: this.error };
    } finally {
      this.checking = false;
      this.e._emitNow();
    }
  }

  async verify({ force = false } = {}) {
    this.syncDeviceIdFromConfig();
    const lic = this.e.config?.license;
    const srv = this.serverUrl();
    if (!lic?.code || !srv) return this.info();
    if (this.checking) return this.info();
    if (!force && lic.lastVerifiedAt && Date.now() - lic.lastVerifiedAt < VERIFY_INTERVAL_MS && lic.status === 'active') {
      return this.info();
    }

    this.checking = true;
    this.error = '';
    if (force) this.e._emitNow();
    try {
      const res = await fetch(`${srv}/api/license/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: lic.code,
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          platform: this.platform,
          appVersion: this.e.updater?.currentVersion || '0.8.3',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        this.e.config.license = {
          ...lic,
          code: data.code || lic.code,
          deviceId: this.deviceId,
          isAdmin: !!data.isAdmin,
          activatedAt: data.activatedAt || lic.activatedAt,
          expiresAt: data.expiresAt || lic.expiresAt,
          plan: data.plan || lic.plan,
          status: 'active',
          lastVerifiedAt: Date.now(),
        };
        await this.e._saveConfig();
        this.error = '';
        this.startStream();
      } else if (res.status === 403 || res.status === 404) {
        // Admin explicitly disabled, expired, deleted, or reset this license!
        this.e.config.license = {
          ...lic,
          status: data.reason || 'disabled',
          expiresAt: data.expiresAt || lic.expiresAt,
          lastVerifiedAt: Date.now(),
        };
        this.error = data.error || 'Your license is no longer active.';
        this.stopStream();
        await this.e._saveConfig();
      }
    } catch {
      // Offline grace: keep previously verified active license until expiry
    } finally {
      this.checking = false;
      this.e._emitNow();
    }
    return this.info();
  }

  async clearLicense() {
    this.stopStream();
    this.e.config.license = null;
    this.error = '';
    await this.e._saveConfig();
    this.e._emitNow();
  }
}
