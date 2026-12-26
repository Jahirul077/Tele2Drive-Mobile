// MeghSilo Mobile SPA Controller
import { MobileEngine } from '../core/engine.js';
import { validateApiKey } from '../core/telegram-client.js';
import { baseOf, norm } from '../core/index-store.js';
import { icons, iconForFile } from './icons.js';
import { initNativeUI, saveBlobToDevice, shareBlob, shareTextLink, copyTextSafe, applyStatusBarTheme } from './native.js';
import { GalleryLightbox } from './lightbox.js';
import { PinPad } from './pin-pad.js';
import { COUNTRY_CODES, detectDialCode, combinePhone } from './country-codes.js';
import { guessMime } from '../core/telegram-client.js';

const root = document.getElementById('app');

let state = {};
let activeTab = 'files'; // files | transfers | sync | settings
let currentPath = '/';
let searchQuery = '';
let viewMode = localStorage.getItem('meghsilo_view_mode') === 'grid' ? 'grid' : 'list';
let sortMode = localStorage.getItem('meghsilo_sort_mode') || 'newest'; // newest | name | size
let themeMode = localStorage.getItem('meghsilo_theme') || 'midnight'; // midnight | oled | light
let pausedAt = 0;
let loginMode = 'phone'; // phone | qr
let selectedDial = detectDialCode();
let localPhoneInput = '';
let modal = null; // { kind: ... }
let toastTimer = null;
let cachedChats = null;
let busyFlag = false;
let isScrolling = false;
let scrollEndTimer = null;
let pendingRender = false;
let lastScrollTop = 0;
let thumbObserver = null;
let lastRenderSig = '';
let lastContentSig = '';
let lastModalRef = null;
let lastModalKind = '';
let lastRenderedPath = '/';
let lastRenderedTab = 'files';
let searchDebounce = null;
let shownUpdateToastVer = null;
let shownAvailToastTag = null;
let licenseCodeInput = '';
let licenseServerInput = '';
let showServerBox = false;
let isEditingAlbums = false;
let draftAlbumIds = new Set();

function displayChannelTitle(title) {
  const t = String(title || '').trim();
  if (!t || /tele2drive|teledisco/i.test(t)) return 'MeghSilo';
  return t;
}

const STORAGE_QUOTA_BYTES = 1024 * 1024 * 1024 * 1024 * 1024; // 1 PB displayed cloud quota

const engine = new MobileEngine((next) => {
  state = next;
  // Defer background re-renders while the user is actively scrolling so the UI
  // and bottom nav bar never stutter or jump.
  if (isScrolling) {
    pendingRender = true;
    return;
  }
  render();
});
// Populate state synchronously so frame 0 opens straight into Files when logged in!
state = engine.state();

const lightbox = new GalleryLightbox({
  engine,
  onToast: (msg, err) => toast(msg, err),
});

const pinPad = new PinPad();

function applyTheme(t) {
  themeMode = ['midnight', 'oled', 'light'].includes(t) ? t : 'midnight';
  document.documentElement.setAttribute('data-theme', themeMode);
  try { localStorage.setItem('meghsilo_theme', themeMode); } catch {}
  applyStatusBarTheme(themeMode);
}

function showAppLockIfNeeded() {
  if (engine.appLocked && !pinPad.isOpen()) {
    pinPad.open({
      mode: 'unlock',
      title: 'MeghSilo Locked',
      subtitle: 'Enter your 4-digit PIN to continue',
      onVerify: (pin) => engine.unlockApp(pin),
    });
  }
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
  if (b < 1024 * 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (b < 1024 * 1024 * 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024 * 1024)).toFixed(2) + ' TB';
  return (b / (1024 * 1024 * 1024 * 1024 * 1024)).toFixed(2) + ' PB';
}

function fmtTime(ms) {
  if (!ms) return 'Never';
  const d = new Date(ms);
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function toast(msg, isError = false) {
  let el = document.querySelector('.toast');
  if (el) el.remove();
  el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = msg;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), isError ? 4200 : 2800);
}

function closeModal() {
  if (modal?.previewUrl) {
    URL.revokeObjectURL(modal.previewUrl);
  }
  modal = null;
  render();
}

function renderActivationGate() {
  const lic = state.license || {};
  const srvVal = licenseServerInput || lic.serverUrl || '';
  const heading = lic.reason === 'expired'
    ? 'License Expired'
    : lic.reason === 'disabled'
      ? 'License Disabled'
      : lic.reason === 'device_mismatch'
        ? 'Device Mismatch'
        : 'Activate MeghSilo';
  const desc = lic.reason === 'expired'
    ? `Your license expired on ${esc(lic.expiresAt || '')}. Renew for 1 more year to continue.`
    : lic.reason === 'disabled'
      ? 'Your Activation Code has been turned off by the admin.'
      : lic.reason === 'device_mismatch'
        ? 'Each Activation Code works on 1 device only. Enter your own code to continue.'
        : 'Enter your 1-year Activation Code before signing in to Telegram. Even shared APKs require a valid code.';
  return `
    <div class="sub-screen">
      <div class="sub-wrap">
        <div class="sub-hero">
          <img src="./icon.png" alt="MeghSilo" />
          <h1>${heading}</h1>
          <p>${desc}</p>
          <span class="sub-price">৳500 / year · 1 Device License</span>
        </div>

        <div class="card">
          <h2>Enter Activation Code</h2>
          <label class="field">
            Activation Code
            <div class="row" style="gap:7px">
              <input id="inpLicCode" class="grow" type="text" inputmode="text" autocomplete="off" autocorrect="off" autocapitalize="characters" spellcheck="false" placeholder="MS-XXXX-XXXX-XXXX" value="${esc(licenseCodeInput || lic.code || '')}" style="text-align:center;font-family:ui-monospace,Consolas,monospace;font-size:15.5px;letter-spacing:0.8px" />
              <button class="btn secondary small" id="btnPasteLicCode" type="button" style="flex:none;height:44px;padding:0 12px">Paste</button>
            </div>
          </label>
          ${
            showServerBox || !lic.serverUrl
              ? `<label class="field">
                   License Server URL
                   <input id="inpLicServer" type="url" autocomplete="off" autocapitalize="none" placeholder="https://your-license-server.com" value="${esc(srvVal)}" />
                 </label>`
              : ''
          }
          ${lic.error ? `<div class="notice" style="border-color:rgba(255,92,122,0.45);background:rgba(255,92,122,0.12);color:var(--red)">${esc(lic.error)}</div>` : ''}
          <button class="btn primary full" id="btnActivateLic" ${lic.checking ? 'disabled' : ''}>${icons.shield} ${lic.checking ? 'Activating...' : 'Activate App'}</button>
          ${lic.buyUrl ? `<button class="btn secondary full" id="btnBuyLic">${icons.link} Buy Activation Code (৳500 / yr)</button>` : ''}
        </div>

        <div class="card" style="padding:11px 14px">
          <div class="row" style="justify-content:space-between">
            <span class="muted" style="font-size:11.5px">Device ID: <code style="color:var(--text)">${esc(lic.deviceId || '-')}</code></span>
            <button class="btn secondary small" id="btnCopyDevId" data-copy-val="${esc(lic.deviceId || '')}">Copy</button>
          </div>
          ${lic.serverUrl ? `<button class="btn secondary small" id="btnToggleServerBox" style="align-self:flex-start;margin-top:4px">${showServerBox ? 'Hide Server URL' : 'Server Settings'}</button>` : ''}
        </div>
      </div>
    </div>
  `;
}

function handleHardwareBack() {
  if (pinPad.isOpen()) {
    if (!engine.appLocked) pinPad.close();
    return true;
  }
  if (!state.license?.active) {
    return true;
  }
  if (lightbox.isOpen()) {
    lightbox.close();
    return true;
  }
  if (modal) {
    closeModal();
    return true;
  }
  if (state.status === 'connected' && activeTab === 'memories' && state.memories?.activeGroup) {
    engine.memories.closeGroup();
    return true;
  }
  if (state.status === 'connected' && activeTab === 'files') {
    if (searchQuery) {
      searchQuery = '';
      render();
      return true;
    }
    if (currentPath !== '/') {
      const i = currentPath.lastIndexOf('/');
      currentPath = i <= 0 ? '/' : currentPath.slice(0, i);
      render();
      return true;
    }
  }
  if (state.status === 'connected' && activeTab !== 'files') {
    activeTab = 'files';
    render();
    return true;
  }
  return false;
}

