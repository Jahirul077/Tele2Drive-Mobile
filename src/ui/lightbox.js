// Full-screen Gallery Lightbox with pinch-to-zoom, double-tap zoom, pan, swipe prev/next,
// and native hardware-accelerated video playback for Android WebView.
import { baseOf } from '../core/index-store.js';
import { guessMime } from '../core/telegram-client.js';
import { icons } from './icons.js';
import { saveBlobToDevice, shareBlob, cacheBlobForPlayback } from './native.js';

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
  return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

export class GalleryLightbox {
  constructor({ engine, onToast }) {
    this.engine = engine;
    this.onToast = onToast || (() => {});
    this.el = null;
    this.items = [];
    this.index = 0;
    this.uiVisible = true;
    this.currentBlob = null;
    this.currentName = '';
    this.currentMime = '';
    this.currentMeta = null; // { width, height, duration }
    this.currentFromCache = false;
    this.cleanupMedia = null;
    this.loadToken = 0;
    this.cancelLoad = null;

    // Zoom/Pan state
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.minScale = 1;
    this.maxScale = 5;
  }

  isOpen() {
    return !!this.el;
  }

  open(items, startIndex = 0) {
    this.close();
    this.items = items && items.length ? items : [];
    if (!this.items.length) return;
    this.index = Math.max(0, Math.min(startIndex, this.items.length - 1));
    this.uiVisible = true;

    const el = document.createElement('div');
    el.className = 'lightbox';
    el.innerHTML = `
      <div class="lb-topbar">
        <button class="icon-btn" data-lb="close" aria-label="Close">${icons.back}</button>
        <div class="lb-title-wrap">
          <b class="lb-name"></b>
          <small class="lb-sub"></small>
        </div>
        <button class="icon-btn" data-lb="info" aria-label="Details">${icons.info}</button>
        <button class="icon-btn" data-lb="share" aria-label="Share">${icons.share}</button>
        <button class="icon-btn" data-lb="save" aria-label="Save">${icons.download}</button>
        <button class="icon-btn lb-del" data-lb="delete" aria-label="Delete">${icons.trash}</button>
      </div>
      <div class="lb-stage"></div>
      <button class="lb-arrow lb-prev" data-lb="prev" aria-label="Previous">${icons.back}</button>
      <button class="lb-arrow lb-next" data-lb="next" aria-label="Next"><span style="display:inline-flex;transform:rotate(180deg)">${icons.back}</span></button>
      <div class="lb-bottom-hint"></div>
    `;
    document.body.appendChild(el);
    this.el = el;

    el.querySelector('[data-lb="close"]').addEventListener('click', () => this.close());
    el.querySelector('[data-lb="prev"]').addEventListener('click', () => this.go(-1));
    el.querySelector('[data-lb="next"]').addEventListener('click', () => this.go(1));
    el.querySelector('[data-lb="info"]').addEventListener('click', () => this.showDetails());
    el.querySelector('[data-lb="save"]').addEventListener('click', () => this.saveCurrent());
    el.querySelector('[data-lb="share"]').addEventListener('click', () => this.shareCurrent());
    el.querySelector('[data-lb="delete"]').addEventListener('click', () => this.deleteCurrent());

    this._loadCurrent();
  }

  close() {
    this.loadToken++;
    if (this.cancelLoad) {
      this.cancelLoad();
      this.cancelLoad = null;
    }
    this._disposeMedia();
    if (this.el) {
      this.el.remove();
      this.el = null;
    }
    this.currentBlob = null;
  }

  _disposeMedia() {
    if (this.cleanupMedia) {
      try { this.cleanupMedia(); } catch {}
      this.cleanupMedia = null;
    }
  }

  go(delta) {
    if (!this.el || this.items.length <= 1) return;
    const next = this.index + delta;
    if (next < 0 || next >= this.items.length) return;
    this.index = next;
    this._loadCurrent();
  }

