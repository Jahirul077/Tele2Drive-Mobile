// Folders = private broadcast channels, compatible with Tele2Drive desktop (src/pastas.js).
import { keyOf, parentOf, baseOf, extOf, norm } from './index-store.js';
import { nomeSeguro, chaveDaParte, PASTA_RAIZ } from './sync.js';

const CAPTION_WAIT_MS = 10 * 60 * 1000;
const tag = (pt) => chaveDaParte(pt) || 'tdc:' + pt.msgId;

export class FoldersManager {
  constructor(engine) {
    this.e = engine;
    this.pending = new Set();
    this._creating = new Map();
  }

  get index() { return this.e.index; }
  get tg() { return this.e.tg; }
  log(...a) { this.e.log(...a); }

  map() {
    const m = this.index.meta;
    if (!m.pastas || typeof m.pastas !== 'object') m.pastas = {};
    return m.pastas;
  }

  top(p) {
    const n = norm(p);
    const seg = n.split('/')[1];
    if (!seg) return null;
    const t = '/' + seg;
    if (keyOf(t) === keyOf(PASTA_RAIZ)) return null;
    return t;
  }

  entry(top) { return top ? this.map()[keyOf(top)] || null : null; }

  byChannel(id) {
    return Object.values(this.map()).find((x) => x.ref && String(x.ref.id) === String(id)) || null;
  }

  async channelFor(p) {
    const top = this.top(p);
    if (!top || norm(p) === top) return null;
    const node = this.index.get(top);
    if (!node || node.type !== 'dir') return null;
    const e = this.entry(top);
    if (e && !e.off) return e.ref;
    return (await this._create(top)).ref;
  }

  _create(top) {
    const k = keyOf(top);
    if (this._creating.has(k)) return this._creating.get(k);
    const pr = (async () => {
      const old = this.map()[k];
      if (old && old.off) {
        old.off = false;
        old.at = Date.now();
        old.lastId = 0;
        this.index.changed();
        this.log(`Folder "${baseOf(top)}" linked again to channel "${old.title}".`);
        return old;
      }
      const title = baseOf(top);
      const ref = await this.tg.criarCanal(title);
      const e = { path: top, title, ref, lastId: 0, at: Date.now() };
      this.map()[k] = e;
      this.index.changed();
      this.log(`Private channel "${title}" created for folder ${top}.`);
      return e;
    })().finally(() => this._creating.delete(k));
    this._creating.set(k, pr);
    return pr;
  }

  onCreateFolder(p) {
    const t = this.top(p);
    if (t) this.pending.add(t);
  }

  onMove(from, to) {
    const fromTop = this.top(from);
    const toTop = this.top(to);
    const e = this.entry(fromTop);
    if (e && norm(from) === fromTop) {
      if (toTop && norm(to) === toTop) {
        delete this.map()[keyOf(fromTop)];
        e.path = toTop;
        e.title = baseOf(toTop);
        e.at = Date.now();
        this.map()[keyOf(toTop)] = e;
        this.index.changed();
        if (!e.off) {
          this.tg.renomearCanal(e.ref, e.title)
            .then(() => this.log(`Channel renamed to "${e.title}".`))
            .catch((x) => this.log('Could not rename channel:', x.errorMessage || x.message));
        }
        return;
      }
      e.off = true;
      e.at = Date.now();
      this.index.changed();
    }
    if (toTop) this.pending.add(toTop);
  }

  beforeDelete(p) {
    const top = this.top(p);
    const e = this.entry(top);
    if (!e || norm(p) !== top || e.off) return false;
    e.off = true;
    e.at = Date.now();
    this.index.changed();
    this.log(`Folder "${baseOf(top)}" removed from drive. Channel "${e.title}" stays safe on Telegram.`);
    return true;
  }

  async processPending() {
    const list = [...this.pending];
    this.pending.clear();
    for (const top of list) {
      const node = this.index.get(top);
      if (!node || node.type !== 'dir') continue;
      const e = this.entry(top);
      if (!e || e.off) await this._create(top);
    }
  }

  async detect() {
    const channels = await this.tg.meusCanais();
    const chats = this.index.meta.sync?.chats || {};
    const seen = new Set();
    for (const c of channels) {
      seen.add(String(c.id));
      const e = this.byChannel(c.id);
      if (e) {
        if (e.off || c.title === e.title) continue;
        const next = '/' + nomeSeguro(c.title, 'Channel');
        if (keyOf(next) !== keyOf(e.path) && !this.index.get(next) && this.index.get(e.path)) {
          this.index.move(e.path, next);
          delete this.map()[keyOf(e.path)];
          this.map()[keyOf(next)] = e;
          this.log(`Channel renamed on Telegram: ${e.path} -> ${next}.`);
          e.path = next;
        }
        e.title = c.title;
        e.at = Date.now();
        this.index.changed();
        continue;
      }
      if (chats['c' + c.id]?.on) continue;
      let p = '/' + nomeSeguro(c.title, 'Channel');
      const existing = this.index.get(p);
      if (existing && existing.type !== 'dir') continue;
      const busy = this.entry(p);
      if (busy && !busy.off) {
        p = p + ' (channel)';
        if (this.index.get(p) || this.entry(p)) continue;
      }
      this.index.mkdirp(p, true);
      this.map()[keyOf(p)] = {
        path: this.index.get(p).path,
        title: c.title,
        ref: { type: 'channel', id: String(c.id), hash: String(c.hash) },
        lastId: 0,
        at: Date.now(),
      };
      this.index.changed();
      this.log(`Private channel "${c.title}" added as folder ${p}.`);
    }
    for (const [key, e] of Object.entries(this.map())) {
      if (seen.has(String(e.ref.id))) continue;
      if (await this.tg.canalExiste(e.ref)) continue;
      if (this.index.get(e.path)) this.index.remove(e.path);
      delete this.map()[key];
      this.index.changed();
      this.log(`Channel "${e.title}" was deleted on Telegram: removed from folders.`);
    }
  }