// ---------- Views ----------
function renderApiSetup(isChange = false) {
  return `
    <div class="shell">
      <div class="topbar">
        <div class="brand">
          <img src="./icon.png" alt="MeghSilo" />
          <div class="brand-text">
            <b>MeghSilo</b>
            <small>${isChange ? 'Update Telegram API Key' : 'First-time Setup'}</small>
          </div>
        </div>
        ${isChange ? `<button class="icon-btn" id="btnCancelKey">${icons.x}</button>` : ''}
      </div>
      <div class="content">
        <div class="auth-wrap">
          <div class="auth-hero">
            <img src="./icon.png" alt="MeghSilo" />
            <h1>Connect Telegram API</h1>
            <p>No app key is baked into this build. Enter your own <code>api_id</code> and <code>api_hash</code> from Telegram.</p>
          </div>
          <div class="card">
            <h2>1. Get your free key</h2>
            <p>Open <a href="https://my.telegram.org" target="_blank" rel="noopener">my.telegram.org</a> → sign in → <b>API development tools</b> → create an app.</p>
            <label class="field">
              api_id (digits)
              <input id="inpApiId" type="number" inputmode="numeric" placeholder="e.g. 12345678" value="${esc(state.apiId || '')}" />
            </label>
            <label class="field">
              api_hash (32 hex chars)
              <input id="inpApiHash" type="text" autocomplete="off" autocapitalize="none" placeholder="0123456789abcdef..." />
            </label>
            <button class="btn primary full" id="btnSaveKey" ${busyFlag ? 'disabled' : ''}>${busyFlag ? 'Checking with Telegram...' : 'Validate & Save Key'}</button>
          </div>
          <div class="notice">
            Never use official Telegram client keys. Your key stays stored privately on this device.
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderLogin() {
  const s = state.status;
  let inner = '';

  if (s === 'reconnecting') {
    inner = `
      <div class="card">
        <h2>${state.offline ? 'Waiting for internet...' : 'Connecting to Telegram...'}</h2>
        <p>${state.offline ? 'Could not reach Telegram right now. Retrying automatically.' : 'Signing in with your saved session.'}</p>
        <button class="btn secondary full" id="btnStopReconnect">Sign in with another account</button>
      </div>
    `;
  } else if (s === 'waiting-code') {
    inner = `
      <div class="card">
        <h2>Enter Verification Code</h2>
        <p>Sent to <b>${esc(state.phone)}</b> (check your Telegram app or SMS).</p>
        <label class="field">
          Login Code
          <input id="inpCode" type="number" inputmode="numeric" placeholder="12345" autocomplete="one-time-code" />
        </label>
        <button class="btn primary full" id="btnVerifyCode" ${busyFlag ? 'disabled' : ''}>${busyFlag ? 'Verifying...' : 'Sign In'}</button>
        <button class="btn secondary full" id="btnBackPhone">Change phone number</button>
      </div>
    `;
  } else if (s === 'waiting-password') {
    inner = `
      <div class="card">
        <h2>Two-Step Verification</h2>
        <p>Your Telegram account has a cloud password enabled.</p>
        <label class="field">
          2FA Password
          <input id="inp2fa" type="password" placeholder="Telegram cloud password" />
        </label>
        <button class="btn primary full" id="btnVerify2fa" ${busyFlag ? 'disabled' : ''}>${busyFlag ? 'Checking...' : 'Unlock Account'}</button>
      </div>
    `;
  } else {
    inner = `
      <div class="tabs">
        <button class="tab ${loginMode === 'phone' ? 'active' : ''}" id="tabPhone">Phone Number</button>
        <button class="tab ${loginMode === 'qr' ? 'active' : ''}" id="tabQr">QR Code</button>
      </div>
      ${
        loginMode === 'phone'
          ? `
        <div class="card">
          <h2>Sign in with Phone</h2>
          <p>Country code is auto-detected. Just enter your local number.</p>
          <div class="row">
            <select id="selDialCode" style="width:128px;flex:none">
              ${COUNTRY_CODES.map((c) => `<option value="${esc(c.dial)}" ${selectedDial === c.dial ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}
            </select>
            <input id="inpPhone" class="grow" type="tel" inputmode="tel" placeholder="1700000000" value="${esc(localPhoneInput)}" />
          </div>
          <button class="btn primary full" id="btnSendCode" ${busyFlag ? 'disabled' : ''}>${busyFlag ? 'Sending...' : 'Send Login Code'}</button>
        </div>
      `
          : `
        <div class="card">
          <div class="qr-wrap">
            <div class="qr-box">
              ${state.qr?.dataUrl ? `<img src="${state.qr.dataUrl}" alt="Telegram Login QR" />` : 'Generating QR...'}
            </div>
            <p style="text-align:center">On another device: Telegram → Settings → Devices → Link Desktop Device</p>
          </div>
        </div>
      `
      }
      ${state.apiSource === 'builtin' ? '' : `<button class="btn secondary small" id="btnChangeKey" style="align-self:center">Change API Key (${esc(state.apiId || '')})</button>`}
    `;
  }

  return `
    <div class="shell">
      <div class="topbar">
        <div class="brand">
          <img src="./icon.png" alt="MeghSilo" />
          <div class="brand-text">
            <b>MeghSilo</b>
            <small>Unlimited Cloud Drive</small>
          </div>
        </div>
      </div>
      <div class="content">
        <div class="auth-wrap">
          <div class="auth-hero">
            <img src="./icon.png" alt="MeghSilo" />
            <h1>MeghSilo</h1>
            <p>Your unlimited private cloud drive powered by Telegram — synced seamlessly across your devices.</p>
          </div>
          ${inner}
          <div class="notice">
            Beta: keep backups of anything irreplaceable. Your files stay in your own private Telegram channels.
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderBreadcrumbs() {
  const segs = currentPath === '/' ? [] : currentPath.split('/').filter(Boolean);
  let html = `<button class="crumb ${segs.length === 0 ? 'active' : ''}" data-nav="/">Drive</button>`;
  let acc = '';
  for (let i = 0; i < segs.length; i++) {
    acc += '/' + segs[i];
    const isLast = i === segs.length - 1;
    html += `<span class="crumb-sep">/</span><button class="crumb ${isLast ? 'active' : ''}" data-nav="${esc(acc)}">${esc(segs[i])}</button>`;
  }
  return `<div class="breadcrumbs">${html}</div>`;
}

function isPreviewableThumb(name) {
  return /\.(jpe?g|png|gif|webp|bmp|mp4|mkv|mov|webm|m4v|3gp)$/i.test(String(name || ''));
}

function isVideoFile(name) {
  return /\.(mp4|mkv|mov|webm|m4v|3gp)$/i.test(String(name || ''));
}

function sortedItems(list) {
  const showHidden = !!state.security?.hiddenUnlocked;
  const visible = showHidden ? list : list.filter((n) => !engine.isHidden(n.path));
  return visible.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    if (sortMode === 'newest') return (b.mtime || 0) - (a.mtime || 0);
    if (sortMode === 'size') return (b.size || 0) - (a.size || 0);
    return baseOf(a.path).localeCompare(baseOf(b.path));
  });
}

function sortLabel() {
  return sortMode === 'newest' ? 'Newest' : sortMode === 'size' ? 'Largest' : 'A–Z';
}

function renderFilesTab() {
  const stats = state.stats || { files: 0, dirs: 0, bytes: 0 };
  const items = searchQuery.trim()
    ? sortedItems(engine.index.search(searchQuery))
    : sortedItems(engine.index.list(currentPath));

  const encWarning = state.crypto?.needsPassword
    ? `<div class="notice" style="margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:8px">
         <span>Encrypted files locked.</span>
         <button class="btn small secondary" id="btnGoUnlock">Unlock</button>
       </div>`
    : '';

  let listHtml = '';
  if (!items.length) {
    listHtml = `<div class="empty">
         <b>${searchQuery ? 'No matching files' : 'This folder is empty'}</b>
         ${searchQuery ? 'Try another search term.' : 'Tap + to upload files or create a folder, or sync from the Sync tab.'}
       </div>`;
  } else if (viewMode === 'grid') {
    listHtml = `<div class="file-grid">
      ${items
        .map((n) => {
          const name = baseOf(n.path);
          if (n.type === 'dir') {
            const isHid = engine.isHidden(n.path);
            return `
              <div class="grid-tile is-folder" data-open-dir="${esc(n.path)}">
                <div class="grid-fallback">${icons.folder}</div>
                ${isHid ? `<span class="grid-badge">HIDDEN</span>` : ''}
                <div class="grid-label">${esc(name)}</div>
                <button class="grid-menu" data-node-menu="${esc(n.path)}" aria-label="Actions">${icons.more}</button>
              </div>
            `;
          }
          const ic = iconForFile(name);
          const wantsThumb = isPreviewableThumb(name);
          const cachedUrl = wantsThumb ? engine.peekThumbUrl(n) : null;
          const isEnc = (n.parts || []).some((pt) => pt && pt.cx);
          return `
            <div class="grid-tile" data-open-file="${esc(n.path)}" ${wantsThumb && !cachedUrl ? `data-thumb-path="${esc(n.path)}" data-thumb-mode="grid"` : ''}>
              ${cachedUrl ? `<img src="${cachedUrl}" alt="${esc(name)}" decoding="async" />` : `<div class="grid-fallback">${ic.svg}</div>`}
              ${isVideoFile(name) ? `<span class="grid-badge">VIDEO</span>` : isEnc ? `<span class="grid-badge">LOCK</span>` : ''}
              <div class="grid-label">${esc(name)}</div>
              <button class="grid-menu" data-node-menu="${esc(n.path)}" aria-label="Actions">${icons.more}</button>
            </div>
          `;
        })
        .join('')}
    </div>`;
  } else {
    listHtml = `<div class="file-list">
        ${items
          .map((n) => {
            const name = baseOf(n.path);
            if (n.type === 'dir') {
              const count = engine.index.childCount(n.path);
              const isHid = engine.isHidden(n.path);
              return `
                <div class="file-item" data-open-dir="${esc(n.path)}">
                  <div class="file-ic ic-folder">${icons.folder}</div>
                  <div class="file-meta">
                    <div class="file-name">${esc(name)}</div>
                    <div class="file-sub">
                      <span>${searchQuery ? esc(n.path) : `${count} item${count === 1 ? '' : 's'}`}</span>
                      ${isHid ? `<span class="badge-hidden">${icons.eyeOff}Hidden</span>` : ''}
                    </div>
                  </div>
                  <button class="icon-btn" data-node-menu="${esc(n.path)}" aria-label="Actions">${icons.more}</button>
                </div>
              `;
            }
            const ic = iconForFile(name);
            const isEnc = (n.parts || []).some((pt) => pt && pt.cx);
            const wantsThumb = isPreviewableThumb(name);
            const cachedUrl = wantsThumb ? engine.peekThumbUrl(n) : null;
            const sub = `${fmtBytes(n.size)}${n.parts?.length > 1 ? ` · ${n.parts.length} parts` : ''}`;
            return `
              <div class="file-item" data-open-file="${esc(n.path)}">
                <div class="file-ic ${ic.cls}${wantsThumb ? ' has-thumb' : ''}" ${wantsThumb && !cachedUrl ? `data-thumb-path="${esc(n.path)}" data-thumb-mode="list"` : ''}>
                  ${cachedUrl ? `<img class="file-thumb-img" src="${cachedUrl}" alt="${esc(name)}" decoding="async" />` : ic.svg}
                </div>
                <div class="file-meta">
                  <div class="file-name">${esc(name)}</div>
                  <div class="file-sub">
                    <span>${searchQuery ? esc(n.path) : sub}</span>
                    ${isEnc ? `<span class="badge-enc">${icons.lock}Encrypted</span>` : ''}
                  </div>
                </div>
                <button class="icon-btn" data-node-menu="${esc(n.path)}" aria-label="Actions">${icons.more}</button>
              </div>
            `;
          })
          .join('')}
      </div>`;
  }

  return `
    ${encWarning}
    <div class="stats-grid">
      <div class="stat-card"><b>${stats.files}</b><span>Files</span></div>
      <div class="stat-card"><b>${stats.dirs}</b><span>Folders</span></div>
      <div class="stat-card"><b>${fmtBytes(stats.bytes)}</b><span>of 1 PB</span></div>
    </div>
    <div class="search-row">
      <div class="search-bar">
        ${icons.search}
        <input id="inpSearch" type="search" placeholder="Search all files & folders..." value="${esc(searchQuery)}" />
        ${searchQuery ? `<button class="search-clear" id="btnClearSearch">${icons.x}</button>` : ''}
      </div>
      <button class="view-toggle" id="btnToggleView" aria-label="Toggle Grid/List">${viewMode === 'grid' ? icons.list : icons.grid}</button>
    </div>
    ${searchQuery ? `<div class="muted" style="font-size:12px;margin-bottom:8px">${items.length} result(s) for "${esc(searchQuery)}"</div>` : `<div class="crumb-row">${renderBreadcrumbs()}<button class="sort-pill" id="btnCycleSort">Sort: ${sortLabel()}</button></div>`}
    ${listHtml}
  `;
}

function renderMemoriesTab() {
  const mem = state.memories || { groups: [], activeGroup: null, items: [] };
  const active = mem.activeGroup;

  if (active) {
    const items = mem.items || [];
    const members = mem.memberCount || active.memberCount || 0;
    return `
      <div class="mem-toolbar">
        <button class="btn primary grow" id="btnMemUpload">${icons.upload} Add Photo / Video</button>
        <button class="btn secondary" id="btnMemInvite" data-mem-invite="${esc(active.id)}">${icons.link} Invite</button>
        <button class="icon-btn ${mem.loadingItems ? 'spinning' : ''}" id="btnMemRefresh" aria-label="Refresh" style="border:1px solid var(--border);background:var(--panel)">${icons.sync}</button>
      </div>
      <div class="muted" style="font-size:12px;margin:-4px 0 10px">
        ${members ? `${members} member${members === 1 ? '' : 's'} · ` : ''}${items.length} photo(s) & video(s) · Original quality
      </div>
      ${mem.error ? `<div class="notice" style="margin-bottom:10px">${esc(mem.error)}</div>` : ''}
      ${
        mem.loadingItems && !items.length
          ? `<div class="empty"><b>Loading shared memories...</b>Fetching photos & videos from the group.</div>`
          : !items.length
            ? `<div class="empty"><b>No memories yet</b>Tap <b>Add Photo / Video</b> to upload in original quality, or <b>Invite</b> friends to join this private group!</div>`
            : `<div class="file-grid">
                 ${items
                   .map((n, i) => {
                     const name = n.name || baseOf(n.path);
                     const ic = iconForFile(name);
                     const wantsThumb = isPreviewableThumb(name);
                     const cachedUrl = wantsThumb ? engine.peekThumbUrl(n) : null;
                     const isVid = isVideoFile(name);
                     return `
                       <div class="grid-tile" data-open-mem-idx="${i}" ${wantsThumb && !cachedUrl ? `data-mem-idx="${i}" data-thumb-mode="grid"` : ''}>
                         ${cachedUrl ? `<img src="${cachedUrl}" alt="${esc(name)}" decoding="async" />` : `<div class="grid-fallback">${ic.svg}</div>`}
                         ${isVid ? `<span class="grid-badge">VIDEO</span>` : ''}
                         <div class="mem-sender">${esc(n.senderName || 'Friend')}</div>
                       </div>
                     `;
                   })
                   .join('')}
               </div>`
      }
    `;
  }

  const groups = mem.groups || [];
  return `<div class="stack">
    <div class="mem-hero">
      <h2>Memories — Private Group Albums</h2>
      <p>Create a private album for trips & events with 3, 10, or 100+ friends. Everyone can upload, view, download & share original-quality photos and videos together.</p>
      <div class="row wrap">
        <button class="btn primary grow" id="btnMemCreate">${icons.plus} New Memory</button>
        <button class="btn secondary grow" id="btnMemJoin">${icons.link} Join by Link</button>
      </div>
      <div class="row wrap">
        <button class="btn secondary small grow" id="btnMemPickExisting">${icons.users} Add Existing Group</button>
        <button class="btn secondary small" id="btnMemScan" ${mem.loadingList ? 'disabled' : ''}>${icons.sync} ${mem.loadingList ? 'Scanning...' : 'Scan'}</button>
      </div>
    </div>
    ${mem.error ? `<div class="notice">${esc(mem.error)}</div>` : ''}
    ${
      groups.length
        ? groups
            .map(
              (g) => `
            <div class="mem-card" data-open-mem="${esc(g.id)}">
              <div class="mem-ic">${icons.users}</div>
              <div class="mem-meta">
                <b>${esc(g.title)}</b>
                <small>${g.memberCount ? `${g.memberCount} members · ` : ''}${g.lastCount ? `${g.lastCount} items` : 'Tap to open'}</small>
              </div>
              <button class="btn small secondary" data-mem-invite="${esc(g.id)}">${icons.share}</button>
              <button class="icon-btn" data-mem-menu="${esc(g.id)}" aria-label="Options">${icons.more}</button>
            </div>`
            )
            .join('')
        : `<div class="empty"><b>No Memory albums yet</b>Tap <b>New Memory</b> to create a private group album and share the invite link with your friends!</div>`
    }
  </div>`;
}

function renderTransfersTab() {
  const list = state.transfers || [];
  if (!list.length) {
    return `<div class="empty"><b>No transfers yet</b>Active uploads and downloads will appear here with live progress.</div>`;
  }
  const active = list.filter((t) => t.status === 'active');
  const finished = list.filter((t) => t.status !== 'active');
  const renderItem = (t) => {
    const pct = t.total > 0 ? Math.min(100, Math.round((t.done / t.total) * 100)) : t.status === 'done' ? 100 : 0;
    const label = t.type === 'up' ? 'Upload' : 'Download';
    const statusText = t.status === 'active' ? `${pct}%` : t.status;
    return `
      <div class="transfer-item">
        <div class="transfer-head">
          <div class="transfer-name">${esc(t.name)}</div>
          <span class="transfer-badge ${t.status}">${label} · ${esc(statusText)}</span>
          ${t.cancellable ? `<button class="icon-btn" data-cancel-tx="${esc(t.id)}" aria-label="Cancel">${icons.x}</button>` : ''}
        </div>
        <div class="bar ${t.status}"><i style="width:${pct}%"></i></div>
        <div class="file-sub">
          <span>${fmtBytes(t.done)} / ${fmtBytes(t.total)}</span>
          ${t.error ? `<span class="red">${esc(t.error)}</span>` : ''}
        </div>
      </div>
    `;
  };
  return `<div class="stack">
    ${active.length ? `<div class="muted" style="font-size:12px;font-weight:600">Active (${active.length})</div>${active.map(renderItem).join('')}` : ''}
    ${
      finished.length
        ? `<div class="row" style="margin-top:${active.length ? '6px' : '0'}">
             <span class="muted grow" style="font-size:12px;font-weight:600">Recent (${finished.length})</span>
             <button class="btn small secondary" id="btnClearTransfers">Clear History</button>
           </div>
           ${finished.map(renderItem).join('')}`
        : ''
    }
  </div>`;
}

function renderPhotosBackupCard() {
  const mb = state.mediaBackup || {};
  const albums = mb.albums || [];
  const savedIds = new Set(mb.albumIds || []);
  const albumNames = mb.albumNames || {};
  const prog = mb.progress;
  const pct = prog && prog.total > 0 ? Math.min(100, Math.round((prog.done / prog.total) * 100)) : 0;
  const activeSet = isEditingAlbums ? draftAlbumIds : savedIds;

  return `
    <div class="card">
      <div class="row">
        <h2 class="grow">Photos Auto-Sync</h2>
        ${mb.backedUpCount ? `<small class="muted">${mb.backedUpCount} saved</small>` : ''}
      </div>
      ${
        !mb.available
          ? `<div class="notice info">Gallery auto-sync runs on the Android app.</div>`
          : `
        <label class="switch-row">
          <div><b>Auto-sync on app open</b><small>Only checked folders sync automatically</small></div>
          <input type="checkbox" id="chkBackupEnabled" ${mb.enabled ? 'checked' : ''} />
        </label>
        <label class="switch-row">
          <div><b>Background Sync</b><small>Keeps uploading after you leave the app (uses extra battery)</small></div>
          <input type="checkbox" id="chkBgSync" ${mb.backgroundSync ? 'checked' : ''} />
        </label>
        <label class="switch-row">
          <div><b>Mobile Data &amp; Wi-Fi</b><small>On: uploads on both · Off: Wi-Fi only</small></div>
          <input type="checkbox" id="chkBackupMobileData" ${!mb.wifiOnly ? 'checked' : ''} />
        </label>
        <label class="switch-row">
          <div><b>Include Videos</b><small>Also sync videos in checked folders</small></div>
          <input type="checkbox" id="chkBackupVideos" ${mb.includeVideos ? 'checked' : ''} />
        </label>
        <label class="field">
          Destination folder in Drive
          <div class="row">
            <input id="inpBackupDest" type="text" value="${esc(mb.destFolder || '/Mobile Photos')}" placeholder="/Mobile Photos" />
            <button class="btn small secondary" id="btnSaveBackupDest">Save</button>
          </div>
        </label>

        <div class="row" style="margin-top:4px">
          <span class="muted grow" style="font-size:12.5px"><b>Phone Folders (${activeSet.size} selected)</b></span>
          <button class="btn small secondary" id="btnLoadAlbums">Refresh Albums</button>
          <button class="btn small ${isEditingAlbums ? 'primary' : 'secondary'}" id="btnToggleEditAlbums">${isEditingAlbums ? `${icons.check} OK` : `${icons.edit} Edit`}</button>
        </div>

        ${
          albums.length
            ? `<div id="albumInlineList" class="album-modal-list" style="max-height:none">
                 ${albums
                   .map((a) => {
                     const checked = activeSet.has(a.id);
                     return `
                   <label class="check-row" style="opacity:${isEditingAlbums || checked ? '1' : '0.58'}">
                     <input type="checkbox" data-inline-album="${esc(a.id)}" ${checked ? 'checked' : ''} ${isEditingAlbums ? '' : 'disabled'} />
                     <div class="check-meta">
                       <b>${esc(a.name)}</b>
                       <small>${a.count} item(s)${checked ? ' · Syncing' : ''}</small>
                     </div>
                   </label>`;
                   })
                   .join('')}
               </div>
               ${isEditingAlbums ? `<small class="muted">Tick the folders you want to sync, then tap <b>OK</b>.</small>` : ''}`
            : savedIds.size
              ? `<div class="album-chips">
                   ${[...savedIds].map((id) => `<span class="album-chip">${icons.check}${esc(albumNames[id] || 'Folder')}</span>`).join('')}
                 </div>
                 <small class="muted">Tap <b>Refresh Albums</b> to view all folders, then <b>Edit</b> to change.</small>`
              : `<p class="muted" style="font-size:12.5px">Tap <b>Refresh Albums</b> to load your phone folders.</p>`
        }

        <div class="row" style="margin-top:8px">
          <button class="btn small ${mb.running ? 'danger' : 'secondary'} grow" id="btnBackupPause" ${mb.paused && !mb.running ? 'disabled' : ''}>${icons.pause} Pause</button>
          <button class="btn small ${!mb.running && !mb.paused ? 'primary' : 'secondary'} grow" id="btnBackupSync" ${mb.running ? 'disabled' : ''}>${icons.sync} Sync</button>
          <button class="btn small ${mb.paused && !mb.running ? 'primary' : 'secondary'} grow" id="btnBackupResume" ${mb.running ? 'disabled' : ''}>${icons.play} Resume</button>
        </div>

        ${
          mb.running && prog
            ? `<div class="notice info">
                 <div style="margin-bottom:5px"><b>Syncing ${prog.done}/${prog.total || '?'}</b> · ${esc(prog.currentName || 'Scanning...')}</div>
                 <div class="bar"><i style="width:${pct}%"></i></div>
               </div>`
            : mb.paused
              ? `<p class="amber" style="font-size:12px;margin:2px 0 0"><b>Paused</b> — ${esc(mb.lastStatus || 'Tap Resume to check & upload new files.')}</p>`
              : mb.lastStatus
                ? `<p class="muted" style="font-size:12px">${esc(mb.lastStatus)}</p>`
                : `<p class="muted" style="font-size:12px">Last sync: <b>${fmtTime(mb.lastRun)}</b></p>`
        }
      `
      }
    </div>
  `;
}

function renderSyncTab() {
  const sy = state.sync || {};
  const folders = sy.folders || [];
  return `<div class="stack">
    ${renderPhotosBackupCard()}
    <div class="card">
      <h2>Sync with Desktop & Telegram</h2>
      <p>Last sync: <b>${fmtTime(sy.lastSync)}</b><br/>Last remote check: <b>${fmtTime(sy.lastCheck)}</b></p>
      ${sy.running && sy.progress ? `<div class="notice info">${esc(sy.progress.chat)} (${sy.progress.added || 0} new)</div>` : ''}
      <div class="row wrap">
        <button class="btn primary grow" id="btnSyncNow" ${sy.running ? 'disabled' : ''}>${icons.sync} ${sy.running ? 'Syncing...' : 'Sync Now'}</button>
        <button class="btn secondary" id="btnCheckRemote" ${sy.running ? 'disabled' : ''}>Check Changes</button>
      </div>
    </div>

    <div class="card">
      <h2>Folder Channels (${folders.length})</h2>
      <p>Top-level folders are linked to private Telegram channels so files stay synced both ways.</p>
      ${
        folders.length
          ? folders
              .map(
                (f) => `
              <div class="check-row">
                <div class="check-meta">
                  <b>${esc(f.path)} ${f.off ? '<span class="amber">(hidden)</span>' : ''}</b>
                  <small>Channel: ${esc(f.title)} · ${f.arquivos} file(s)</small>
                </div>
                ${
                  f.off
                    ? `<button class="btn small secondary" data-reactivate="${esc(f.chave)}">Restore</button>`
                    : `<button class="btn small danger" data-forget="${esc(f.chave)}">Unlink</button>`
                }
              </div>`
              )
              .join('')
          : '<p class="muted">No folder channels linked yet.</p>'
      }
    </div>
  </div>`;
}

function renderUpdateBanner() {
  const up = state.updater || {};
  let html = '';

  if (up.showBanner && up.available) {
    const av = up.available;
    const pct = up.progress?.pct || 0;
    const relTime = av.publishedAt ? ` · Released ${fmtTime(Date.parse(av.publishedAt))}` : '';
    html += `
      <div class="update-banner">
        <div class="row">
          <div class="grow">
            <b>Update available: ${esc(av.tag)}</b>
            <small>${up.downloading ? `Downloading update... ${pct}%` : `Current: v${esc(up.currentVersion)}${esc(relTime)} · Tap to install in-app`}</small>
          </div>
          ${up.downloading ? '' : `<button class="icon-btn" id="btnDismissUpdate" aria-label="Later">${icons.x}</button>`}
        </div>
        ${up.downloading ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}
        ${up.lastError ? `<small class="red">${esc(up.lastError)}</small>` : ''}
        ${
          up.needPermission
            ? `<div class="row">
                 <button class="btn small secondary grow" id="btnUpdatePerm">Allow Installs</button>
                 <button class="btn small primary grow" id="btnUpdateCached">Install Update</button>
               </div>`
            : !up.downloading
              ? `<button class="btn small primary full" id="btnUpdateNow">${icons.download} Update Now${av.size > 0 ? ` (${fmtBytes(av.size)})` : ''}</button>`
              : ''
        }
      </div>
    `;
  }

  if (up.showUpdatedNotice && up.justUpdatedVersion) {
    const fromTxt = up.previousVersion ? `from v${esc(up.previousVersion)} · ` : '';
    const whenTxt = up.lastUpdatedAt ? `Updated ${fmtTime(up.lastUpdatedAt)}` : 'Just updated';
    html += `
      <div class="update-banner is-updated">
        <div class="row">
          <div class="grow">
            <b>App updated to v${esc(up.justUpdatedVersion)}</b>
            <small>${fromTxt}${esc(whenTxt)}</small>
          </div>
          <button class="btn small secondary" id="btnDismissUpdated">Got it</button>
        </div>
      </div>
    `;
  }

  return html;
}

function renderSettingsTab() {
  const u = state.user || {};
  const cr = state.crypto || {};
  const up = state.updater || {};
  const isIosWeb = !up.supported && /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.matchMedia('(display-mode: standalone)').matches && !window.navigator.standalone;
  return `<div class="stack">
    ${
      isIosWeb
        ? `<div class="card">
             <h2>Install on iPhone</h2>
             <p>Tap Safari's <b>Share</b> icon → <b>Add to Home Screen</b> to use <b>MeghSilo</b> fullscreen just like a native iOS app (no App Store needed!).</p>
           </div>`
        : up.supported
          ? `<div class="card">
      <div class="row">
        <h2 class="grow">App Updates</h2>
        <small class="muted">v${esc(up.currentVersion || '0.8.3')}</small>
      </div>
      <p>
        ${
          up.available
            ? `<span class="green"><b>New version ready: ${esc(up.available.tag)}</b></span>`
            : `You're on the latest version. Last checked: ${fmtTime(up.lastCheck)}`
        }
        ${up.lastUpdatedAt ? `<br/>Last updated: <b>${fmtTime(up.lastUpdatedAt)}</b>` : ''}
      </p>
      ${up.downloading ? `<div class="bar"><i style="width:${up.progress?.pct || 0}%"></i></div>` : ''}
      ${up.lastError ? `<p class="red" style="font-size:12px">${esc(up.lastError)}</p>` : ''}
      <div class="row wrap">
        ${
          up.needPermission
            ? `<button class="btn secondary grow" id="btnUpdatePerm">Allow Installs</button>
               <button class="btn primary grow" id="btnUpdateCached">Install Update</button>`
            : up.available
              ? `<button class="btn primary grow" id="btnUpdateNow" ${up.downloading ? 'disabled' : ''}>${icons.download} ${up.downloading ? `Downloading ${up.progress?.pct || 0}%...` : `Update to ${esc(up.available.tag)}`}</button>`
              : `<button class="btn secondary grow" id="btnCheckUpdate" ${up.checking ? 'disabled' : ''}>${icons.sync} ${up.checking ? 'Checking...' : 'Check for Updates'}</button>`
        }
      </div>
    </div>`
          : ''
    }

    <div class="card">
      <div class="row">
        <h2 class="grow">Background Sync</h2>
        ${state.mediaBackup?.backgroundSync ? `<small class="amber" style="font-weight:600">On</small>` : ''}
      </div>
      <p>Keep uploading large photo/video batches (400–500+ files) even after minimizing or leaving MeghSilo.</p>
      ${
        state.mediaBackup?.available
          ? `<label class="switch-row">
               <div><b>Run sync in background</b><small>Uses extra battery & data while syncing</small></div>
               <input type="checkbox" id="chkBgSyncSettings" ${state.mediaBackup?.backgroundSync ? 'checked' : ''} />
             </label>`
          : `<div class="notice info">Background sync runs on the Android app.</div>`
      }
    </div>

    <div class="card">
      <h2>Appearance</h2>
      <div class="theme-tabs">
        <button class="theme-tab ${themeMode === 'midnight' ? 'active' : ''}" data-theme-opt="midnight">Midnight</button>
        <button class="theme-tab ${themeMode === 'oled' ? 'active' : ''}" data-theme-opt="oled">OLED Black</button>
        <button class="theme-tab ${themeMode === 'light' ? 'active' : ''}" data-theme-opt="light">Light</button>
      </div>
    </div>

    <div class="card">
      <div class="row">
        <h2 class="grow">App Lock & Hidden Folders</h2>
        ${state.security?.appLockEnabled ? `<small class="green" style="font-weight:600">PIN On</small>` : ''}
      </div>
      <p>Protect MeghSilo with a 4-digit PIN and hide private folders from the file browser and search.</p>
      <div class="row wrap">
        ${
          state.security?.appLockEnabled
            ? `<button class="btn secondary grow" id="btnLockNow">${icons.lock} Lock Now</button>
               <button class="btn secondary" id="btnChangePin">Change PIN</button>
               <button class="btn danger" id="btnDisablePin">Turn Off</button>`
            : `<button class="btn primary full" id="btnEnablePin">${icons.shield} Set 4-Digit App Lock PIN</button>`
        }
      </div>
      <hr style="border:0;border-top:1px solid var(--border);margin:2px 0" />
      <div class="row">
        <div class="grow">
          <b style="font-size:13.5px">Hidden Folders (${(state.security?.hiddenFolders || []).length})</b>
          <div class="muted" style="font-size:12px">${state.security?.hiddenUnlocked ? 'Currently visible in Files tab.' : 'Long/tap ⋮ on any folder to hide it.'}</div>
        </div>
        ${
          (state.security?.hiddenFolders || []).length
            ? `<button class="btn small ${state.security?.hiddenUnlocked ? 'secondary' : 'primary'}" id="btnToggleHidden">${state.security?.hiddenUnlocked ? 'Hide Again' : 'Show Hidden'}</button>`
            : ''
        }
      </div>
    </div>

    <div class="card">
      <div class="row">
        <h2 class="grow">License & Device</h2>
        <small class="${state.license?.active ? 'green' : 'red'}" style="font-weight:600">${state.license?.active ? 'Active' : 'Inactive'}</small>
      </div>
      <p>
        Code: <b style="font-family:ui-monospace,Consolas,monospace">${esc(state.license?.maskedCode || '-')}</b><br/>
        Plan: <b>${esc(state.license?.plan || '1-Year License')}</b>
        ${state.license?.expiresAt ? `<br/>Valid until: <b>${esc(state.license.expiresAt)}</b>${state.license.daysLeft !== null ? ` (${state.license.daysLeft} day${state.license.daysLeft === 1 ? '' : 's'} left)` : ''}` : ''}
        <br/>Device ID: <code style="font-size:11.5px">${esc(state.license?.deviceId || '-')}</code>
      </p>
      <div class="row wrap">
        <button class="btn secondary grow" id="btnVerifyLic" ${state.license?.checking ? 'disabled' : ''}>${icons.sync} ${state.license?.checking ? 'Checking...' : 'Verify Status'}</button>
        <button class="btn secondary grow" id="btnCopyMyDev" data-copy-val="${esc(state.license?.deviceId || '')}">${icons.link} Copy Device ID</button>
      </div>
    </div>

    <div class="card">
      <h2>Account</h2>
      <p><b>Connected Account</b>${u.username ? ` (@${esc(u.username)})` : ''}<br/>Phone: ${esc(u.phone || '-')}<br/>Storage Channel: <b>${esc(displayChannelTitle(state.channel?.title))}</b></p>
      <div class="row wrap">
        <button class="btn secondary grow" id="btnOpenKey">${state.apiSource === 'builtin' ? 'Custom API Key' : `API Key (${esc(state.apiId || '')})`}</button>
        <button class="btn danger" id="btnLogout">${icons.logout} Sign Out</button>
      </div>
    </div>

    <div class="card">
      <h2>Encryption Vault (AES-256)</h2>
      <p>
        ${
          cr.enabled
            ? `<span class="green"><b>Enabled & Unlocked</b></span> — new uploads are encrypted before leaving this phone.`
            : cr.needsPassword
              ? `<span class="amber"><b>Locked</b></span> — enter your password to open encrypted files from desktop.`
              : cr.unlocked
                ? `Unlocked (off for new uploads). Existing encrypted files still open.`
                : `Off by default. Encrypts files with AES-256-CTR before uploading to Telegram.`
        }
      </p>
      <div class="row wrap">
        ${
          cr.needsPassword
            ? `<button class="btn primary grow" id="btnEncUnlock">${icons.unlock} Unlock Vault</button>`
            : cr.enabled
              ? `<button class="btn secondary grow" id="btnEncDisable">Turn Off</button>
                 <button class="btn secondary" id="btnEncChange">Change Password</button>`
              : `<button class="btn primary grow" id="btnEncEnable">${icons.lock} Enable Encryption</button>
                 ${cr.exists ? `<button class="btn secondary" id="btnEncChange">Change Password</button>` : ''}`
        }
      </div>
    </div>

    <div class="card">
      <div class="row">
        <h2 class="grow">Cloud & Device Storage</h2>
        <small class="green" style="font-weight:600">1 PB Cloud</small>
      </div>
      <div class="storage-hero">
        <b>${fmtBytes(state.stats?.bytes || 0)} <small class="muted" style="font-size:13px;font-weight:500">/ 1 PB</small></b>
        <span>${fmtBytes(Math.max(0, STORAGE_QUOTA_BYTES - (state.stats?.bytes || 0)))} free</span>
      </div>
      <div class="bar"><i style="width:${Math.min(100, (state.stats?.bytes || 0) > 0 ? Math.max(0.5, ((state.stats?.bytes || 0) / STORAGE_QUOTA_BYTES) * 100) : 0).toFixed(4)}%"></i></div>
      <small class="muted" style="font-size:11.5px">${(((state.stats?.bytes || 0) / STORAGE_QUOTA_BYTES) * 100).toFixed(4)}% used · ${state.stats?.files || 0} files · ${state.stats?.dirs || 0} folders</small>
      <div class="storage-cats">
        ${Object.entries(state.stats?.categories || {})
          .filter(([, v]) => v.bytes > 0 || v.count > 0)
          .sort((a, b) => b[1].bytes - a[1].bytes)
          .map(([cat, v]) => {
            const total = Math.max(1, state.stats?.bytes || 1);
            const pct = Math.max(2, Math.round((v.bytes / total) * 100));
            return `
              <div class="scat-row">
                <span class="scat-name">${cat}</span>
                <div class="scat-bar"><i class="scat-${cat}" style="width:${pct}%"></i></div>
                <span class="scat-val">${fmtBytes(v.bytes)} (${v.count})</span>
              </div>
            `;
          })
          .join('') || '<small class="muted">No files uploaded yet.</small>'}
      </div>
      <hr style="border:0;border-top:1px solid var(--border);margin:4px 0" />
      <div class="row">
        <span class="muted" style="font-size:12.5px;flex:1">Local preview cache (${state.cache?.count || 0} items)</span>
        <small class="muted">${fmtBytes(state.cache?.bytes || 0)} / 300 MB</small>
      </div>
      <div class="bar"><i style="width:${Math.min(100, Math.round(((state.cache?.bytes || 0) / (300 * 1024 * 1024)) * 100))}%"></i></div>
      <button class="btn secondary full" id="btnClearCache">Clear Preview Cache</button>
    </div>

    ${
      state.license?.isAdmin
        ? `<div class="card">
             <div class="row">
               <h2 class="grow">Admin Panel</h2>
               <small class="green" style="font-weight:600">Private</small>
             </div>
             <p>Manage users, approve bKash/Nagad orders, ON/OFF codes, reset passwords &amp; open Google Sheet directly from your phone.</p>
             <div class="row">
               <button class="btn primary grow" id="btnOpenAdminPanel" type="button">${icons.shield} Open Admin Panel</button>
               <button class="btn secondary" id="btnOpenAdminExt" type="button">Browser ↗</button>
             </div>
           </div>`
        : ''
    }

    <div class="card">
      <h2>About MeghSilo</h2>
      <p>Version 0.8.3${up.lastUpdatedAt ? ` · Updated ${fmtTime(up.lastUpdatedAt)}` : ''}<br/>Personal cloud drive powered by Telegram. Not affiliated with Telegram.</p>
    </div>
  </div>`;
}