  _updateChrome() {
    if (!this.el) return;
    this.el.classList.toggle('ui-hidden', !this.uiVisible);
    const node = this.items[this.index];
    const name = baseOf(node.path);
    this.el.querySelector('.lb-name').textContent = name;
    this.el.querySelector('.lb-sub').textContent =
      `${this.items.length > 1 ? `${this.index + 1} / ${this.items.length} · ` : ''}${fmtBytes(node.size)}`;

    const prevBtn = this.el.querySelector('.lb-prev');
    const nextBtn = this.el.querySelector('.lb-next');
    prevBtn.classList.toggle('hidden', this.items.length <= 1 || this.index === 0);
    nextBtn.classList.toggle('hidden', this.items.length <= 1 || this.index >= this.items.length - 1);

    const hasBlob = !!this.currentBlob;
    this.el.querySelector('[data-lb="save"]').disabled = !hasBlob;
    this.el.querySelector('[data-lb="share"]').disabled = !hasBlob;
    const delBtn = this.el.querySelector('[data-lb="delete"]');
    if (delBtn) delBtn.style.display = node?.isMemory ? 'none' : '';
  }

  async _loadCurrent() {
    if (!this.el) return;
    const token = ++this.loadToken;
    if (this.cancelLoad) {
      this.cancelLoad();
      this.cancelLoad = null;
    }
    this._disposeMedia();
    this.currentBlob = null;
    this.currentMeta = null;
    this.currentFromCache = false;
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;

    const node = this.items[this.index];
    const name = baseOf(node.path);
    this.currentName = name;
    this._updateChrome();

    const stage = this.el.querySelector('.lb-stage');
    const hint = this.el.querySelector('.lb-bottom-hint');
    hint.textContent = '';

    stage.innerHTML = `
      <div class="lb-loading">
        <div class="lb-spinner"></div>
        <div class="lb-pct">Loading...</div>
        <div class="bar lb-bar"><i style="width:0%"></i></div>
        <small class="lb-bytes">0 B / ${fmtBytes(node.size)}</small>
      </div>
    `;

    let cancelled = false;
    this.cancelLoad = () => { cancelled = true; };

    const pctEl = stage.querySelector('.lb-pct');
    const barEl = stage.querySelector('.lb-bar i');
    const bytesEl = stage.querySelector('.lb-bytes');

    try {
      const res = await this.engine.downloadFile(node, {
        isCancelled: () => cancelled || token !== this.loadToken,
        onProgress: (done, total) => {
          if (token !== this.loadToken) return;
          const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
          if (pctEl) pctEl.textContent = `${pct}%`;
          if (barEl) barEl.style.width = `${pct}%`;
          if (bytesEl) bytesEl.textContent = `${fmtBytes(done)} / ${fmtBytes(total)}`;
        },
      });
      if (token !== this.loadToken || !this.el) return;

      this.currentBlob = res.blob;
      this.currentMime = res.mime;
      this.currentFromCache = !!res.fromCache;
      this._updateChrome();

      if (res.mime.startsWith('image/')) {
        const url = URL.createObjectURL(res.blob);
        this.cleanupMedia = () => URL.revokeObjectURL(url);
        stage.innerHTML = `<div class="lb-img-wrap"><img class="lb-img" src="${url}" alt="${esc(name)}" draggable="false" /></div>`;
        const imgEl = stage.querySelector('.lb-img');
        imgEl.addEventListener('load', () => {
          if (token === this.loadToken && imgEl.naturalWidth) {
            this.currentMeta = { width: imgEl.naturalWidth, height: imgEl.naturalHeight };
          }
        });
        hint.textContent = res.fromCache ? 'Pinch or double-tap to zoom · Cached' : 'Pinch or double-tap to zoom';
        this._attachImageGestures(stage.querySelector('.lb-img-wrap'), imgEl);
        this._prefetchNeighbors();
      } else if (res.mime.startsWith('video/')) {
        const playable = await cacheBlobForPlayback(res.blob, name);
        if (token !== this.loadToken || !this.el) {
          playable.cleanup();
          return;
        }
        this.cleanupMedia = playable.cleanup;
        stage.innerHTML = `<video class="lb-video" src="${playable.url}" controls playsinline autoplay></video>`;
        const vid = stage.querySelector('.lb-video');
        vid.addEventListener('loadedmetadata', () => {
          if (token === this.loadToken) {
            this.currentMeta = {
              width: vid.videoWidth || 0,
              height: vid.videoHeight || 0,
              duration: Number.isFinite(vid.duration) ? vid.duration : 0,
            };
          }
        });
        vid.addEventListener('error', () => {
          hint.textContent = 'Format not supported inline — tap Save or Share to open in VLC / player.';
        });
        hint.textContent = this.items.length > 1 ? 'Swipe buttons to switch media' : '';
      } else if (res.mime.startsWith('audio/')) {
        const playable = await cacheBlobForPlayback(res.blob, name);
        if (token !== this.loadToken || !this.el) {
          playable.cleanup();
          return;
        }
        this.cleanupMedia = playable.cleanup;
        stage.innerHTML = `
          <div class="lb-audio-wrap">
            <div class="lb-audio-ic">${icons.music}</div>
            <b>${esc(name)}</b>
            <audio src="${playable.url}" controls autoplay></audio>
          </div>
        `;
      } else if (res.mime.startsWith('text/') || res.mime === 'application/json') {
        const txt = (await res.blob.text()).slice(0, 80000);
        if (token !== this.loadToken || !this.el) return;
        stage.innerHTML = `<pre class="lb-text">${esc(txt)}</pre>`;
      } else {
        stage.innerHTML = `
          <div class="lb-loading">
            <div style="font-size:15px;color:var(--text)">${esc(name)}</div>
            <small class="muted">No inline preview for this file type. Tap Save or Share above.</small>
          </div>
        `;
      }
    } catch (e) {
      if (token !== this.loadToken || !this.el) return;
      stage.innerHTML = `
        <div class="lb-loading">
          <div class="red">${esc(e.message)}</div>
          <button class="btn small secondary" data-lb-retry="1">Retry</button>
        </div>
      `;
      stage.querySelector('[data-lb-retry]')?.addEventListener('click', () => this._loadCurrent());
    }
  }

