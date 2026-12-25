// In-app updater powered by GitHub Releases (Jahirul077/Tele2Drive-Mobile).
// Checks for newer versions, downloads the APK with live progress, and triggers
// Android's native package installer for one-tap in-place updates.
import { Capacitor, registerPlugin } from '@capacitor/core';

const AppUpdater = registerPlugin('AppUpdater');

export const REPO = 'Jahirul077/Tele2Drive-Mobile';
export const FALLBACK_VERSION = '0.2.1';
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export function parseVersion(v) {
  return String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
}

export function isNewerVersion(remote, current) {
  const a = parseVersion(remote);
  const b = parseVersion(current);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

export class UpdaterManager {
  constructor(engine) {
    this.e = engine;
    this.currentVersion = FALLBACK_VERSION;
    this.available = null; // { version, tag, url, size, notes, htmlUrl }
    this.checking = false;
    this.downloading = false;
    this.progress = null; // { done, total, pct }
    this.needPermission = false;
    this.dismissedTag = null;
    this.lastCheck = null;
    this.lastError = null;
    this._listenerAdded = false;
  }

  info() {
    return {
      supported: Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android',
      currentVersion: this.currentVersion,
      available: this.available,
      showBanner: !!(this.available && this.available.tag !== this.dismissedTag),
      checking: this.checking,
      downloading: this.downloading,
      progress: this.progress,
      needPermission: this.needPermission,
      lastCheck: this.lastCheck,
      lastError: this.lastError,
    };
  }

  async init() {
    this.lastCheck = this.e.config.updateLastCheck || null;
    this.dismissedTag = this.e.config.updateDismissedTag || null;
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    try {
      const v = await AppUpdater.getAppVersion();
      if (v?.versionName) this.currentVersion = v.versionName;
    } catch {}
    if (!this._listenerAdded) {
      this._listenerAdded = true;
      AppUpdater.addListener('downloadProgress', (prog) => {
        this.progress = prog;
        this.e._emit();
      }).catch(() => {});
    }
    this.e._emit();
  }

  async check({ force = false } = {}) {
    if (this.checking) return this.available;
    if (!force && this.lastCheck && Date.now() - this.lastCheck < CHECK_INTERVAL_MS) {
      return this.available;
    }
    this.checking = true;
    this.lastError = null;
    this.e._emit();
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      this.lastCheck = Date.now();
      this.e.config.updateLastCheck = this.lastCheck;
      await this.e._saveConfig();
      if (res.status === 404) {
        this.available = null;
        return null;
      }
      if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status}`);
      const rel = await res.json();
      const tag = String(rel.tag_name || '').trim();
      const version = tag.replace(/^v/i, '');
      const apkAsset = (rel.assets || []).find((a) =>
        typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk')
      );
      if (apkAsset && isNewerVersion(version, this.currentVersion)) {
        this.available = {
          tag,
          version,
          url: apkAsset.browser_download_url,
          size: apkAsset.size || 0,
          notes: String(rel.body || '').slice(0, 600),
          htmlUrl: rel.html_url || `https://github.com/${REPO}/releases/latest`,
        };
        if (this.dismissedTag && this.dismissedTag !== tag) {
          this.dismissedTag = null;
        }
      } else {
        this.available = null;
      }
      return this.available;
    } catch (err) {
      this.lastError = err.message || 'Update check failed';
      return null;
    } finally {
      this.checking = false;
      this.e._emit();
    }
  }

  async dismiss() {
    if (this.available) {
      this.dismissedTag = this.available.tag;
      this.e.config.updateDismissedTag = this.dismissedTag;
      await this.e._saveConfig();
      this.e._emit();
    }
  }

  async install() {
    if (!this.available || this.downloading) return;
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
      window.open(this.available.htmlUrl, '_blank');
      return;
    }
    this.downloading = true;
    this.progress = { done: 0, total: this.available.size || 0, pct: 0 };
    this.lastError = null;
    this.needPermission = false;
    this.e._emit();
    try {
      const r = await AppUpdater.downloadAndInstall({ url: this.available.url });
      if (r?.needPermission) {
        this.needPermission = true;
        this.lastError = 'Allow "Install unknown apps" for Tele2Drive, then tap Install Update.';
      }
    } catch (err) {
      this.lastError = err.message || 'Download failed';
    } finally {
      this.downloading = false;
      this.e._emit();
    }
  }

  async openPermissionAndInstall() {
    if (!Capacitor.isNativePlatform()) return;
    try {
      await AppUpdater.openInstallPermissionSettings();
    } catch {}
  }

  async installCached() {
    this.lastError = null;
    this.needPermission = false;
    try {
      const r = await AppUpdater.installCachedApk();
      if (r?.needPermission) {
        this.needPermission = true;
        this.lastError = 'Allow "Install unknown apps" for Tele2Drive first.';
      }
    } catch (err) {
      this.lastError = err.message || 'Could not start installer';
    }
    this.e._emit();
  }
}