function renderModal() {
  if (!modal) return '';

  if (modal.kind === 'fab') {
    return `
      <div class="overlay" id="modalOverlay">
        <div class="sheet">
          <div class="sheet-title">Add to ${esc(currentPath)}</div>
          <button class="sheet-action" id="actUploadFiles">${icons.upload} Upload File(s)</button>
          <button class="sheet-action" id="actUploadMedia">${icons.image} Upload Photo / Video</button>
          <button class="sheet-action" id="actNewFolder">${icons.newFolder} New Folder</button>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'node') {
    const n = modal.node;
    const name = baseOf(n.path);
    const isFile = n.type === 'file';
    return `
      <div class="overlay" id="modalOverlay">
        <div class="sheet">
          <div class="sheet-title">${esc(name)}</div>
          <div class="sheet-sub">${esc(n.path)}${isFile ? ` · ${fmtBytes(n.size)}` : ' · Folder'}</div>
          ${isFile ? `<button class="sheet-action" id="actPreview">${icons.eye} Preview</button>` : ''}
          ${isFile ? `<button class="sheet-action" id="actDetails">${icons.info} Details</button>` : ''}
          ${isFile ? `<button class="sheet-action" id="actDownload">${icons.download} Save to Device</button>` : ''}
          ${isFile ? `<button class="sheet-action" id="actShare">${icons.share} Share</button>` : ''}
          <button class="sheet-action" id="actRename">${icons.edit} Rename</button>
          <button class="sheet-action" id="actMove">${icons.move} Move to Folder</button>
          ${!isFile ? `<button class="sheet-action" id="actToggleHide">${engine.isHidden(n.path) ? `${icons.eye} Unhide Folder` : `${icons.eyeOff} Hide Folder`}</button>` : ''}
          <button class="sheet-action danger" id="actDelete">${icons.trash} Delete</button>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'details') {
    const n = modal.node;
    const name = baseOf(n.path);
    const mime = guessMime(n.path);
    const size = Number(n.size) || 0;
    const isEnc = (n.parts || []).some((pt) => pt && pt.cx);
    const partsCount = (n.parts || []).length;
    const firstPart = n.parts?.[0];
    const storageLoc = firstPart?.chat ? `Folder Channel (${firstPart.chat.id})` : 'Main Channel';
    const dt = n.mtime ? new Date(n.mtime).toLocaleString() : 'Unknown';
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="row">
            <div class="sheet-title grow" style="margin:0">File Details</div>
            <button class="icon-btn" id="btnModalCancel">${icons.x}</button>
          </div>
          <div class="detail-list">
            <div class="detail-row"><span>Name</span><b>${esc(name)}</b></div>
            <div class="detail-row"><span>Path</span><b>${esc(n.path)}</b></div>
            <div class="detail-row"><span>Quality</span><b class="orig">Original (Lossless)</b></div>
            <div class="detail-row"><span>Size</span><b>${fmtBytes(size)} (${size.toLocaleString()} B)</b></div>
            <div class="detail-row"><span>Type</span><b>${esc(mime)}</b></div>
            <div class="detail-row"><span>Modified</span><b>${esc(dt)}</b></div>
            <div class="detail-row"><span>Stored in</span><b>${esc(storageLoc)}</b></div>
            <div class="detail-row"><span>Telegram Msg</span><b>#${firstPart?.msgId ?? '-'}${partsCount > 1 ? ` (${partsCount} parts)` : ''}</b></div>
            <div class="detail-row"><span>Encryption</span><b>${isEnc ? 'AES-256-CTR' : 'Off'}</b></div>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'prompt') {
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="sheet-title">${esc(modal.title)}</div>
          ${modal.subtitle ? `<div class="sheet-sub">${esc(modal.subtitle)}</div>` : ''}
          <input id="inpPrompt" type="${modal.password ? 'password' : 'text'}" value="${esc(modal.value || '')}" placeholder="${esc(modal.placeholder || '')}" />
          ${modal.secondPlaceholder ? `<input id="inpPrompt2" type="password" placeholder="${esc(modal.secondPlaceholder)}" />` : ''}
          <div class="row" style="margin-top:6px">
            <button class="btn secondary grow" id="btnModalCancel">Cancel</button>
            <button class="btn primary grow" id="btnModalOk">${esc(modal.okLabel || 'OK')}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'move') {
    const folders = engine.index.allFolders().filter((f) => f !== modal.node.path && !f.startsWith(modal.node.path + '/'));
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="sheet-title">Move "${esc(baseOf(modal.node.path))}"</div>
          <label class="field">
            Destination folder
            <select id="selMoveDest">
              ${folders.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('')}
            </select>
          </label>
          <div class="row" style="margin-top:6px">
            <button class="btn secondary grow" id="btnModalCancel">Cancel</button>
            <button class="btn primary grow" id="btnModalMoveOk">Move Here</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'preview') {
    let body = `<div class="muted">Downloading from Telegram...</div>`;
    if (modal.error) body = `<div class="red">${esc(modal.error)}</div>`;
    else if (modal.text !== undefined) body = `<pre class="preview-text">${esc(modal.text)}</pre>`;
    else if (modal.previewUrl && modal.mime.startsWith('image/')) body = `<img src="${modal.previewUrl}" alt="${esc(modal.name)}" />`;
    else if (modal.previewUrl && modal.mime.startsWith('video/')) body = `<video src="${modal.previewUrl}" controls playsinline></video>`;
    else if (modal.previewUrl && modal.mime.startsWith('audio/')) body = `<audio src="${modal.previewUrl}" controls></audio>`;
    else if (modal.blob) body = `<p class="muted">Inline preview isn't available for this file type.</p>`;
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="row">
            <div class="sheet-title grow" style="margin:0">${esc(modal.name)}</div>
            <button class="icon-btn" id="btnModalCancel">${icons.x}</button>
          </div>
          <div class="preview-body">${body}</div>
          ${
            modal.blob
              ? `<div class="row">
                   <button class="btn secondary grow" id="btnPreviewShare">${icons.share} Share</button>
                   <button class="btn primary grow" id="btnPreviewSave">${icons.download} Save</button>
                 </div>`
              : ''
          }
        </div>
      </div>
    `;
  }

  if (modal.kind === 'mem-menu') {
    const g = modal.group;
    return `
      <div class="overlay" id="modalOverlay">
        <div class="sheet">
          <div class="sheet-title">${esc(g.title)}</div>
          <div class="sheet-sub">Private Memory Group Album</div>
          <button class="sheet-action" id="actMemShareLink">${icons.share} Share Invite Link</button>
          <button class="sheet-action" id="actMemCopyLink">${icons.link} Copy Invite Link</button>
          <button class="sheet-action danger" id="actMemRemove">${icons.trash} Remove from Memories</button>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'mem-invite') {
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="row">
            <div class="sheet-title grow" style="margin:0">Invite Friends</div>
            <button class="icon-btn" id="btnModalCancel">${icons.x}</button>
          </div>
          <div class="sheet-sub">Share this private link for <b>${esc(modal.title || 'Memory Album')}</b>. Anyone who joins can upload & download original photos and videos.</div>
          <input id="inpInviteLink" type="text" readonly value="${esc(modal.link || '')}" style="font-size:13px" />
          <div class="row" style="margin-top:6px">
            <button class="btn secondary grow" id="btnCopyInviteLink">${icons.link} Copy Link</button>
            <button class="btn primary grow" id="btnShareInviteLink">${icons.share} Share</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'albums') {
    const albums = modal.albums || [];
    const draft = modal.draftIds || new Set();
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="row">
            <div class="sheet-title grow" style="margin:0">Select Folders to Sync</div>
            <button class="icon-btn" id="btnModalCancel">${icons.x}</button>
          </div>
          <div class="row" style="justify-content:space-between;margin-bottom:4px">
            <small class="muted" id="albumDraftCount">${draft.size} folder(s) selected</small>
            <div class="row" style="gap:6px">
              <button class="btn small secondary" id="btnAlbumsSelectAll" type="button">Select All</button>
              <button class="btn small secondary" id="btnAlbumsClearAll" type="button">Clear All</button>
            </div>
          </div>
          <div class="album-modal-list">
            ${
              albums.length
                ? albums
                    .map(
                      (a) => `
                    <label class="check-row">
                      <input type="checkbox" data-draft-album="${esc(a.id)}" ${draft.has(a.id) ? 'checked' : ''} />
                      <div class="check-meta">
                        <b>${esc(a.name)}</b>
                        <small>${a.count} item(s)</small>
                      </div>
                    </label>`
                    )
                    .join('')
                : '<p class="muted" style="padding:14px 4px;text-align:center">No photo folders found on this device.</p>'
            }
          </div>
          <small class="muted">Only checked folders will sync. Changes apply when you tap <b>OK</b>.</small>
          <div class="row" style="margin-top:6px">
            <button class="btn secondary grow" id="btnAlbumsCancel" type="button">Cancel</button>
            <button class="btn primary grow" id="btnAlbumsSaveOk" type="button">${icons.check} OK — Save</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'bg-confirm') {
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="sheet-title">Enable Background Sync?</div>
          <div class="sheet-sub" style="line-height:1.5">
            When turned on, MeghSilo will keep uploading your checked folders even if you minimize or leave the app — great for <b>400–500+ photos</b>.<br/><br/>
            <span class="amber"><b>Battery Notice:</b> Keeping sync active in the background may use extra battery and data while uploads are running.</span> An ongoing notification will show progress and stops automatically when done.
          </div>
          <div class="row" style="margin-top:8px">
            <button class="btn secondary grow" id="btnModalCancel" type="button">Cancel</button>
            <button class="btn primary grow" id="btnConfirmBgOn" type="button">Turn On</button>
          </div>
        </div>
      </div>
    `;
  }

  if (modal.kind === 'admin-panel') {
    const adminUrl = `${(state.license?.serverUrl || 'https://meghsilo-license.onrender.com').replace(/\/+$/, '')}/admin`;
    return `
      <div style="position:fixed;inset:0;z-index:200;display:flex;flex-direction:column;background:var(--bg)">
        <div style="display:flex;align-items:center;gap:8px;padding:calc(8px + env(safe-area-inset-top)) 10px 8px;background:var(--panel);border-bottom:1px solid var(--border)">
          <button class="icon-btn" id="btnModalCancel" aria-label="Back">${icons.back}</button>
          <b class="grow" style="font-size:15px">Admin Panel</b>
          <button class="btn small secondary" id="btnReloadAdminFrame" type="button">${icons.sync}</button>
          <a class="btn small secondary" href="${esc(adminUrl)}" target="_blank" rel="noopener" style="text-decoration:none">Browser ↗</a>
        </div>
        <iframe id="adminPanelFrame" src="${esc(adminUrl)}" style="flex:1;width:100%;border:0;background:#0e1621" allow="clipboard-read; clipboard-write"></iframe>
      </div>
    `;
  }

  if (modal.kind === 'mem-pick') {
    const cands = modal.candidates || [];
    return `
      <div class="overlay center" id="modalOverlay">
        <div class="sheet">
          <div class="row">
            <div class="sheet-title grow" style="margin:0">Add Existing Group</div>
            <button class="icon-btn" id="btnModalCancel">${icons.x}</button>
          </div>
          <div class="sheet-sub">Pick a private Telegram group or channel to view as a Memory album.</div>
          <div style="max-height:55vh;overflow-y:auto">
            ${
              cands.length
                ? cands
                    .map(
                      (c, i) => `
                    <button class="sheet-action" data-pick-mem-cand="${i}" style="margin-bottom:6px">
                      ${icons.users}
                      <span class="grow" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.title)}</span>
                      <small class="muted">${c.kind}${c.memberCount ? ` · ${c.memberCount}` : ''}</small>
                    </button>`
                    )
                    .join('')
                : '<p class="muted">No groups found on your Telegram account yet.</p>'
            }
          </div>
        </div>
      </div>
    `;
  }

  return '';
}

function getTabHtml() {
  if (activeTab === 'files') return renderFilesTab();
  if (activeTab === 'memories') return renderMemoriesTab();
  if (activeTab === 'transfers') return renderTransfersTab();
  if (activeTab === 'sync') return renderSyncTab();
  return renderSettingsTab();
}

function getHeaderInfo() {
  const activeMem = activeTab === 'memories' ? state.memories?.activeGroup : null;
  const title = activeMem
    ? activeMem.title
    : activeTab === 'files'
      ? 'MeghSilo'
      : activeTab === 'memories'
        ? 'Memories'
        : activeTab === 'transfers'
          ? 'Transfers'
          : activeTab === 'sync'
            ? 'Sync'
            : 'Settings';
  const ver = state.updater?.currentVersion ? ` · v${state.updater.currentVersion}` : '';
  const subtitle = activeMem
    ? `${state.memories?.memberCount ? `${state.memories.memberCount} members · ` : ''}Private Memory Album`
    : state.connecting
      ? (state.offline ? `Offline · cached files${ver}` : `Connecting...${ver}`)
      : `${displayChannelTitle(state.channel?.title)}${ver}`;
  const showBack = (activeTab === 'files' && currentPath !== '/' && !searchQuery) || !!activeMem;
  return { title, subtitle, showBack };
}

function ensureMainShell() {
  let shell = document.getElementById('mainShell');
  if (shell) return shell;

  lastContentSig = '';
  lastModalRef = null;
  lastModalKind = '';

  root.innerHTML = `
    <div class="shell" id="mainShell">
      <div class="topbar">
        <span id="topbarLeading" style="display:contents"></span>
        <div class="brand">
          <div class="brand-text">
            <b id="topbarTitle">MeghSilo</b>
            <small id="topbarSub"></small>
          </div>
        </div>
        <button class="icon-btn" id="btnTopSync" aria-label="Sync">${icons.sync}</button>
      </div>

      <div class="content with-nav" id="contentArea"></div>

      <button class="fab" id="btnFab" aria-label="Add">${icons.plus}</button>

      <nav class="bottom-nav" id="bottomNav">
        <button class="nav-btn" data-tab="files">${icons.folder}<span>Files</span></button>
        <button class="nav-btn" data-tab="memories">${icons.users}<span>Memories</span></button>
        <button class="nav-btn" data-tab="transfers">${icons.transfer}<span>Transfers</span></button>
        <button class="nav-btn" data-tab="sync">${icons.sync}<span>Sync</span></button>
        <button class="nav-btn" data-tab="settings" style="position:relative">${icons.settings}<span id="settingsUpdateDot" class="hidden" style="position:absolute;top:6px;right:calc(50% - 14px);width:8px;height:8px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 2px var(--panel)"></span><span>Settings</span></button>
      </nav>
    </div>
    <input type="file" id="hiddenFileInput" class="hidden" multiple />
    <input type="file" id="hiddenMediaInput" class="hidden" multiple accept="image/*,video/*" />
    <input type="file" id="hiddenMemoryInput" class="hidden" multiple accept="image/*,video/*" />
    <div id="modalHost"></div>
  `;

  shell = document.getElementById('mainShell');
  const contentEl = document.getElementById('contentArea');

  // One-time delegated shell listeners (zero re-binding when opening folders!)
  document.getElementById('topbarLeading')?.addEventListener('click', (e) => {
    if (!e.target.closest('#btnGoUp')) return;
    if (activeTab === 'memories' && state.memories?.activeGroup) {
      engine.memories.closeGroup();
      lastScrollTop = 0;
      return;
    }
    const i = currentPath.lastIndexOf('/');
    currentPath = i <= 0 ? '/' : currentPath.slice(0, i);
    lastScrollTop = 0;
    render();
  });
  document.getElementById('btnTopSync')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnTopSync');
    if (btn) btn.classList.add('spinning');
    toast('Refreshing app...');
    try {
      engine.clearThumbQueue();
      const tasks = [
        engine.license.verify({ force: true }).catch(() => {}),
        engine.updater.check({ force: true }).catch(() => {}),
      ];
      if (state.status === 'connected' && engine.tg) {
        tasks.push(engine.syncAll().catch(() => {}));
        if (activeTab === 'memories') {
          if (state.memories?.activeGroup) tasks.push(engine.memories.refreshItems().catch(() => {}));
          else tasks.push(engine.memories.refreshGroups().catch(() => {}));
        }
      }
      await Promise.all(tasks);
      engine.license.startStream();
      render(true);
      toast('App refreshed!');
    } catch (e) {
      toast(e.message || 'Refresh failed.', true);
    } finally {
      if (btn) btn.classList.remove('spinning');
    }
  });
  document.getElementById('btnFab')?.addEventListener('click', () => {
    modal = { kind: 'fab' };
    render();
  });
  document.getElementById('bottomNav')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    const nextTab = btn.dataset.tab;
    if (nextTab === activeTab) return;
    activeTab = nextTab;
    lastScrollTop = 0;
    render();
  });
  document.getElementById('hiddenFileInput')?.addEventListener('change', (e) => handlePickedFiles(e.target.files));
  document.getElementById('hiddenMediaInput')?.addEventListener('change', (e) => handlePickedFiles(e.target.files));
  document.getElementById('hiddenMemoryInput')?.addEventListener('change', async (e) => {
    const files = e.target.files;
    const g = state.memories?.activeGroup;
    if (!files?.length || !g) return;
    toast(`Uploading ${files.length} item(s) to ${g.title}...`);
    const n = await engine.memories.uploadFiles(g.id, files);
    e.target.value = '';
    if (n > 0) toast(`Shared ${n} item(s) with ${g.title}!`);
  });

  // Single delegated handler for all folder/file/breadcrumb/menu/memory taps inside #contentArea
  contentEl?.addEventListener('click', (e) => {
    const memInvite = e.target.closest('[data-mem-invite]');
    if (memInvite) {
      e.stopPropagation();
      shareMemoryInvite(memInvite.dataset.memInvite);
      return;
    }
    const memMenu = e.target.closest('[data-mem-menu]');
    if (memMenu) {
      e.stopPropagation();
      const g = (state.memories?.groups || []).find((x) => String(x.id) === String(memMenu.dataset.memMenu));
      if (g) {
        modal = { kind: 'mem-menu', group: g };
        render();
      }
      return;
    }
    const openMem = e.target.closest('[data-open-mem]');
    if (openMem) {
      engine.memories.openGroup(openMem.dataset.openMem);
      return;
    }
    const openMemIdx = e.target.closest('[data-open-mem-idx]');
    if (openMemIdx) {
      const items = state.memories?.items || [];
      const idx = parseInt(openMemIdx.dataset.openMemIdx, 10) || 0;
      if (items.length) lightbox.open(items, idx);
      return;
    }
    const menuBtn = e.target.closest('[data-node-menu]');
    if (menuBtn) {
      e.stopPropagation();
      const n = engine.index.get(menuBtn.dataset.nodeMenu);
      if (n) {
        modal = { kind: 'node', node: n };
        render();
      }
      return;
    }
    const navBtn = e.target.closest('[data-nav]');
    if (navBtn) {
      const nextPath = navBtn.dataset.nav;
      if (nextPath !== currentPath) {
        currentPath = nextPath;
        lastScrollTop = 0;
        render();
      }
      return;
    }
    const dirEl = e.target.closest('[data-open-dir]');
    if (dirEl) {
      currentPath = dirEl.dataset.openDir;
      searchQuery = '';
      lastScrollTop = 0;
      render();
      return;
    }
    const fileEl = e.target.closest('[data-open-file]');
    if (fileEl) {
      const n = engine.index.get(fileEl.dataset.openFile);
      if (n) openPreview(n);
    }
  });

  contentEl?.addEventListener('scroll', () => {
    lastScrollTop = contentEl.scrollTop;
    if (!isScrolling) {
      isScrolling = true;
      engine.setScrolling(true);
    }
    clearTimeout(scrollEndTimer);
    scrollEndTimer = setTimeout(() => {
      isScrolling = false;
      engine.setScrolling(false);
      if (pendingRender) {
        pendingRender = false;
        render();
      }
    }, 140);
  }, { passive: true });

  return shell;
}

function updateShellChrome() {
  const { title, subtitle, showBack } = getHeaderInfo();
  const titleEl = document.getElementById('topbarTitle');
  if (titleEl && titleEl.textContent !== title) titleEl.textContent = title;
  const subEl = document.getElementById('topbarSub');
  if (subEl && subEl.textContent !== subtitle) subEl.textContent = subtitle;
  const lead = document.getElementById('topbarLeading');
  if (lead) {
    const mode = showBack ? 'back' : 'logo';
    if (lead.dataset.mode !== mode) {
      lead.dataset.mode = mode;
      lead.innerHTML = showBack
        ? `<button class="icon-btn" id="btnGoUp" aria-label="Back">${icons.back}</button>`
        : `<img src="./icon.png" alt="" style="width:28px;height:28px;border-radius:7px" />`;
    }
  }
  const fab = document.getElementById('btnFab');
  if (fab) fab.classList.toggle('hidden', activeTab !== 'files');
  document.querySelectorAll('#bottomNav [data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === activeTab);
  });
  const updDot = document.getElementById('settingsUpdateDot');
  if (updDot) updDot.classList.toggle('hidden', !state.updater?.available);
  updateLiveIndicators();
}

function computeContentSig() {
  const s = state;
  const base = `${s.status}|${s.connecting}|${s.offline}|${activeTab}|${busyFlag}|${s.license?.active}|${s.license?.reason}|${s.license?.checking}|${s.license?.expiresAt || ''}|${s.license?.error || ''}|${showServerBox}|${s.updater?.available?.tag || ''}|${s.updater?.showBanner}|${s.updater?.showUpdatedNotice}|${s.updater?.justUpdatedVersion || ''}|${s.updater?.lastUpdatedAt || 0}|${s.updater?.downloading}|${s.updater?.progress?.pct || 0}|${s.updater?.needPermission}|${s.updater?.lastError || ''}`;
  if (s.status !== 'connected') return base + `|${loginMode}|${!!s.qr?.dataUrl}|${s.apiSource}`;
  if (activeTab === 'files') {
    return `${base}|${currentPath}|${searchQuery}|${viewMode}|${sortMode}|${themeMode}|${s.security?.hiddenUnlocked}|${(s.security?.hiddenFolders || []).join(',')}|${s.stats?.files || 0}|${s.stats?.dirs || 0}|${s.stats?.bytes || 0}|${s.crypto?.needsPassword}|${s.user?.name || ''}|${s.channel?.title || ''}`;
  }
  if (activeTab === 'memories') {
    const m = s.memories || {};
    return `${base}|${m.activeGroup?.id || ''}|${m.loadingList}|${m.loadingItems}|${m.error || ''}|${m.memberCount || 0}|${(m.groups || []).map((g) => `${g.id}:${g.title}:${g.lastCount}:${g.memberCount}`).join(',')}|${(m.items || []).length}:${m.items?.[0]?.msgId || 0}`;
  }
  if (activeTab === 'transfers') {
    const tx = (s.transfers || []).map((t) => `${t.id}:${t.status}:${t.done}:${t.total}`).join(',');
    return `${base}|${tx}`;
  }
  if (activeTab === 'sync') {
    const mb = s.mediaBackup || {};
    return `${base}|${s.sync?.running}|${s.sync?.lastSync}|${s.sync?.lastCheck}|${s.sync?.progress?.added || 0}|${s.sync?.selectedChats}|${(s.sync?.folders || []).length}|${isEditingAlbums}|${[...draftAlbumIds].join(',')}|${mb.running}|${mb.enabled}|${mb.paused}|${mb.backgroundSync}|${mb.wifiOnly}|${mb.includeVideos}|${mb.backedUpCount}|${(mb.albumIds || []).join(',')}|${(mb.albums || []).length}|${mb.progress?.done || 0}|${mb.progress?.total || 0}|${mb.progress?.currentName || ''}|${mb.lastStatus || ''}|${cachedChats ? cachedChats.length : -1}`;
  }
  // settings
  return `${base}|${themeMode}|${s.license?.isAdmin}|${s.mediaBackup?.backgroundSync}|${s.security?.appLockEnabled}|${s.security?.hiddenUnlocked}|${(s.security?.hiddenFolders || []).length}|${s.user?.name || ''}|${s.channel?.title || ''}|${s.stats?.bytes || 0}|${s.cache?.bytes || 0}|${s.cache?.count || 0}|${s.crypto?.enabled}|${s.crypto?.unlocked}|${s.crypto?.exists}|${s.updater?.checking}|${s.updater?.lastCheck}|${s.updater?.available?.tag || ''}|${(s.log || []).length}`;
}

function computeRenderSig() {
  const s = state;
  // MUST check 'booting' before '!s.license?.active' to match render() order,
  // otherwise exiting 'booting' keeps the same 'lic|...' signature and freezes on "Starting MeghSilo..."!
  if (s.status === 'booting') return 'booting';
  // Isolate Activation Gate & Login screens from ALL unrelated background events
  // so Android/iOS soft keyboards NEVER bounce, close, or cancel paste!
  if (!s.license?.active) {
    return `lic|${s.license?.reason || ''}|${s.license?.checking}|${s.license?.error || ''}|${s.license?.serverUrl || ''}|${s.license?.deviceId || ''}|${showServerBox}`;
  }
  if (s.status !== 'connected' || modal?.kind === 'apikey') {
    return `auth|${s.status}|${s.offline}|${busyFlag}|${loginMode}|${!!s.qr?.dataUrl}|${s.apiSource}|${modal?.kind || ''}`;
  }
  return `${computeContentSig()}|${!!modal}|${modal?.kind || ''}`;
}

function updateLiveIndicators() {
  const syncBtn = document.getElementById('btnTopSync');
  if (syncBtn) syncBtn.classList.toggle('spinning', !!(state.sync?.running || state.mediaBackup?.running));
  const txNav = document.querySelector('[data-tab="transfers"]');
  if (txNav) {
    const activeTx = (state.transfers || []).some((t) => t.status === 'active');
    let dot = txNav.querySelector('.nav-dot');
    if (activeTx && !dot) {
      dot = document.createElement('span');
      dot.className = 'nav-dot';
      txNav.prepend(dot);
    } else if (!activeTx && dot) {
      dot.remove();
    }
  }
}

function render(force = false) {
  const sig = computeRenderSig();
  if (!force && sig === lastRenderSig && root.firstElementChild) {
    // Skip DOM rebuild — just update spinner & active transfer dot in-place (zero flicker!)
    updateLiveIndicators();
    return;
  }
  lastRenderSig = sig;

  if (state.status === 'booting') {
    lastContentSig = '';
    root.innerHTML = `<div class="shell"><div class="content" style="display:grid;place-items:center"><div style="text-align:center"><img src="./icon.png" width="64" height="64"/><p class="muted">Starting MeghSilo...</p></div></div></div>`;
    return;
  }
  // HARD PRE-LOGIN GATE: Activation Code is REQUIRED before Telegram login or API setup!
  // Protects against shared codes and SHAREit/ShareMe APK redistribution.
  if (!state.license?.active) {
    lastContentSig = '';
    if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
    root.innerHTML = renderActivationGate();
    bindEvents({ contentOnly: true });
    return;
  }

  if (state.status === 'no-key' || modal?.kind === 'apikey') {
    lastContentSig = '';
    if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
    root.innerHTML = renderApiSetup(modal?.kind === 'apikey');
    bindEvents();
    return;
  }
  if (state.status !== 'connected') {
    lastContentSig = '';
    if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
    root.innerHTML = renderLogin();
    bindEvents();
    return;
  }

  // Fast persistent-shell path: keep topbar, bottom nav, FAB & inputs mounted!
  ensureMainShell();
  updateShellChrome();

  const contentSig = computeContentSig();
  const contentEl = document.getElementById('contentArea');
  const modalHost = document.getElementById('modalHost');
  const navChanged = activeTab !== lastRenderedTab || currentPath !== lastRenderedPath;

  if (navChanged) {
    engine.clearThumbQueue();
    if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
    lastRenderedTab = activeTab;
    lastRenderedPath = currentPath;
  }

  if ((force || contentSig !== lastContentSig) && contentEl) {
    const activeId = document.activeElement?.id || null;
    const prevSearchFocused = activeId === 'inpSearch';
    const prevBackupDestFocused = activeId === 'inpBackupDest';
    const prevBackupDestVal = prevBackupDestFocused ? document.activeElement.value : null;
    const prevCaret = (prevSearchFocused || prevBackupDestFocused) ? document.activeElement.selectionStart : null;
    if (!navChanged) lastScrollTop = contentEl.scrollTop;

    lastContentSig = contentSig;
    contentEl.innerHTML = `${renderUpdateBanner()}${getTabHtml()}`;
    contentEl.scrollTop = navChanged ? 0 : lastScrollTop;

    bindEvents({ contentOnly: true });

    if (activeTab === 'files' || (activeTab === 'memories' && state.memories?.activeGroup)) {
      setupThumbLoader(contentEl);
    }

    if (prevSearchFocused) {
      const inp = document.getElementById('inpSearch');
      if (inp) {
        inp.focus();
        if (prevCaret !== null) inp.setSelectionRange(prevCaret, prevCaret);
      }
    } else if (prevBackupDestFocused) {
      const inp = document.getElementById('inpBackupDest');
      if (inp) {
        if (prevBackupDestVal !== null) inp.value = prevBackupDestVal;
        inp.focus();
        if (prevCaret !== null) inp.setSelectionRange(prevCaret, prevCaret);
      }
    }
  }

  const nextKind = modal?.kind || '';
  if (modalHost && (force || modal !== lastModalRef || nextKind !== lastModalKind)) {
    lastModalRef = modal;
    lastModalKind = nextKind;
    modalHost.innerHTML = renderModal();
    if (modal) bindEvents({ modalOnly: true });
  }

  // Unmistakable toast notification when a NEW update is available (no need to visit Settings!)
  if (state.updater?.available?.tag && shownAvailToastTag !== state.updater.available.tag) {
    shownAvailToastTag = state.updater.available.tag;
    toast(`New update ${state.updater.available.tag} available! Tap Update banner to install.`);
  }

  // Unmistakable toast notification once right after upgrading to a new version
  if (state.updater?.showUpdatedNotice && state.updater?.justUpdatedVersion && shownUpdateToastVer !== state.updater.justUpdatedVersion) {
    shownUpdateToastVer = state.updater.justUpdatedVersion;
    const prev = state.updater.previousVersion ? ` from v${state.updater.previousVersion}` : '';
    toast(`MeghSilo updated to v${state.updater.justUpdatedVersion}${prev}!`);
  }
}

function applyThumbToEl(el, url, isFresh = false) {
  if (!el || !url || !document.body.contains(el)) return;
  const mode = el.dataset.thumbMode;
  el.removeAttribute('data-thumb-path');
  const cls = isFresh ? ' is-fresh' : '';
  if (mode === 'grid') {
    const fallback = el.querySelector('.grid-fallback');
    if (fallback) fallback.remove();
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    img.decoding = 'async';
    if (isFresh) img.className = 'is-fresh';
    el.prepend(img);
  } else {
    el.innerHTML = `<img class="file-thumb-img${cls}" src="${url}" alt="" decoding="async" />`;
  }
}

function setupThumbLoader(scrollRoot) {
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }
  const nodes = scrollRoot.querySelectorAll('[data-thumb-path], [data-mem-idx]');
  if (!nodes.length) return;

  const loadEl = (el) => {
    let node = null;
    if (el.dataset.memIdx !== undefined) {
      node = (state.memories?.items || [])[parseInt(el.dataset.memIdx, 10)];
    } else if (el.dataset.thumbPath) {
      node = engine.index.get(el.dataset.thumbPath);
    }
    if (!node) return;
    const alreadyMem = !!engine.peekThumbUrl(node);
    engine.loadThumbUrl(node, () => document.body.contains(el)).then((url) => {
      if (url) applyThumbToEl(el, url, !alreadyMem);
    }).catch(() => {});
  };

  if (typeof IntersectionObserver === 'undefined') {
    nodes.forEach(loadEl);
    return;
  }

  thumbObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbObserver.unobserve(entry.target);
      loadEl(entry.target);
    }
  }, { root: scrollRoot || null, rootMargin: '120px 0px' });

  nodes.forEach((el) => thumbObserver.observe(el));
}

function currentFileItems() {
  const list = searchQuery.trim()
    ? sortedItems(engine.index.search(searchQuery))
    : sortedItems(engine.index.list(currentPath));
  return list.filter((n) => n.type === 'file');
}

function openPreview(node) {
  const files = currentFileItems();
  const idx = files.findIndex((f) => f.path === node.path);
  if (idx >= 0) {
    lightbox.open(files, idx);
  } else {
    lightbox.open([node], 0);
  }
}

async function downloadAndSave(node) {
  toast(`Downloading ${baseOf(node.path)}...`);
  try {
    const res = await engine.downloadFile(node);
    const saved = await saveBlobToDevice(res.blob, res.name);
    toast(`Saved: ${saved}`);
  } catch (e) {
    toast(e.message, true);
  }
}

async function downloadAndShare(node) {
  toast(`Preparing ${baseOf(node.path)}...`);
  try {
    const res = await engine.downloadFile(node);
    await shareBlob(res.blob, res.name);
  } catch (e) {
    toast(e.message, true);
  }
}

async function shareMemoryInvite(groupId, copyOnly = false) {
  try {
    const group = (state.memories?.groups || []).find((g) => String(g.id) === String(groupId));
    const link = await engine.memories.getInviteLink(groupId);
    if (!link) return toast('Could not get invite link.', true);
    if (copyOnly) {
      const copied = await copyTextSafe(link);
      if (copied) {
        toast('Invite link copied! Share it with friends.');
        return;
      }
    }
    // Always open the Invite modal with visible link + native Share + safe Copy
    modal = { kind: 'mem-invite', title: group?.title || 'Memory Album', link };
    render();
  } catch (e) {
    toast(e.message || 'Could not get invite link.', true);
  }
}

async function handlePickedFiles(files) {
  if (!files || !files.length) return;
  const arr = [...files];
  activeTab = 'transfers';
  render();
  for (const f of arr) {
    try {
      await engine.uploadFile(f, currentPath);
      toast(`Uploaded ${f.name}`);
    } catch (e) {
      if (!e.cancelled) toast(`Upload failed: ${e.message}`, true);
    }
  }
}

function bindEvents({ contentOnly = false, modalOnly = false } = {}) {
  const on = (id, ev, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(ev, fn);
  };
  const bindEnter = (id, btnId) => {
    const inp = document.getElementById(id);
    if (inp) inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); document.getElementById(btnId)?.click(); }
    });
  };

  if (!modalOnly) {
  if (!contentOnly) {
  // API key form
  on('btnCancelKey', 'click', closeModal);
  on('btnSaveKey', 'click', async () => {
    const apiId = document.getElementById('inpApiId')?.value.trim();
    const apiHash = document.getElementById('inpApiHash')?.value.trim();
    if (!apiId || !apiHash) return toast('Enter both api_id and api_hash.', true);
    busyFlag = true;
    render();
    try {
      await validateApiKey(apiId, apiHash);
      await engine.setApiKey(apiId, apiHash);
      if (modal?.kind === 'apikey') modal = null;
      toast('API key verified and saved.');
    } catch (e) {
      toast(e.message, true);
    } finally {
      busyFlag = false;
      render();
    }
  });

  // Login
  on('tabPhone', 'click', () => {
    loginMode = 'phone';
    engine.cancelQr();
    render();
  });
  on('tabQr', 'click', () => {
    loginMode = 'qr';
    render();
    engine.startQr().catch((e) => toast(e.message, true));
  });
  on('btnChangeKey', 'click', () => {
    modal = { kind: 'apikey' };
    render();
  });
  on('btnStopReconnect', 'click', () => engine.stopReconnect());
  on('btnBackPhone', 'click', () => {
    engine.status = 'disconnected';
    render();
  });
  const dialEl = document.getElementById('selDialCode');
  if (dialEl) {
    dialEl.addEventListener('change', () => { selectedDial = dialEl.value; });
  }
  const phoneEl = document.getElementById('inpPhone');
  if (phoneEl) {
    phoneEl.addEventListener('input', () => { localPhoneInput = phoneEl.value; });
  }
  on('btnSendCode', 'click', async () => {
    const raw = document.getElementById('inpPhone')?.value.trim() || localPhoneInput;
    if (!raw) return toast('Enter your phone number.', true);
    const fullPhone = combinePhone(selectedDial, raw);
    busyFlag = true;
    render();
    try {
      await engine.sendCode(fullPhone);
    } catch (e) {
      toast(e.errorMessage || e.message, true);
    } finally {
      busyFlag = false;
      render();
    }
  });
  on('btnVerifyCode', 'click', async () => {
    const code = document.getElementById('inpCode')?.value.trim();
    if (!code) return toast('Enter the login code.', true);
    busyFlag = true;
    render();
    try {
      await engine.signIn(code);
    } catch (e) {
      toast(e.errorMessage || e.message, true);
    } finally {
      busyFlag = false;
      render();
    }
  });
  on('btnVerify2fa', 'click', async () => {
    const pw = document.getElementById('inp2fa')?.value;
    if (!pw) return toast('Enter your 2FA password.', true);
    busyFlag = true;
    render();
    try {
      await engine.checkPassword(pw);
    } catch (e) {
      toast(e.errorMessage || e.message, true);
    } finally {
      busyFlag = false;
      render();
    }
  });
  }

  // Files
  const searchEl = document.getElementById('inpSearch');
  if (searchEl) {
    searchEl.addEventListener('input', () => {
      searchQuery = searchEl.value;
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => render(), 60);
    });
  }
  on('btnClearSearch', 'click', () => {
    searchQuery = '';
    lastScrollTop = 0;
    render();
  });
  bindEnter('inpPhone', 'btnSendCode');
  bindEnter('inpCode', 'btnVerifyCode');
  bindEnter('inp2fa', 'btnVerify2fa');
  bindEnter('inpApiHash', 'btnSaveKey');

  on('btnToggleView', 'click', () => {
    viewMode = viewMode === 'grid' ? 'list' : 'grid';
    try { localStorage.setItem('meghsilo_view_mode', viewMode); } catch {}
    lastScrollTop = 0;
    render(true);
  });
  on('btnCycleSort', 'click', () => {
    const order = ['newest', 'name', 'size'];
    sortMode = order[(order.indexOf(sortMode) + 1) % order.length];
    try { localStorage.setItem('meghsilo_sort_mode', sortMode); } catch {}
    lastScrollTop = 0;
    render(true);
  });
  on('btnGoUnlock', 'click', () => {
    activeTab = 'settings';
    render();
  });

  // Memories Tab Actions
  on('btnMemCreate', 'click', () => {
    modal = {
      kind: 'prompt',
      title: 'Create Memory Album',
      subtitle: 'Creates a private Telegram group where every friend you invite can upload & download original photos and videos.',
      placeholder: "e.g. Cox's Bazar Trip 2026",
      okLabel: 'Create',
      onOk: async (name) => {
        if (!name.trim()) return;
        toast('Creating private Memory album...');
        await engine.memories.createGroup(name.trim());
        toast('Memory created! Tap Invite to add friends.');
      },
    };
    render();
  });
  on('btnMemJoin', 'click', () => {
    modal = {
      kind: 'prompt',
      title: 'Join Memory Album',
      subtitle: 'Paste the private Telegram invite link (t.me/+...) from your friend.',
      placeholder: 'https://t.me/+...',
      okLabel: 'Join',
      onOk: async (link) => {
        if (!link.trim()) return;
        toast('Joining Memory group...');
        await engine.memories.joinGroup(link.trim());
        toast('Joined Memory album!');
      },
    };
    render();
  });
  on('btnMemScan', 'click', async () => {
    await engine.memories.refreshGroups();
    toast('Scanned Telegram for Memory albums.');
  });
  on('btnMemPickExisting', 'click', async () => {
    try {
      toast('Loading your Telegram groups...');
      const candidates = await engine.memories.loadCandidates();
      modal = { kind: 'mem-pick', candidates };
      render();
    } catch (e) {
      toast(e.message, true);
    }
  });
  on('btnMemUpload', 'click', () => {
    document.getElementById('hiddenMemoryInput')?.click();
  });
  on('btnMemRefresh', 'click', async () => {
    await engine.memories.refreshItems();
    toast('Memories refreshed.');
  });

  // Transfers
  on('btnClearTransfers', 'click', () => {
    engine.clearFinishedTransfers();
    toast('Transfer history cleared.');
  });
  document.querySelectorAll('[data-cancel-tx]').forEach((el) =>
    el.addEventListener('click', () => engine.cancelTransfer(el.dataset.cancelTx))
  );

  // Photos Auto-Backup (Option 2)
  on('chkBackupEnabled', 'change', async (e) => {
    const enabled = e.target.checked;
    try {
      if (enabled && !engine.mediaBackup.permissionGranted) {
        const p = await engine.mediaBackup.requestPermission();
        if (!p.granted) {
          e.target.checked = false;
          toast('Photos permission is required for Auto-Backup.', true);
          return;
        }
      }
      await engine.mediaBackup.updateSettings({ enabled });
      if (enabled && !engine.mediaBackup.settings.albumIds.length) {
        await engine.mediaBackup.loadAlbums();
      }
      if (enabled) {
        toast('Auto-backup enabled — syncing new photos...');
        engine.mediaBackup.scheduleAutoRun(800);
      } else {
        toast('Auto-backup disabled.');
      }
    } catch (err) {
      toast(err.message, true);
    }
  });
  const handleBgToggle = async (e) => {
    const wantsOn = e.target.checked;
    if (!wantsOn) {
      await engine.mediaBackup.updateSettings({ backgroundSync: false });
      toast('Background Sync turned off (battery saver).');
      return;
    }
    // Revert visually until user confirms the battery warning popup
    e.target.checked = false;
    modal = { kind: 'bg-confirm' };
    render();
  };
  on('chkBgSync', 'change', handleBgToggle);
  on('chkBgSyncSettings', 'change', handleBgToggle);
  on('chkBackupMobileData', 'change', async (e) => {
    const allowMobile = e.target.checked;
    await engine.mediaBackup.updateSettings({ wifiOnly: !allowMobile });
    toast(allowMobile ? 'Backup enabled on Mobile Data & Wi-Fi.' : 'Backup switched to Wi-Fi only.');
  });
  on('chkBackupVideos', 'change', async (e) => {
    await engine.mediaBackup.updateSettings({ includeVideos: e.target.checked });
    if (engine.mediaBackup.albums.length) {
      engine.mediaBackup.loadAlbums().catch(() => {});
    }
  });
  on('btnSaveBackupDest', 'click', async () => {
    const val = document.getElementById('inpBackupDest')?.value.trim() || '/Mobile Photos';
    await engine.mediaBackup.updateSettings({ destFolder: norm(val) });
    toast('Backup folder saved.');
  });
  on('btnLoadAlbums', 'click', async () => {
    try {
      toast('Refreshing albums...');
      await engine.mediaBackup.loadAlbums();
      if (isEditingAlbums) {
        // Keep current draft ticks on refresh
      }
      render(true);
      toast('Albums refreshed.');
    } catch (err) {
      toast(err.message, true);
    }
  });
  on('btnToggleEditAlbums', 'click', async () => {
    if (!isEditingAlbums) {
      try {
        if (!engine.mediaBackup.albums.length) {
          toast('Loading albums...');
          await engine.mediaBackup.loadAlbums();
        }
        draftAlbumIds = new Set(engine.mediaBackup.settings.albumIds || []);
        isEditingAlbums = true;
        render(true);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    // User tapped OK -> save ONLY checked folders.
    // If paused, keep paused so tapping Resume scans & uploads newly added files.
    const ids = [...draftAlbumIds];
    const names = { ...(engine.mediaBackup.settings.albumNames || {}) };
    for (const a of engine.mediaBackup.albums || []) names[a.id] = a.name;
    isEditingAlbums = false;
    await engine.mediaBackup.updateSettings({ albumIds: ids, albumNames: names });
    render(true);
    if (!ids.length) {
      toast('No folders selected — sync stopped.');
    } else if (engine.mediaBackup.settings.paused) {
      engine.mediaBackup.lastStatus = `${ids.length} folder(s) saved. Tap Resume to scan & upload new files.`;
      engine.mediaBackup.e._emit();
      toast('Folders saved. Tap Resume to sync new files.');
    } else {
      toast(`Syncing ${ids.length} selected folder(s)...`);
      engine.mediaBackup.syncNow().catch((err) => toast(err.message, true));
    }
  });
  document.querySelectorAll('[data-inline-album]').forEach((cb) =>
    cb.addEventListener('change', () => {
      if (!isEditingAlbums) return;
      if (cb.checked) draftAlbumIds.add(cb.dataset.inlineAlbum);
      else draftAlbumIds.delete(cb.dataset.inlineAlbum);
      const header = document.querySelector('#btnToggleEditAlbums')?.parentElement?.querySelector('b');
      if (header) header.textContent = `Phone Folders (${draftAlbumIds.size} selected)`;
    })
  );
  on('btnBackupPause', 'click', async () => {
    await engine.mediaBackup.pause();
    toast('Sync paused. Tap Resume to check & upload new files.');
  });
  on('btnBackupSync', 'click', () => {
    toast('Checking folders for new files...');
    engine.mediaBackup.syncNow().catch((err) => toast(err.message, true));
  });
  on('btnBackupResume', 'click', () => {
    toast('Resuming — scanning for new files...');
    engine.mediaBackup.resume().catch((err) => toast(err.message, true));
  });
  on('btnOpenAdminPanel', 'click', () => {
    modal = { kind: 'admin-panel' };
    render();
  });
  on('btnOpenAdminExt', 'click', () => {
    const url = `${(state.license?.serverUrl || 'https://meghsilo-license.onrender.com').replace(/\/+$/, '')}/admin`;
    window.open(url, '_blank', 'noopener');
  });
  on('btnClearCache', 'click', async () => {
    await engine.clearCache();
    toast('Preview cache cleared.');
  });

  // Sync
  on('btnSyncNow', 'click', async () => {
    try {
      const n = await engine.syncAll();
      toast(`Sync complete (${n} new file(s)).`);
    } catch (e) {
      toast(e.message, true);
    }
  });
  on('btnCheckRemote', 'click', async () => {
    try {
      const changed = await engine.checkRemote();
      toast(changed ? 'Updated from another device.' : 'Already up to date.');
    } catch (e) {
      toast(e.message, true);
    }
  });
  document.querySelectorAll('[data-reactivate]').forEach((el) =>
    el.addEventListener('click', () => {
      try {
        engine.reactivateFolder(el.dataset.reactivate);
        toast('Folder restored.');
      } catch (e) {
        toast(e.message, true);
      }
    })
  );
  document.querySelectorAll('[data-forget]').forEach((el) =>
    el.addEventListener('click', () => {
      engine.forgetFolder(el.dataset.forget);
      toast('Folder unlinked (channel stays on Telegram).');
    })
  );
  on('btnLoadChats', 'click', async () => {
    try {
      cachedChats = await engine.listChats();
      render();
    } catch (e) {
      toast(e.message, true);
    }
  });
  on('btnSaveChats', 'click', () => {
    if (!cachedChats) return;
    document.querySelectorAll('[data-chat-key]').forEach((cb) => {
      const c = cachedChats.find((x) => x.key === cb.dataset.chatKey);
      if (c) c.on = cb.checked;
    });
    engine.saveSyncChats(cachedChats);
    toast('Chat selection saved. Tap Sync Now to import.');
  });

  // License / Activation Gate actions
  const licCodeEl = document.getElementById('inpLicCode');
  if (licCodeEl) {
    licCodeEl.addEventListener('input', () => {
      // Do NOT rewrite licCodeEl.value during typing/pasting — breaks Android IME & paste!
      licenseCodeInput = licCodeEl.value;
    });
    licCodeEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); document.getElementById('btnActivateLic')?.click(); }
    });
  }
  on('btnPasteLicCode', 'click', async () => {
    const inp = document.getElementById('inpLicCode');
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const txt = String(await navigator.clipboard.readText() || '').trim().toUpperCase();
        if (txt) {
          licenseCodeInput = txt;
          if (inp) inp.value = txt;
          toast('Code pasted! Tap Activate App.');
          return;
        }
      }
    } catch {}
    if (inp) {
      inp.focus();
      try { inp.select(); } catch {}
    }
    toast('Tap and hold the box to paste your code.');
  });
  const licSrvEl = document.getElementById('inpLicServer');
  if (licSrvEl) {
    licSrvEl.addEventListener('input', () => {
      licenseServerInput = licSrvEl.value;
    });
  }
  on('btnToggleServerBox', 'click', () => {
    showServerBox = !showServerBox;
    render(true);
  });
  on('btnBuyLic', 'click', () => {
    const url = state.license?.buyUrl;
    if (url) window.open(url, '_blank', 'noopener');
  });
  on('btnActivateLic', 'click', async () => {
    const code = document.getElementById('inpLicCode')?.value.trim() || licenseCodeInput;
    const srvEl = document.getElementById('inpLicServer');
    const srvOverride = srvEl ? srvEl.value.trim() : undefined;
    const res = await engine.license.activate(code, srvOverride);
    if (res.ok) {
      licenseCodeInput = '';
      toast('MeghSilo activated! Welcome.');
    } else if (res.error) {
      toast(res.error, true);
    }
  });
  on('btnVerifyLic', 'click', async () => {
    const info = await engine.license.verify({ force: true });
    if (info.error) toast(info.error, true);
    else if (info.active) toast(`License active until ${info.expiresAt || 'N/A'}`);
    else toast('License is no longer active.', true);
  });
  document.querySelectorAll('[data-copy-val]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const val = btn.dataset.copyVal || '';
      if (!val) return;
      const ok = await copyTextSafe(val);
      toast(ok ? `Copied: ${val}` : `Value: ${val}`);
    })
  );

  // In-App Updater
  on('btnDismissUpdate', 'click', () => engine.updater.dismiss());
  on('btnDismissUpdated', 'click', () => engine.updater.dismissUpdatedNotice());
  on('btnUpdateNow', 'click', () => engine.updater.install());
  on('btnUpdatePerm', 'click', () => engine.updater.openPermissionAndInstall());
  on('btnUpdateCached', 'click', () => engine.updater.installCached());
  on('btnCheckUpdate', 'click', async () => {
    const found = await engine.updater.check({ force: true });
    if (found) toast(`Update ${found.tag} available!`);
    else if (engine.updater.lastError) toast(engine.updater.lastError, true);
    else toast('You are on the latest version.');
  });

  // Appearance Themes
  document.querySelectorAll('[data-theme-opt]').forEach((btn) =>
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.themeOpt);
      render(true);
    })
  );

  // App Lock & Hidden Folders
  on('btnEnablePin', 'click', () => {
    pinPad.open({
      mode: 'setup',
      title: 'Create App Lock PIN',
      subtitle: 'Enter a 4-digit PIN to protect MeghSilo',
      onComplete: async (pin) => {
        await engine.setAppLockPin(pin);
        toast('App Lock PIN enabled.');
      },
    });
  });
  on('btnLockNow', 'click', () => {
    engine.lockApp();
    showAppLockIfNeeded();
  });
  on('btnChangePin', 'click', () => {
    pinPad.open({
      mode: 'verify',
      title: 'Current PIN',
      subtitle: 'Verify your current PIN to change it',
      onVerify: (pin) => {
        if (!engine.verifyAppLockPin(pin)) return false;
        setTimeout(() => {
          pinPad.open({
            mode: 'setup',
            title: 'New PIN',
            subtitle: 'Choose a new 4-digit PIN',
            onComplete: async (newPin) => {
              await engine.setAppLockPin(newPin);
              toast('PIN updated.');
            },
          });
        }, 60);
        return true;
      },
    });
  });
  on('btnDisablePin', 'click', () => {
    pinPad.open({
      mode: 'verify',
      title: 'Disable App Lock',
      subtitle: 'Enter your PIN to turn off App Lock',
      onVerify: (pin) => {
        if (!engine.verifyAppLockPin(pin)) return false;
        engine.disableAppLock().then(() => toast('App Lock turned off.'));
        return true;
      },
    });
  });
  on('btnToggleHidden', 'click', () => {
    if (state.security?.hiddenUnlocked) {
      engine.setHiddenUnlocked(false);
      toast('Hidden folders locked again.');
      return;
    }
    if (!state.security?.appLockEnabled) {
      pinPad.open({
        mode: 'setup',
        title: 'Set PIN for Hidden Vault',
        subtitle: 'Create a 4-digit PIN to protect hidden folders',
        onComplete: async (pin) => {
          await engine.setAppLockPin(pin);
          engine.setHiddenUnlocked(true);
          activeTab = 'files';
          render(true);
          toast('Hidden folders revealed.');
        },
      });
      return;
    }
    pinPad.open({
      mode: 'verify',
      title: 'Unlock Hidden Folders',
      subtitle: 'Enter your 4-digit PIN',
      onVerify: (pin) => {
        if (!engine.verifyAppLockPin(pin)) return false;
        engine.setHiddenUnlocked(true);
        activeTab = 'files';
        render(true);
        toast('Hidden folders revealed.');
        return true;
      },
    });
  });

  // Settings
  on('btnOpenKey', 'click', () => {
    modal = { kind: 'apikey' };
    render();
  });
  on('btnLogout', 'click', async () => {
    if (!confirm('Sign out of MeghSilo? Your files remain safely in Telegram.')) return;
    await engine.logout();
    currentPath = '/';
    cachedChats = null;
    toast('Signed out.');
  });
  on('btnEncEnable', 'click', () => {
    modal = {
      kind: 'prompt',
      title: 'Enable Encryption (AES-256)',
      subtitle: state.crypto.exists ? 'Enter your existing vault password:' : 'Create a password (min 6 chars). Keep it safe — lost passwords cannot be recovered.',
      placeholder: 'Encryption password',
      password: true,
      okLabel: 'Enable',
      onOk: async (pw) => {
        await engine.enableEncryption(pw);
        toast('Encryption enabled.');
      },
    };
    render();
  });
  on('btnEncUnlock', 'click', () => {
    modal = {
      kind: 'prompt',
      title: 'Unlock Encrypted Files',
      subtitle: 'Enter your encryption vault password.',
      placeholder: 'Encryption password',
      password: true,
      okLabel: 'Unlock',
      onOk: async (pw) => {
        await engine.unlockEncryption(pw);
        toast('Vault unlocked.');
      },
    };
    render();
  });
  on('btnEncDisable', 'click', async () => {
    await engine.disableEncryption();
    toast('Encryption turned off for new uploads.');
  });
  on('btnEncChange', 'click', () => {
    modal = {
      kind: 'prompt',
      title: 'Change Encryption Password',
      placeholder: 'Current password',
      secondPlaceholder: 'New password (min 6 chars)',
      password: true,
      okLabel: 'Update',
      onOk: async (cur, next) => {
        await engine.changeEncryptionPassword(cur, next);
        toast('Password updated.');
      },
    };
    render();
  });
  } // end if (!modalOnly)

  if (modalOnly || !contentOnly) {
  // Modal Overlay & Actions
  bindEnter('inpPrompt', 'btnModalOk');
  bindEnter('inpPrompt2', 'btnModalOk');
  on('modalOverlay', 'click', (e) => {
    if (e.target.id === 'modalOverlay') closeModal();
  });
  on('btnModalCancel', 'click', closeModal);
  on('actUploadFiles', 'click', () => {
    closeModal();
    document.getElementById('hiddenFileInput')?.click();
  });
  on('actUploadMedia', 'click', () => {
    closeModal();
    document.getElementById('hiddenMediaInput')?.click();
  });
  on('actNewFolder', 'click', () => {
    modal = {
      kind: 'prompt',
      title: 'New Folder',
      placeholder: 'Folder name',
      okLabel: 'Create',
      onOk: async (name) => {
        if (!name.trim()) return;
        await engine.createFolder(currentPath, name.trim());
        toast('Folder created.');
      },
    };
    render();
  });

  // Node Actions
  const mNode = modal?.node;
  on('actPreview', 'click', () => {
    closeModal();
    if (mNode) openPreview(mNode);
  });
  on('actDetails', 'click', () => {
    if (!mNode) return;
    modal = { kind: 'details', node: mNode };
    render();
  });
  on('actDownload', 'click', () => {
    closeModal();
    if (mNode) downloadAndSave(mNode);
  });
  on('actShare', 'click', () => {
    closeModal();
    if (mNode) downloadAndShare(mNode);
  });
  on('actRename', 'click', () => {
    if (!mNode) return;
    modal = {
      kind: 'prompt',
      title: 'Rename',
      value: baseOf(mNode.path),
      okLabel: 'Rename',
      onOk: async (name) => {
        if (!name.trim()) return;
        await engine.renameNode(mNode.path, name.trim());
        toast('Renamed.');
      },
    };
    render();
  });
  on('actMove', 'click', () => {
    if (!mNode) return;
    modal = { kind: 'move', node: mNode };
    render();
  });
  on('btnModalMoveOk', 'click', async () => {
    const dest = document.getElementById('selMoveDest')?.value;
    if (!dest || !mNode) return;
    try {
      await engine.moveNode(mNode.path, dest);
      closeModal();
      toast('Moved.');
    } catch (e) {
      toast(e.message, true);
    }
  });
  on('actToggleHide', 'click', async () => {
    if (!mNode) return;
    closeModal();
    const currentlyHidden = engine.isHidden(mNode.path);
    if (!currentlyHidden && !state.security?.appLockEnabled) {
      pinPad.open({
        mode: 'setup',
        title: 'Set PIN to Hide Folder',
        subtitle: 'Create a 4-digit PIN to lock hidden folders',
        onComplete: async (pin) => {
          await engine.setAppLockPin(pin);
          await engine.toggleHideFolder(mNode.path);
          toast('Folder hidden & protected with PIN.');
        },
      });
      return;
    }
    const hid = await engine.toggleHideFolder(mNode.path);
    toast(hid ? 'Folder hidden. View it in Settings → Hidden Folders.' : 'Folder unhidden.');
  });
  on('actDelete', 'click', async () => {
    if (!mNode) return;
    const isTop = norm(mNode.path).split('/').length === 2 && mNode.type === 'dir';
    const msg = isTop
      ? `Remove folder "${baseOf(mNode.path)}" from the drive? Its private channel stays safe on Telegram.`
      : `Delete "${baseOf(mNode.path)}"?`;
    if (!confirm(msg)) return;
    closeModal();
    try {
      await engine.deleteNode(mNode.path);
      toast('Deleted.');
    } catch (e) {
      toast(e.message, true);
    }
  });

  const mInviteLink = modal?.link;
  const mInviteTitle = modal?.title;
  on('inpInviteLink', 'click', (e) => {
    try { e.target.select(); e.target.setSelectionRange(0, e.target.value.length); } catch {}
  });
  on('btnCopyInviteLink', 'click', async () => {
    if (!mInviteLink) return;
    const ok = await copyTextSafe(mInviteLink);
    if (ok) toast('Invite link copied!');
    else {
      const inp = document.getElementById('inpInviteLink');
      if (inp) { inp.focus(); inp.select(); }
      toast('Tap and hold the link above to copy.');
    }
  });
  on('btnShareInviteLink', 'click', async () => {
    if (!mInviteLink) return;
    try {
      const ok = await shareTextLink({
        title: mInviteTitle ? `Join ${mInviteTitle}` : 'Join my MeghSilo Memory Album',
        text: 'Join our private MeghSilo Memory group to upload & download original photos and videos together:',
        url: mInviteLink,
      });
      if (!ok) {
        const copied = await copyTextSafe(mInviteLink);
        toast(copied ? 'Invite link copied! Share it anywhere.' : 'Select the link above to copy.');
      }
    } catch (e) {
      if (e?.name !== 'AbortError' && !/cancel/i.test(e?.message || '')) {
        const copied = await copyTextSafe(mInviteLink);
        toast(copied ? 'Invite link copied!' : 'Tap and hold the link above to copy.');
      }
    }
  });

  const mGroup = modal?.group;
  on('actMemShareLink', 'click', () => {
    closeModal();
    if (mGroup) shareMemoryInvite(mGroup.id, false);
  });
  on('actMemCopyLink', 'click', () => {
    closeModal();
    if (mGroup) shareMemoryInvite(mGroup.id, true);
  });
  on('actMemRemove', 'click', async () => {
    if (!mGroup) return;
    if (!confirm(`Remove "${mGroup.title}" from Memories? The Telegram group and all photos stay completely safe.`)) return;
    closeModal();
    await engine.memories.removeGroup(mGroup.id);
    toast('Removed from Memories list.');
  });
  // Album Picker Modal (draft changes — only saved & synced when user taps OK!)
  const updateDraftCount = () => {
    const el = document.getElementById('albumDraftCount');
    if (el && modal?.draftIds) el.textContent = `${modal.draftIds.size} folder(s) selected`;
  };
  document.querySelectorAll('[data-draft-album]').forEach((cb) =>
    cb.addEventListener('change', () => {
      if (!modal?.draftIds) return;
      if (cb.checked) modal.draftIds.add(cb.dataset.draftAlbum);
      else modal.draftIds.delete(cb.dataset.draftAlbum);
      updateDraftCount();
    })
  );
  on('btnAlbumsSelectAll', 'click', () => {
    if (!modal?.albums) return;
    modal.draftIds = new Set(modal.albums.map((a) => a.id));
    document.querySelectorAll('[data-draft-album]').forEach((cb) => { cb.checked = true; });
    updateDraftCount();
  });
  on('btnAlbumsClearAll', 'click', () => {
    if (!modal) return;
    modal.draftIds = new Set();
    document.querySelectorAll('[data-draft-album]').forEach((cb) => { cb.checked = false; });
    updateDraftCount();
  });
  on('btnReloadAdminFrame', 'click', () => {
    const fr = document.getElementById('adminPanelFrame');
    if (fr) fr.src = fr.src;
  });
  on('btnConfirmBgOn', 'click', async () => {
    closeModal();
    await engine.mediaBackup.requestNotificationPermission().catch(() => {});
    await engine.mediaBackup.updateSettings({ backgroundSync: true });
    toast('Background Sync enabled! Uploads continue when minimized.');
  });

  on('btnAlbumsCancel', 'click', closeModal);
  on('btnAlbumsSaveOk', 'click', async () => {
    const albums = modal?.albums || [];
    const ids = [...(modal?.draftIds || [])];
    const names = { ...(engine.mediaBackup.settings.albumNames || {}) };
    for (const a of albums) names[a.id] = a.name;
    closeModal();
    await engine.mediaBackup.updateSettings({ albumIds: ids, albumNames: names });
    if (ids.length) {
      toast(`Saved ${ids.length} folder(s) for sync.`);
      if (engine.mediaBackup.settings.enabled) {
        engine.mediaBackup.scheduleAutoRun(700);
      }
    } else {
      toast('All folders unchecked — auto-sync paused.');
    }
  });

  document.querySelectorAll('[data-pick-mem-cand]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const c = modal?.candidates?.[parseInt(btn.dataset.pickMemCand, 10)];
      closeModal();
      if (c) {
        await engine.memories.addExistingGroup(c);
        toast(`Added "${c.title}" to Memories.`);
      }
    })
  );

  // Generic Prompt OK
  on('btnModalOk', 'click', async () => {
    const fn = modal?.onOk;
    const v1 = document.getElementById('inpPrompt')?.value ?? '';
    const v2 = document.getElementById('inpPrompt2')?.value ?? '';
    closeModal();
    if (fn) {
      try {
        await fn(v1, v2);
      } catch (e) {
        toast(e.message, true);
      }
    }
  });

  // Preview Save / Share
  on('btnPreviewSave', 'click', async () => {
    if (!modal?.blob) return;
    try {
      const saved = await saveBlobToDevice(modal.blob, modal.name);
      toast(`Saved: ${saved}`);
    } catch (e) {
      toast(e.message, true);
    }
  });
  on('btnPreviewShare', 'click', async () => {
    if (!modal?.blob) return;
    try {
      await shareBlob(modal.blob, modal.name);
    } catch (e) {
      toast(e.message, true);
    }
  });
  } // end if (modalOnly || !contentOnly)
}

export async function startApp() {
  applyTheme(themeMode);
  // Auto-check for new app updates every 5 min while app stays open
  setInterval(() => {
    if (document.visibilityState === 'visible' && engine.license.info().active) {
      engine.updater.check({ force: false }).catch(() => {});
    }
  }, 5 * 60 * 1000);

  await initNativeUI(
    handleHardwareBack,
    () => {
      // Returning to app from background: re-lock after >15s if App Lock is enabled
      if (pausedAt && Date.now() - pausedAt > 15000) {
        engine.lockApp();
        showAppLockIfNeeded();
      }
      pausedAt = 0;
      if (state.status === 'connected' && engine.mediaBackup.settings.enabled) {
        engine.mediaBackup.scheduleAutoRun(1000);
      }
      engine.license.verify({ force: false }).catch(() => {});
      engine.license.startStream();
      engine.updater.check({ force: false }).catch(() => {});
    },
    () => {
      pausedAt = Date.now();
      // Keep stream alive only if background sync is actively uploading
      if (!(engine.mediaBackup.settings.backgroundSync && engine.mediaBackup.running)) {
        engine.license.stopStream();
      }
    }
  );
  render();
  showAppLockIfNeeded();
  try {
    await engine.init();
  } catch (err) {
    console.error('engine.init failed:', err);
    if (engine.status === 'booting') {
      engine.status = engine._api() ? 'disconnected' : 'no-key';
      engine._emitNow();
    }
  }
  showAppLockIfNeeded();
}
