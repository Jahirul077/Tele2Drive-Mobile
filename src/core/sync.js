// Sync and 3-way index merge compatible with Tele2Drive desktop (src/sync.js).
import { keyOf, extOf } from './index-store.js';

export const PASTA_RAIZ = '/Telegram';

const CATEGORIES = [
  ['Photos', /^(jpe?g|png|gif|webp|bmp|heic|heif|tiff?|svg|ico|raw|cr2|nef|dng|psd)$/],
  ['Videos', /^(mp4|mkv|avi|mov|wmv|flv|webm|m4v|3gp|ts|mts|m2ts|mpe?g|vob)$/],
  ['Music', /^(mp3|wav|flac|aac|ogg|oga|opus|m4a|wma|aiff?|mid|midi)$/],
  ['Documents', /^(pdf|docx?|xlsx?|xlsm|pptx?|txt|rtf|odt|ods|odp|csv|epub|mobi|azw3?|md|json|xml|html?|srt|ass)$/],
  ['Programs', /^(exe|msi|msix|appx|apk|apks|xapk|apkm|aab|dmg|pkg|deb|rpm|appimage|bat|cmd|ps1|jar|sh|reg)$/],
  ['Archives', /^(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|img|cab)$/],
];

const LEGACY_CATEGORIES = {
  Fotos: 'Photos',
  'Vídeos': 'Videos',
  'Músicas': 'Music',
  Documentos: 'Documents',
  Programas: 'Programs',
  Compactados: 'Archives',
  Outros: 'Other',
};

const RE_LEGACY_CATEGORY = new RegExp(
  '^' + PASTA_RAIZ + '/([^/]+)/(' + Object.keys(LEGACY_CATEGORIES).join('|') + ')$'
);

