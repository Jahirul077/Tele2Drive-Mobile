// File/folder index store for MeghSilo.
// Uses an async persistence callback (saveFn) instead of Node fs.

export function norm(p) {
  const s = String(p || '/').replace(/\\/g, '/');
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

export const keyOf = (p) => norm(p).toLowerCase();
export const parentOf = (p) => {
  const n = norm(p);
  const i = n.lastIndexOf('/');
  return i <= 0 ? '/' : n.slice(0, i);
};
export const baseOf = (p) => {
  const n = norm(p);
  return n.slice(n.lastIndexOf('/') + 1);
};
export const extOf = (p) => {
  const b = baseOf(p);
  const i = b.lastIndexOf('.');
  return i <= 0 ? '' : b.slice(i);
};

export const tagParte = (pt) =>
  pt.chat
    ? (pt.chat.type === 'self' ? 'self' : (pt.chat.type === 'channel' ? 'c' : pt.chat.type === 'chat' ? 'g' : 'u') + pt.chat.id) + ':' + pt.msgId
    : 'tdc:' + pt.msgId;

export class IndexStore {
  constructor(storageAdapter) {
    this.storage = storageAdapter || null;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this._statsCache = null;
    this._statsRev = -1;
    this.meta = {};
    this.onChange = null;
    this._saveTimer = null;
    this._statsCache = null;
    this._statsRev = -1;
    this._reset();
  }

  _reset() {
    this.nodes.clear();
    this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  async load() {
    if (!this.storage) return false;
    try {
      const data = await this.storage.loadIndex();
      if (!data) return false;
      this.fromJSON(data);
      return true;
    } catch {
      return false;
    }
  }

  fromJSON(data) {
    this._reset();
    this.rev = data.rev || 0;
    this.meta = data.meta && typeof data.meta === 'object' ? JSON.parse(JSON.stringify(data.meta)) : {};
    const list = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
    for (const n of list) {
      if (n.path === '/') continue;
      this._insert({ ...n });
    }
  }

  toJSON() {
    return {
      app: 'xerife-teledisco',
      version: 1,
      rev: this.rev,
      savedAt: Date.now(),
      nodes: [...this.nodes.values()],
      meta: this.meta,
    };
  }

  _tomb(k, at) {
    if (!this.meta.tombstones) this.meta.tombstones = {};
    this.meta.tombstones[k] = at;
  }

  _clearTomb(k) {
    if (!this.meta.tombstones) return;
    delete this.meta.tombstones[k];
    if (!Object.keys(this.meta.tombstones).length) delete this.meta.tombstones;
  }

  clearTombstonesPrefix(p) {
    if (!this.meta.tombstones) return;
    const k = keyOf(p);
    const pre = k === '/' ? '/' : k + '/';
    for (const tk of Object.keys(this.meta.tombstones)) {
      if (tk === k || tk.startsWith(pre)) delete this.meta.tombstones[tk];
    }
    if (!Object.keys(this.meta.tombstones).length) delete this.meta.tombstones;
  }

  _insert(node) {
    const k = keyOf(node.path);
    const pk = keyOf(parentOf(node.path));
    if (!this.nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this.nodes.set(k, node);
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => { this.saveNow().catch(() => {}); }, 400);
    if (this.onChange) this.onChange();
  }

  async saveNow() {
    clearTimeout(this._saveTimer);
    if (!this.storage) return;
    await this.storage.saveIndex(this.toJSON());
  }

  get(p) { return this.nodes.get(keyOf(p)) || null; }

  list(p) {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set].map((k) => this.nodes.get(k)).filter(Boolean);
  }

  childCount(p) {
    const set = this.children.get(keyOf(p));
    return set ? set.size : 0;
  }

  search(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const results = [];
    for (const n of this.nodes.values()) {
      if (n.path === '/') continue;
      if (baseOf(n.path).toLowerCase().includes(q)) results.push(n);
    }
    return results.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
  }

  mkdirp(p, silent) {
    const n = norm(p);
    if (n === '/') return this.nodes.get('/');
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') throw Object.assign(new Error('A file with that name already exists'), { code: 'ENOTDIR' });
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    this._clearTomb(keyOf(n));
    if (!silent) this.changed();
    else this.rev++;
    return node;
  }

  mkdir(p) {
    const n = norm(p);
    if (this.get(n)) throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Parent folder does not exist'), { code: 'ENOENT' });
    const node = this.mkdirp(n, true);
    this.changed();
    return node;
  }

  putFile(p, { size, parts, mtime }) {
    const n = norm(p);
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Parent folder does not exist'), { code: 'ENOENT' });
    const old = this.get(n);
    if (old && old.type === 'dir') throw Object.assign(new Error('It is a folder'), { code: 'EISDIR' });
    const now = Date.now();
    const node = { path: old ? old.path : n, type: 'file', size, parts, mtime: mtime || now, ctime: old ? old.ctime : now };
    if (old) this.nodes.set(keyOf(n), node);
    else this._insert(node);
    this._clearTomb(keyOf(n));
    this.changed();
    return old ? old.parts || [] : [];
  }

  remove(p) {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('Cannot delete the root'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
    const removed = [];
    const now = Date.now();
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      if (nd.type === 'dir') for (const c of [...(this.children.get(key) || [])]) walk(c);
      else removed.push(...(nd.parts || []));
      this.nodes.delete(key);
      this.children.delete(key);
      this._tomb(key, now);
    };
    walk(k);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  move(from, to, overwrite) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Source does not exist'), { code: 'ENOENT' });
    const dst = norm(to);
    if (keyOf(dst) === keyOf(from) && src.path === dst) return [];
    if ((keyOf(dst) + '/').startsWith(keyOf(from) + '/') && keyOf(dst) !== keyOf(from)) {
      throw Object.assign(new Error('Cannot move a folder into itself'), { code: 'EINVAL' });
    }
    const parent = this.get(parentOf(dst));
    if (!parent || parent.type !== 'dir') throw Object.assign(new Error('Destination folder does not exist'), { code: 'ENOENT' });
    let removed = [];
    const existing = this.get(dst);
    if (existing && keyOf(dst) !== keyOf(from)) {
      if (!overwrite) throw Object.assign(new Error('Destination already exists'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      items.push(nd);
      if (nd.type === 'dir') for (const c of this.children.get(key) || []) walk(c);
    };
    const srcKey = keyOf(from);
    walk(srcKey);
    const srcPath = src.path;
    const now = Date.now();
    for (const nd of items) {
      const k = keyOf(nd.path);
      this.nodes.delete(k);
      this.children.delete(k);
      this._tomb(k, now);
    }
    this.children.get(keyOf(parentOf(srcPath)))?.delete(srcKey);
    for (const nd of items) {
      nd.path = dst + nd.path.slice(srcPath.length);
      this._insert(nd);
      this._clearTomb(keyOf(nd.path));
    }
    this.changed();
    return removed;
  }

  usedTags() {
    const s = new Set();
    for (const n of this.nodes.values()) {
      if (n.type === 'file') for (const pt of n.parts || []) s.add(tagParte(pt));
    }
    return s;
  }

  allFolders() {
    const list = [];
    for (const n of this.nodes.values()) {
      if (n.type === 'dir') list.push(n.path);
    }
    return list.sort((a, b) => a.localeCompare(b));
  }

  stats() {
    let files = 0, dirs = 0, bytes = 0;
    for (const n of this.nodes.values()) {
      if (n.type === 'file') { files++; bytes += n.size || 0; }
      else dirs++;
    }
    return { files, dirs: Math.max(0, dirs - 1), bytes };
  }

  detailedStats() {
    if (this._statsCache && this._statsRev === this.rev) {
      return this._statsCache;
    }
    const categories = {
      Photos: { count: 0, bytes: 0 },
      Videos: { count: 0, bytes: 0 },
      Music: { count: 0, bytes: 0 },
      Documents: { count: 0, bytes: 0 },
      Programs: { count: 0, bytes: 0 },
      Archives: { count: 0, bytes: 0 },
      Other: { count: 0, bytes: 0 },
    };
    let files = 0, dirs = 0, bytes = 0;
    for (const n of this.nodes.values()) {
      if (n.type === 'dir') { dirs++; continue; }
      files++;
      const sz = Number(n.size) || 0;
      bytes += sz;
      const ext = extOf(n.path).slice(1).toLowerCase();
      let cat = 'Other';
      if (/^(jpe?g|png|gif|webp|bmp|heic|heif|tiff?|svg|ico|raw|cr2|nef|dng|psd)$/.test(ext)) cat = 'Photos';
      else if (/^(mp4|mkv|avi|mov|wmv|flv|webm|m4v|3gp|ts|mts|m2ts|mpe?g|vob)$/.test(ext)) cat = 'Videos';
      else if (/^(mp3|wav|flac|aac|ogg|oga|opus|m4a|wma|aiff?|mid|midi)$/.test(ext)) cat = 'Music';
      else if (/^(pdf|docx?|xlsx?|xlsm|pptx?|txt|rtf|odt|ods|odp|csv|epub|mobi|azw3?|md|json|xml|html?|srt|ass)$/.test(ext)) cat = 'Documents';
      else if (/^(exe|msi|msix|appx|apk|apks|xapk|apkm|aab|dmg|pkg|deb|rpm|appimage|bat|cmd|ps1|jar|sh|reg)$/.test(ext)) cat = 'Programs';
      else if (/^(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|img|cab)$/.test(ext)) cat = 'Archives';
      categories[cat].count++;
      categories[cat].bytes += sz;
    }
    const result = { files, dirs: Math.max(0, dirs - 1), bytes, categories };
    this._statsCache = result;
    this._statsRev = this.rev;
    return result;
  }
}