  async importNew() {
    const known = new Set();
    for (const n of this.index.nodes.values()) {
      if (n.type === 'file') for (const pt of n.parts || []) known.add(tag(pt));
    }
    let total = 0;
    for (const e of Object.values(this.map())) {
      if (e.off) continue;
      if (!this.index.get(e.path)) this.index.mkdirp(e.path, true);
      const ck = 'c' + e.ref.id;
      let maxId = e.lastId || 0;
      let added = 0;
      let minDeferred = Infinity;
      for await (const { msg, info } of this.tg.varrerCanal(e.ref, e.lastId || 0)) {
        maxId = Math.max(maxId, msg.id);
        if (!info || known.has(ck + ':' + msg.id)) continue;
        const caption = String(msg.message || '');
        if (caption.startsWith('🔒 ')) continue;
        let dest = `${e.path}/${nomeSeguro(info.name, 'file_' + msg.id)}`;
        if (caption.startsWith('📁 ')) {
          if (/\(parte \d+(\/\d+)?\)$/.test(caption)) continue;
          if (Date.now() - msg.date * 1000 < CAPTION_WAIT_MS) {
            minDeferred = Math.min(minDeferred, msg.id);
            continue;
          }
          const orig = norm(caption.slice(2).trim());
          const rel = orig.split('/').slice(2).join('/');
          if (rel) dest = `${e.path}/${rel.split('/').map((s) => nomeSeguro(s)).join('/')}`;
        }
        const dir = parentOf(dest);
        const dn = this.index.get(dir);
        if (dn && dn.type !== 'dir') continue;
        this.index.mkdirp(dir, true);
        let p = dest;
        if (this.index.get(p)) {
          const ext = extOf(p);
          const b = p.slice(0, p.length - ext.length);
          for (let i = 2; this.index.get(p); i++) p = `${b} (${i})${ext}`;
        }
        const mtime = (msg.date || 0) * 1000 || Date.now();
        const tombAt = this.index.meta.tombstones?.[keyOf(p)] || 0;
        if (tombAt >= mtime) {
          known.add(ck + ':' + msg.id);
          continue;
        }
        const part = { msgId: msg.id, size: info.size, chat: e.ref, dono: true };
        if (info.thumb) part.thumb = info.thumb;
        this.index.putFile(p, { size: info.size, parts: [part], mtime });
        known.add(ck + ':' + msg.id);
        added++;
        total++;
      }
      if (minDeferred !== Infinity) maxId = Math.max(e.lastId || 0, Math.min(maxId, minDeferred - 1));
      if (maxId !== e.lastId) {
        e.lastId = maxId;
        this.index.changed();
      }
      if (added) this.log(`Channel "${e.title}": ${added} new file(s) in ${e.path}.`);
    }
    return total;
  }

  async checkDeleted() {
    for (const e of Object.values(this.map())) {
      if (e.off) continue;
      const items = [];
      const walk = (k) => {
        for (const ck of this.index.children.get(k) || []) {
          const n = this.index.nodes.get(ck);
          if (!n) continue;
          if (n.type === 'dir') walk(ck);
          else for (const pt of n.parts || []) {
            if (pt.chat && String(pt.chat.id) === String(e.ref.id)) items.push({ n, id: pt.msgId });
          }
        }
      };
      walk(keyOf(e.path));
      const missing = new Set();
      for (let a = 0; a < items.length; a += 100) {
        const batch = items.slice(a, a + 100);
        const exists = await this.tg.mensagensExistem(e.ref, batch.map((x) => x.id));
        batch.forEach((x, j) => {
          if (!exists[j]) missing.add(x.n.path);
        });
      }
      for (const p of missing) {
        if (!this.index.get(p)) continue;
        const rest = this.index.remove(p);
        await this.e.deleteOrphans(rest.filter((pt) => !(pt.chat && String(pt.chat.id) === String(e.ref.id))));
      }
      if (missing.size) this.log(`Channel "${e.title}": ${missing.size} deleted file(s) removed.`);
    }
  }

  forget(key) {
    const m = this.map();
    const e = m[key];
    if (!e) throw new Error('Folder not found.');
    if (this.index.get(e.path)) this.index.remove(e.path);
    delete m[key];
    this.index.changed();
    this.log(`Folder "${e.title}" removed from folder list.`);
  }

  reactivate(key) {
    const e = this.map()[key];
    if (!e) throw new Error('Folder not found.');
    if (e.apagado) throw new Error('That channel was deleted on Telegram.');
    const p = e.path;
    if (this.index.get(p) && this.entry(p) !== e) {
      throw new Error(`Another folder ${p} already exists. Rename it first.`);
    }
    e.off = false;
    e.lastId = 0;
    e.at = Date.now();
    this.index.clearTombstonesPrefix(p);
    this.index.mkdirp(p, true);
    this.index.changed();
    return e;
  }

  list() {
    return Object.entries(this.map())
      .map(([k, e]) => {
        let files = 0;
        if (!e.off) {
          for (const n of this.index.nodes.values()) {
            if (n.type === 'file' && keyOf(n.path).startsWith(k + '/')) files++;
          }
        }
        return { chave: k, path: e.path, title: e.title, off: !!e.off, apagado: !!e.apagado, arquivos: files };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
  }
}