  _prefetchNeighbors() {
    const targets = [this.items[this.index + 1], this.items[this.index - 1]].filter(Boolean);
    for (const n of targets) {
      if ((n.size || 0) > 15 * 1024 * 1024) continue;
      if (!/\.(jpe?g|png|gif|webp|bmp)$/i.test(n.path)) continue;
      this.engine.downloadFile(n, { skipTransferLog: true }).catch(() => {});
    }
  }

  _applyTransform(img, animate = false) {
    img.style.transition = animate ? 'transform 0.18s ease-out' : 'none';
    img.style.transform = `translate3d(${this.tx}px, ${this.ty}px, 0) scale(${this.scale})`;
  }

  _clampPan(wrap, img) {
    if (this.scale <= 1) {
      this.tx = 0;
      this.ty = 0;
      return;
    }
    const maxX = Math.max(0, (wrap.clientWidth * (this.scale - 1)) / 2 + img.offsetWidth * 0.15);
    const maxY = Math.max(0, (wrap.clientHeight * (this.scale - 1)) / 2 + img.offsetHeight * 0.15);
    this.tx = Math.max(-maxX, Math.min(maxX, this.tx));
    this.ty = Math.max(-maxY, Math.min(maxY, this.ty));
  }

  _attachImageGestures(wrap, img) {
    let startDist = 0;
    let startScale = 1;
    let lastX = 0;
    let lastY = 0;
    let panStartX = 0;
    let panStartY = 0;
    let swipeStartX = 0;
    let swipeStartY = 0;
    let isPinching = false;
    let isDragging = false;
    let moved = false;
    let lastTap = 0;
    let tapTimer = null;

    const dist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    wrap.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        isPinching = true;
        isDragging = false;
        startDist = dist(e.touches[0], e.touches[1]);
        startScale = this.scale;
      } else if (e.touches.length === 1) {
        isDragging = true;
        isPinching = false;
        moved = false;
        const t = e.touches[0];
        lastX = t.clientX;
        lastY = t.clientY;
        panStartX = t.clientX - this.tx;
        panStartY = t.clientY - this.ty;
        swipeStartX = t.clientX;
        swipeStartY = t.clientY;
      }
    }, { passive: true });

    wrap.addEventListener('touchmove', (e) => {
      if (isPinching && e.touches.length === 2) {
        e.preventDefault();
        const d = dist(e.touches[0], e.touches[1]);
        this.scale = Math.max(this.minScale, Math.min(this.maxScale, startScale * (d / startDist)));
        this._clampPan(wrap, img);
        this._applyTransform(img, false);
        moved = true;
      } else if (isDragging && e.touches.length === 1) {
        const t = e.touches[0];
        if (Math.hypot(t.clientX - lastX, t.clientY - lastY) > 6) moved = true;
        if (this.scale > 1.02) {
          e.preventDefault();
          this.tx = t.clientX - panStartX;
          this.ty = t.clientY - panStartY;
          this._clampPan(wrap, img);
          this._applyTransform(img, false);
        }
      }
    }, { passive: false });

    wrap.addEventListener('touchend', (e) => {
      if (isPinching && e.touches.length < 2) {
        isPinching = false;
        if (this.scale < 1.05) {
          this.scale = 1;
          this.tx = 0;
          this.ty = 0;
          this._applyTransform(img, true);
        }
        return;
      }
      if (!isDragging || e.touches.length > 0) return;
      isDragging = false;

      const touch = e.changedTouches[0];
      const dx = touch.clientX - swipeStartX;
      const dy = touch.clientY - swipeStartY;

      // Swipe left/right to navigate when not zoomed in
      if (this.scale <= 1.05 && Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        this.go(dx < 0 ? 1 : -1);
        return;
      }

      // Tap / Double-tap
      if (!moved) {
        const now = Date.now();
        if (now - lastTap < 280) {
          clearTimeout(tapTimer);
          lastTap = 0;
          if (this.scale > 1.1) {
            this.scale = 1;
            this.tx = 0;
            this.ty = 0;
          } else {
            this.scale = 2.5;
            const rect = wrap.getBoundingClientRect();
            const cx = touch.clientX - (rect.left + rect.width / 2);
            const cy = touch.clientY - (rect.top + rect.height / 2);
            this.tx = -cx * 1.2;
            this.ty = -cy * 1.2;
            this._clampPan(wrap, img);
          }
          this._applyTransform(img, true);
        } else {
          lastTap = now;
          tapTimer = setTimeout(() => {
            this.uiVisible = !this.uiVisible;
            this._updateChrome();
          }, 260);
        }
      }
    });

    // Desktop mouse wheel zoom support for dev testing
    wrap.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 1.18 : 0.85;
      this.scale = Math.max(this.minScale, Math.min(this.maxScale, this.scale * delta));
      this._clampPan(wrap, img);
      this._applyTransform(img, false);
    }, { passive: false });
  }

  async saveCurrent() {
    if (!this.currentBlob) return;
    try {
      const saved = await saveBlobToDevice(this.currentBlob, this.currentName);
      this.onToast(`Saved: ${saved}`);
    } catch (e) {
      this.onToast(e.message, true);
    }
  }

  async shareCurrent() {
    if (!this.currentBlob) return;
    try {
      await shareBlob(this.currentBlob, this.currentName);
    } catch (e) {
      this.onToast(e.message, true);
    }
  }

  showDetails() {
    if (!this.el) return;
    const old = this.el.querySelector('.lb-info-overlay');
    if (old) { old.remove(); return; }
    const node = this.items[this.index];
    if (!node) return;
    const name = baseOf(node.path);
    const mime = this.currentMime || guessMime(node.path);
    const size = Number(node.size) || 0;
    const meta = this.currentMeta;
    const isEnc = (node.parts || []).some((pt) => pt && pt.cx);
    const partsCount = (node.parts || []).length;
    const firstPart = node.parts?.[0];
    const storageLoc = firstPart?.chat ? `Folder Channel (${firstPart.chat.id})` : 'Main Channel';
    const dt = node.mtime ? new Date(node.mtime).toLocaleString() : 'Unknown';

    let dimRow = '';
    if (meta?.width && meta?.height) {
      const mp = mime.startsWith('image/') ? ` (${((meta.width * meta.height) / 1e6).toFixed(1)} MP)` : '';
      dimRow = `<div class="detail-row"><span>Dimensions</span><b>${meta.width} × ${meta.height}${mp}</b></div>`;
    }
    let durRow = '';
    if (meta?.duration) {
      const m = Math.floor(meta.duration / 60);
      const s = Math.floor(meta.duration % 60).toString().padStart(2, '0');
      durRow = `<div class="detail-row"><span>Duration</span><b>${m}:${s}</b></div>`;
    }

    const overlay = document.createElement('div');
    overlay.className = 'lb-info-overlay';
    overlay.innerHTML = `
      <div class="sheet">
        <div class="row">
          <div class="sheet-title grow" style="margin:0">File Details</div>
          <button class="icon-btn" data-close-info="1">${icons.x}</button>
        </div>
        <div class="detail-list">
          <div class="detail-row"><span>Name</span><b>${esc(name)}</b></div>
          <div class="detail-row"><span>Path</span><b>${esc(node.path)}</b></div>
          <div class="detail-row"><span>Quality</span><b class="orig">Original (Lossless)</b></div>
          <div class="detail-row"><span>Size</span><b>${fmtBytes(size)} (${size.toLocaleString()} B)</b></div>
          <div class="detail-row"><span>Type</span><b>${esc(mime)}</b></div>
          ${dimRow}
          ${durRow}
          <div class="detail-row"><span>Modified</span><b>${esc(dt)}</b></div>
          <div class="detail-row"><span>Stored in</span><b>${esc(storageLoc)}</b></div>
          <div class="detail-row"><span>Telegram Msg</span><b>#${firstPart?.msgId ?? '-'}${partsCount > 1 ? ` (${partsCount} parts)` : ''}</b></div>
          ${node.senderName ? `<div class="detail-row"><span>Uploaded by</span><b>${esc(node.senderName)}</b></div>` : ''}
          <div class="detail-row"><span>Encryption</span><b>${isEnc ? 'AES-256-CTR' : 'Off'}</b></div>
          <div class="detail-row"><span>Preview</span><b>${this.currentFromCache ? 'Local Cache (Instant)' : 'Telegram Cloud'}</b></div>
        </div>
      </div>
    `;
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay || e.target.closest('[data-close-info]')) overlay.remove();
    });
    this.el.appendChild(overlay);
  }

  async deleteCurrent() {
    const node = this.items[this.index];
    if (!node) return;
    const name = baseOf(node.path);
    if (!confirm(`Delete "${name}"?`)) return;
    try {
      await this.engine.deleteNode(node.path);
      this.onToast(`Deleted ${name}`);
      this.items.splice(this.index, 1);
      if (!this.items.length) {
        this.close();
        return;
      }
      if (this.index >= this.items.length) this.index = this.items.length - 1;
      this._loadCurrent();
    } catch (e) {
      this.onToast(e.message, true);
    }
  }
}