export function categoria(name, mime) {
  const ext = extOf(name || '').slice(1).toLowerCase();
  for (const [cat, re] of CATEGORIES) if (re.test(ext)) return cat;
  const m = String(mime || '');
  if (m.startsWith('image/')) return 'Photos';
  if (m.startsWith('video/')) return 'Videos';
  if (m.startsWith('audio/')) return 'Music';
  if (/pdf|msword|officedocument|text\//.test(m)) return 'Documents';
  if (/android\.package|msdownload|x-msi/.test(m)) return 'Programs';
  if (/zip|rar|7z|compressed|tar/.test(m)) return 'Archives';
  return 'Other';
}

export function nomeSeguro(s, fallback) {
  let n = String(s || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  if (!n) n = fallback || 'unnamed';
  if (n.length > 150) {
    const ext = extOf(n).slice(0, 12);
    n = n.slice(0, 150 - ext.length) + ext;
  }
  return n;
}

export const chaveDoRef = (ref) =>
  ref.type === 'self'
    ? 'self'
    : (ref.type === 'channel' ? 'c' : ref.type === 'chat' ? 'g' : 'u') + ref.id;

export const chaveDaParte = (pt) => (pt.chat ? chaveDoRef(pt.chat) + ':' + pt.msgId : null);

export function caminhoLivre(index, p) {
  if (!index.get(p)) return p;
  const ext = extOf(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) {
    const c = `${base} (${i})${ext}`;
    if (!index.get(c)) return c;
  }
}

export async function importarConversas(tg, index, chats, { log, progresso, cancelado } = {}) {
  const known = new Set();
  for (const n of index.nodes.values()) {
    if (n.type === 'file') {
      for (const pt of n.parts || []) {
        const k = chaveDaParte(pt);
        if (k) known.add(k);
      }
    }
  }
  let total = 0;
  for (const c of chats) {
    if (cancelado && cancelado()) break;
    const folder = `${PASTA_RAIZ}/${nomeSeguro(c.title, 'Chat')}`;
    const ck = chaveDoRef(c.ref);
    let maxId = c.lastId || 0;
    let added = 0;
    let seen = 0;
    if (progresso) progresso({ chat: c.title, added: 0, seen: 0 });
    for await (const { msg, info } of tg.varrerMidia(c.ref, c.lastId || 0)) {
      if (cancelado && cancelado()) break;
      seen++;
      maxId = Math.max(maxId, msg.id);
      if (!info || known.has(ck + ':' + msg.id)) continue;
      const dir = `${folder}/${categoria(info.name, info.mime)}`;
      index.mkdirp(dir, true);
      const p = caminhoLivre(index, `${dir}/${nomeSeguro(info.name, 'file_' + msg.id)}`);
      const mtime = (msg.date || 0) * 1000 || Date.now();
      const tombAt = index.meta.tombstones?.[keyOf(p)] || 0;
      if (tombAt >= mtime) {
        known.add(ck + ':' + msg.id);
        continue;
      }
      const part = { msgId: msg.id, size: info.size, chat: c.ref };
      if (info.thumb) part.thumb = info.thumb;
      index.putFile(p, { size: info.size, parts: [part], mtime });
      known.add(ck + ':' + msg.id);
      added++;
      total++;
      if (progresso && added % 10 === 0) progresso({ chat: c.title, added, seen });
    }
    c.lastId = maxId;
    c.sinc = Date.now();
    index.changed();
    if (log) log(`Sync: ${c.title} -> ${added} new file(s).`);
  }
  return total;
}

export function migrarCategorias(index, log) {
  const targets = [];
  for (const n of index.nodes.values()) {
    if (n.type === 'dir' && RE_LEGACY_CATEGORY.test(n.path)) targets.push(n.path);
  }
  let moved = 0;
  for (const p of targets) {
    const m = p.match(RE_LEGACY_CATEGORY);
    const next = `${PASTA_RAIZ}/${m[1]}/${LEGACY_CATEGORIES[m[2]]}`;
    if (index.get(next)) continue;
    try {
      index.move(p, next);
      moved++;
    } catch (e) {
      if (log) log(`Category migration failed for ${p}:`, e.message);
    }
  }
  if (moved && log) log(`Category migration: ${moved} folder(s) renamed to English.`);
  return moved;
}

const signature = (n) => (!n ? null : n.type === 'dir' ? 'd' : JSON.stringify([n.size, n.parts, n.mtime]));

function mergeMeta(base, local, remote) {
  const out = { ...(remote || {}), ...(local || {}) };
  const cb = base?.sync?.chats || {};
  const cl = local?.sync?.chats || {};
  const cr = remote?.sync?.chats || {};
  const chats = {};
  for (const k of new Set([...Object.keys(cl), ...Object.keys(cr)])) {
    const l = cl[k];
    const r = cr[k];
    let picked = !l ? r : !r ? l : (l.at || 0) >= (r.at || 0) ? l : r;
    picked = { ...picked, lastId: Math.max(l?.lastId || 0, r?.lastId || 0, cb[k]?.lastId || 0) };
    chats[k] = picked;
  }
  out.sync = { ...(remote?.sync || {}), ...(local?.sync || {}), chats };

  if (local?.cifra || remote?.cifra) {
    out.cifra =
      (local?.cifra?.at || 0) >= (remote?.cifra?.at || 0)
        ? local?.cifra || remote.cifra
        : remote.cifra;
  }

  const byChannel = new Map();
  for (const side of [base?.pastas, remote?.pastas, local?.pastas]) {
    for (const e of Object.values(side || {})) {
      if (!e || !e.ref) continue;
      const id = String(e.ref.id);
      const cur = byChannel.get(id);
      const lastId = Math.max(cur?.lastId || 0, e.lastId || 0);
      byChannel.set(id, !cur || (e.at || 0) >= (cur.at || 0) ? { ...e, lastId } : { ...cur, lastId });
    }
  }
  const ids = new Set(
    [...Object.values(local?.pastas || {}), ...Object.values(remote?.pastas || {})]
      .filter((e) => e && e.ref)
      .map((e) => String(e.ref.id))
  );
  out.pastas = {};
  for (const id of ids) {
    const e = byChannel.get(id);
    out.pastas[keyOf(e.path)] = e;
  }
  return out;
}

const TOMBSTONE_TTL_MS = 30 * 24 * 3600 * 1000;

/** 3-way merge matching Tele2Drive desktop mesclarIndices(). */
export function mesclarIndices(base, local, remote) {
  const toMap = (j) => new Map((j?.nodes || []).filter((n) => n.path !== '/').map((n) => [keyOf(n.path), n]));
  const B = toMap(base);
  const L = toMap(local);
  const R = toMap(remote);
  const now = Date.now();
  const tl = local?.meta?.tombstones || {};
  const tr = remote?.meta?.tombstones || {};
  const tombstones = {};
  for (const k of new Set([...Object.keys(tl), ...Object.keys(tr)])) {
    const at = Math.max(Number(tl[k]) || 0, Number(tr[k]) || 0);
    if (at > 0 && !(at > 1e12 && now - at > TOMBSTONE_TTL_MS)) tombstones[k] = at;
  }
  const out = new Map();
  for (const k of new Set([...L.keys(), ...R.keys()])) {
    const b = B.get(k);
    const l = L.get(k);
    const r = R.get(k);
    const sb = signature(b);
    const sl = signature(l);
    const sr = signature(r);
    let picked = null;
    if (l && r) {
      picked = sl === sr ? l : sl === sb ? r : sr === sb ? l : (r.mtime || 0) > (l.mtime || 0) ? r : l;
    } else if (l) {
      picked = b && sl === sb ? null : l;
    } else {
      picked = b && sr === sb ? null : r;
    }
    const tombAt = tombstones[k] || 0;
    if (picked && tombAt) {
      const nodeTime = Math.max(Number(picked.mtime) || 0, Number(picked.ctime) || 0);
      if (tombAt >= nodeTime) picked = null;
      else delete tombstones[k];
    }
    if (picked) out.set(k, picked);
  }
  const meta = mergeMeta(base?.meta, local?.meta, remote?.meta);
  if (Object.keys(tombstones).length) meta.tombstones = tombstones;
  else delete meta.tombstones;
  const nodes = [...out.values()];
  let equal =
    nodes.length === R.size &&
    nodes.every((n) => signature(R.get(keyOf(n.path))) === signature(n));
  if (equal) {
    equal =
      JSON.stringify(meta.sync?.chats || {}) === JSON.stringify(remote?.meta?.sync?.chats || {}) &&
      JSON.stringify(meta.pastas || {}) === JSON.stringify(remote?.meta?.pastas || {}) &&
      JSON.stringify(meta.cifra || null) === JSON.stringify(remote?.meta?.cifra || null) &&
      JSON.stringify(meta.tombstones || {}) === JSON.stringify(remote?.meta?.tombstones || {});
  }
  return {
    json: {
      app: 'xerife-teledisco',
      version: 1,
      rev: Math.max(local?.rev || 0, remote?.rev || 0) + (equal ? 0 : 1),
      nodes,
      meta,
    },
    igualAoRemoto: equal,
  };
}

export async function reconciliarMensagensPrincipal(tg, index, log, deleteOrphans) {
  const items = [];
  for (const n of index.nodes.values()) {
    if (n.type !== 'file') continue;
    for (const pt of n.parts || []) {
      if (!pt.chat && Number.isInteger(pt.msgId)) items.push({ path: n.path, id: pt.msgId });
    }
  }
  if (!items.length) return 0;
  const missing = new Set();
  for (let a = 0; a < items.length; a += 100) {
    const batch = items.slice(a, a + 100);
    const exists = await tg.mensagensExistem(null, batch.map((x) => x.id));
    batch.forEach((x, j) => {
      if (!exists[j]) missing.add(x.path);
    });
  }
  let removed = 0;
  for (const p of missing) {
    if (!index.get(p)) continue;
    const rest = index.remove(p);
    removed++;
    if (deleteOrphans && rest.length > 1) await deleteOrphans(rest).catch(() => {});
  }
  if (removed && log) log(`Main channel: ${removed} file(s) deleted on Telegram removed from drive.`);
  return removed;
}
