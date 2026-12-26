// Browser/Capacitor WebView GramJS MTProto client for MeghSilo Cloud Drive.
import bigInt from 'big-integer';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { computeCheck } from 'telegram/Password.js';
import { applyCTR, createEncryptor } from './crypto-vault.js';

export const CHANNEL_TITLE = 'MeghSilo';
export const CHANNEL_MARK = '#teledisco-v1';
export const MEMORY_MARK = '#meghsilo-memory-v1';
export const INDEX_FILE_NAME = 'teledisco-indice.json';
export const PART_LIMIT = 1900 * 1024 * 1024; // 1.9 GB split limit (matches desktop)

export function parseInviteHash(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const plus = s.match(/t\.me\/\+([A-Za-z0-9_-]+)/i);
  if (plus) return plus[1];
  const join = s.match(/t\.me\/joinchat\/([A-Za-z0-9_-]+)/i);
  if (join) return join[1];
  if (/^[A-Za-z0-9_-]{10,48}$/.test(s)) return s;
  return null;
}

const CHUNK = 512 * 1024; // 512 KiB download chunk (smooth progress on mobile networks)
const PARALLEL_DL = 3;
const UP_PARTE = 512 * 1024; // 512 KiB upload chunk (exact Telegram part size)
const UP_GRANDE = 10 * 1024 * 1024; // >10 MB uses SaveBigFilePart
const UP_PARALELO = 2; // safer concurrency on mobile WebSockets to avoid corrupt/dropped frames

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomFileId() {
  return bigInt.randBetween(bigInt(1), bigInt('9223372036854775807'));
}

function toBuffer(u8) {
  // Copy into a dedicated non-pooled ArrayBuffer (byteOffset === 0) so MTProto serialization
  // never reads a shifted slab offset or aliases memory across retries.
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return Buffer.from(copy.buffer, 0, copy.byteLength);
}

export class TelegramStorage {
  constructor({ apiId, apiHash, session, log }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 8,
      autoReconnect: true,
      useWSS: true,
      deviceModel: 'MeghSilo Mobile',
      appVersion: '0.8.3',
      systemVersion: 'Android',
    });
    this.client.setLogLevel('error');
    this.peer = null;
    this._msgCache = new Map();
    this._login = null;
    this.chave = null; // 32-byte Uint8Array master key when unlocked
  }

  sessionString() { return this.client.session.save(); }

  async connect() { await this.client.connect(); }

  async sessaoValida() {
    try {
      await this.client.invoke(new Api.updates.GetState());
      return true;
    } catch (e) {
      if (/AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(e.errorMessage || '')) {
        return false;
      }
      throw e;
    }
  }

  async me() {
    const u = await this.client.getMe();
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      username: u.username || '',
      phone: u.phone || '',
    };
  }

  // ---------- Login ----------
  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: r.phoneCodeHash };
    return { viaApp: r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Request the code first.');
    try {
      const r = await this.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: this._login.phone,
          phoneCodeHash: this._login.hash,
          phoneCode: String(code).trim(),
        })
      );
      if (r instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error('This number has no Telegram account. Create it in Telegram first.');
      }
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async qrLogin(onQr, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => {
      if (u instanceof Api.UpdateLoginToken) {
        scanned = true;
        if (wake) wake();
      }
    };
    this.client.addEventHandler(handler);
    const exportar = () =>
      this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const handle = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportar(); }
        catch (e) {
          if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
          throw e;
        }
        const t = await handle(r);
        if (t.done) return { needPassword: false };
        const tok = t.token;
        const url = 'tg://login?token=' + toBase64Url(new Uint8Array(tok.token));
        onQr(url, tok.expires * 1000);
        const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((res) => { wake = res; cancel.wake = res; setTimeout(res, ms); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await handle(await exportar());
            if (t2.done) return { needPassword: false };
          } catch (e) {
            if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
            throw e;
          }
        }
      }
      throw Object.assign(new Error('QR login cancelled'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout() {
    try { await this.client.invoke(new Api.auth.LogOut()); } catch {}
  }

  // ---------- Main private channel ----------
  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        await this.client.invoke(
          new Api.channels.GetChannels({
            id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })],
          })
        );
        return { ...saved, created: false };
      } catch (e) {
        this.log('Saved channel invalid, searching...', e.message);
        this.peer = null;
      }
    }
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          if ((full.fullChat.about || '').includes(CHANNEL_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
          }
        } catch {}
      }
    }
    const res = await this.client.invoke(
      new Api.channels.CreateChannel({
        title: CHANNEL_TITLE,
        about: `MeghSilo cloud storage. Do not delete the messages here. ${CHANNEL_MARK}`,
        broadcast: true,
      })
    );
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  // ---------- Streaming Upload (exact 512 KB parts, optional AES-256-CTR) ----------
  novoEnvio({ nome, tamanho, ref, cifrar, onProgress, isCancelled }) {
    const tg = this;
    const fileId = randomFileId();
    const enc = cifrar ? createEncryptor(cifrar) : null;
    const knownSize = Number.isFinite(tamanho) && tamanho > 0;
    const grande = knownSize ? tamanho > UP_GRANDE : false;
    const totalParts = knownSize ? Math.max(1, Math.ceil(tamanho / UP_PARTE)) : -1;
    let idx = 0;
    let received = 0;
    let sent = 0;
    let err = null;
    const pendingChunks = [];
    let pendingLen = 0;
    const inFlight = new Set();

    const takeExact = (count) => {
      const out = new Uint8Array(count);
      let pos = 0;
      while (pos < count) {
        const head = pendingChunks[0];
        const take = Math.min(head.length, count - pos);
        out.set(head.subarray(0, take), pos);
        pos += take;
        if (take === head.length) pendingChunks.shift();
        else pendingChunks[0] = head.subarray(take);
      }
      pendingLen -= count;
      return out;
    };

    const sendPart = (partIndex, bytesU8) => {
      const buf = toBuffer(bytesU8);
      const p = (async () => {
        for (let attempt = 0; ; attempt++) {
          if (isCancelled && isCancelled()) throw Object.assign(new Error('Upload cancelled'), { cancelled: true });
          try {
            const sender = await tg.client.getSender(tg.client.session.dcId);
            const ok = await sender.send(
              grande
                ? new Api.upload.SaveBigFilePart({ fileId, filePart: partIndex, fileTotalParts: totalParts, bytes: buf })
                : new Api.upload.SaveFilePart({ fileId, filePart: partIndex, bytes: buf })
            );
            if (ok === false) {
              throw new Error(`Telegram rejected upload part ${partIndex}`);
            }
            sent += buf.length;
            if (onProgress) onProgress(sent);
            return;
          } catch (e) {
            if (e.cancelled) throw e;
            if (e.seconds) {
              await new Promise((r) => setTimeout(r, Math.min(e.seconds, 60) * 1000));
              continue;
            }
            if (attempt < 6) {
              await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
              continue;
            }
            throw e;
          }
        }
      })();
      inFlight.add(p);
      p.catch((e) => { err = err || e; }).finally(() => inFlight.delete(p));
      return p;
    };

    const flush = async (finalFlush) => {
      while (pendingLen >= UP_PARTE || (finalFlush && pendingLen > 0)) {
        while (inFlight.size >= UP_PARALELO) await Promise.race(inFlight).catch(() => {});
        if (err) throw err;
        const sizeToSend = Math.min(UP_PARTE, pendingLen);
        const partBytes = takeExact(sizeToSend);
        sendPart(idx++, partBytes);
      }
    };

    return {
      async pushChunk(rawU8) {
        if (err) throw err;
        if (isCancelled && isCancelled()) throw Object.assign(new Error('Upload cancelled'), { cancelled: true });
        if (!rawU8 || !rawU8.length) return;
        const payload = enc ? enc.encrypt(rawU8) : new Uint8Array(rawU8);
        pendingChunks.push(payload);
        pendingLen += payload.length;
        received += payload.length;
        await flush(false);
      },
      async finish(caption) {
        await flush(true);
        await Promise.all([...inFlight]).catch(() => {});
        if (err) throw err;
        if (!received) throw new Error('Empty files cannot be uploaded to Telegram.');
        if (knownSize && received !== tamanho) {
          throw new Error(`Incomplete upload (${received} of ${tamanho} bytes). Refusing to save corrupted file.`);
        }
        if (grande && idx !== totalParts) {
          throw new Error(`Incomplete part count (${idx} of ${totalParts}).`);
        }
        const inputFile = grande
          ? new Api.InputFileBig({ id: fileId, parts: idx, name: nome })
          : new Api.InputFile({ id: fileId, parts: idx, name: nome, md5Checksum: '' });
        const target = ref ? tg._peerDe(ref) : tg.peer;
        const msg = await tg.client.sendFile(target, {
          file: inputFile,
          caption: (caption || '').slice(0, 1000),
          forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: nome })],
        });
        tg._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id, { msg, at: Date.now() });
        return enc ? { msgId: msg.id, size: received, cx: enc.iv } : { msgId: msg.id, size: received };
      },
    };
  }

  /** Uploads a Blob/File (auto-splits >1.9 GB into multiple parts). */
  async uploadBlob({ blob, fileName, remotePath, ref, encryptKey, onProgress, isCancelled }) {
    return this.uploadChunkedSource({
      totalSize: blob.size,
      fileName,
      remotePath,
      ref,
      encryptKey,
      onProgress,
      isCancelled,
      readChunk: async (offset, length) => {
        const ab = await blob.slice(offset, Math.min(offset + length, blob.size)).arrayBuffer();
        return new Uint8Array(ab);
      },
    });
  }

  /** Uploads from any random-access chunk reader (Blob or native Android ContentResolver). */
  async uploadChunkedSource({ totalSize, readChunk, fileName, remotePath, ref, encryptKey, onProgress, isCancelled }) {
    if (!totalSize || totalSize <= 0) throw new Error('Empty files cannot be uploaded to Telegram.');
    const numParts = Math.ceil(totalSize / PART_LIMIT);
    const parts = [];
    let uploadedBefore = 0;

    for (let pi = 0; pi < numParts; pi++) {
      const start = pi * PART_LIMIT;
      const end = Math.min(start + PART_LIMIT, totalSize);
      const partSize = end - start;
      const displayName = encryptKey
        ? `enc_${Date.now().toString(36)}_${pi}.bin`
        : numParts > 1
          ? `${fileName}.part${pi + 1}`
          : fileName;
      const caption = encryptKey
        ? `🔒 ${Math.random().toString(36).slice(2, 10)}`
        : numParts > 1
          ? `📁 ${remotePath} (parte ${pi + 1}/${numParts})`
          : `📁 ${remotePath}`;

      const uploader = this.novoEnvio({
        nome: displayName,
        tamanho: partSize,
        ref,
        cifrar: encryptKey || null,
        isCancelled,
        onProgress: (sentInPart) => {
          if (onProgress) onProgress(uploadedBefore + sentInPart, totalSize);
        },
      });

      for (let off = start; off < end; off += UP_PARTE) {
        if (isCancelled && isCancelled()) throw Object.assign(new Error('Upload cancelled'), { cancelled: true });
        const len = Math.min(UP_PARTE, end - off);
        const chunk = await readChunk(off, len);
        if (!chunk || !chunk.length) break;
        await uploader.pushChunk(chunk);
      }

      const res = await uploader.finish(caption);
      const partObj = { msgId: res.msgId, size: res.size };
      if (ref) {
        partObj.chat = ref;
        partObj.dono = true;
      }
      if (res.cx) partObj.cx = res.cx;
      parts.push(partObj);
      uploadedBefore += partSize;
    }

    return { size: totalSize, parts };
  }

  _decrypt(part, offset, bytes) {
    if (!part || typeof part !== 'object' || !part.cx) return bytes;
    if (!this.chave) {
      throw Object.assign(
        new Error('This file is encrypted. Enter the encryption password in Settings to open it.'),
        { code: 'EACCES' }
      );
    }
    return applyCTR(this.chave, part.cx, offset, bytes);
  }

  // ---------- Messages & Channels ----------
  async deleteMessages(ids, ref) {
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (!list.length) return;
    if (ref && ref.type !== 'channel') return;
    const channel = ref
      ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })
      : this.peer;
    const pre = ref ? `channel${ref.id}` : 'tdc';
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      await this.client.invoke(new Api.channels.DeleteMessages({ channel, id: slice }));
      slice.forEach((id) => this._msgCache.delete(pre + ':' + id));
    }
  }

  async createMemoryGroup(titulo) {
    const res = await this.client.invoke(
      new Api.channels.CreateChannel({
        title: String(titulo).slice(0, 128),
        about: `MeghSilo Memories shared album. Upload & download original photos and videos together. ${MEMORY_MARK}`,
        megagroup: true, // Supergroup so EVERY member can upload, not just admins!
      })
    );
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    const ref = { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
    let inviteLink = '';
    try {
      inviteLink = await this.getMemoryInviteLink(ref);
    } catch {}
    return { ref, title: ch.title, inviteLink, memberCount: 1 };
  }

  async getMemoryInviteLink(ref) {
    const peer = this._peerDe(ref);
    const res = await this.client.invoke(
      new Api.messages.ExportChatInvite({
        peer,
        title: 'MeghSilo Memory',
      })
    );
    return res?.link || '';
  }

  async joinMemoryByInvite(linkOrHash) {
    const hash = parseInviteHash(linkOrHash);
    if (!hash) throw new Error('Invalid Telegram invite link. Paste a t.me/+... link.');
    let chat = null;
    try {
      const res = await this.client.invoke(new Api.messages.ImportChatInvite({ hash }));
      chat = res.chats && res.chats[0];
    } catch (e) {
      if (e.errorMessage === 'USER_ALREADY_PARTICIPANT') {
        const chk = await this.client.invoke(new Api.messages.CheckChatInvite({ hash }));
        chat = chk?.chat;
      } else {
        throw new Error(e.errorMessage || e.message || 'Could not join group.');
      }
    }
    if (!chat) throw new Error('Could not resolve group from invite link.');
    const ref = chat instanceof Api.Channel
      ? { type: 'channel', id: chat.id.toString(), hash: chat.accessHash ? chat.accessHash.toString() : '' }
      : { type: 'chat', id: chat.id.toString(), hash: '' };
    return {
      ref,
      title: chat.title || 'Memory Album',
      memberCount: Number(chat.participantsCount) || 0,
    };
  }

  async listMemoryCandidates() {
    const mainId = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const out = [];
    for await (const d of this.client.iterDialogs({ limit: 300 })) {
      const ent = d.entity;
      if (!(ent instanceof Api.Channel)) continue;
      if (ent.id.toString() === mainId) continue;
      let isMemory = false;
      let memberCount = Number(ent.participantsCount) || 0;
      if (ent.megagroup || ent.creator) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          const about = full?.fullChat?.about || '';
          if (about.includes(MEMORY_MARK)) isMemory = true;
          if (full?.fullChat?.participantsCount) memberCount = Number(full.fullChat.participantsCount);
          if (about.includes(CHANNEL_MARK) || about.includes('#teledisco-pasta')) continue;
        } catch {}
      }
      out.push({
        ref: { type: 'channel', id: ent.id.toString(), hash: ent.accessHash ? ent.accessHash.toString() : '' },
        title: d.title || ent.title || 'Group',
        isMemory,
        isSupergroup: !!ent.megagroup,
        memberCount,
        kind: ent.megagroup ? 'group' : 'channel',
      });
    }
    return out;
  }

  async listMemoryMedia(ref, { limit = 160 } = {}) {
    const peer = this._peerDe(ref);
    let memberCount = 0;
    if (ref.type === 'channel') {
      try {
        const full = await this.client.invoke(
          new Api.channels.GetFullChannel({
            channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }),
          })
        );
        memberCount = Number(full?.fullChat?.participantsCount) || 0;
      } catch {}
    }
    const msgs = await this.client.getMessages(peer, { limit });
    const items = [];
    const seen = new Set();
    for (const msg of msgs || []) {
      if (!msg || !msg.media || seen.has(msg.id)) continue;
      const info = infoMidia(msg, { incluirCurtos: false });
      if (!info) continue;
      seen.add(msg.id);
      const s = msg.sender;
      const senderName = s
        ? ([s.firstName, s.lastName].filter(Boolean).join(' ') || s.title || s.username || 'Friend')
        : 'Friend';
      const part = {
        msgId: msg.id,
        size: info.size,
        chat: ref,
        ...(info.thumb ? { thumb: info.thumb } : {}),
      };
      this._msgCache.set(`${ref.type}${ref.id || ''}:${msg.id}`, { msg, at: Date.now() });
      items.push({
        path: `/__memory__/${ref.id}/${info.name}`,
        name: info.name,
        type: 'file',
        size: info.size,
        mtime: (msg.date || 0) * 1000,
        senderName,
        msgId: msg.id,
        mime: info.mime,
        isMemory: true,
        groupId: String(ref.id),
        parts: [part],
      });
    }
    return { items, memberCount };
  }

  async criarCanal(titulo) {
    const res = await this.client.invoke(
      new Api.channels.CreateChannel({
        title: String(titulo).slice(0, 128),
        about: 'MeghSilo folder. Whatever you send here shows up in the folder on your devices. #teledisco-pasta',
        broadcast: true,
      })
    );
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
  }

  async renomearCanal(ref, titulo) {
    await this.client.invoke(
      new Api.channels.EditTitle({
        channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }),
        title: String(titulo).slice(0, 128),
      })
    );
  }

  async mensagensExistem(ref, ids) {
    const msgs = await this.client.getMessages(this._peerDe(ref), { ids });
    return ids.map((_, i) => !!(msgs[i] && msgs[i].media && !(msgs[i] instanceof Api.MessageEmpty)));
  }

  async canalExiste(ref) {
    try {
      const r = await this.client.invoke(
        new Api.channels.GetChannels({
          id: [new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })],
        })
      );
      const c = r.chats && r.chats[0];
      return !!c && !(c instanceof Api.ChannelForbidden) && !c.left;
    } catch (e) {
      const m = e.errorMessage || '';
      if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/.test(m)) return false;
      return true;
    }
  }

  async meusCanais() {
    const mainId = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const list = [];
    for await (const d of this.client.iterDialogs({ limit: 1000 })) {
      const e = d.entity;
      if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
      if (e.id.toString() === mainId) continue;
      list.push({ id: e.id.toString(), hash: e.accessHash.toString(), title: e.title || 'Channel' });
    }
    return list;
  }

  async *varrerCanal(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerDe(ref), { minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: infoMidia(msg, { incluirCurtos: true }) };
    }
  }

  // ---------- Reading & Downloads ----------
  _peerDe(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Unknown chat type');
  }

  async _message(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msgId;
    const c = this._msgCache.get(ck);
    if (!fresh && c && Date.now() - c.at < 30 * 60 * 1000) return c.msg;
    const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Message ${msgId} not found (was it deleted on Telegram?)`), { code: 'ENOENT' });
    }
    this._msgCache.set(ck, { msg, at: Date.now() });
    return msg;
  }

  _location(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return {
        dcId: doc.dcId,
        loc: new Api.InputDocumentFileLocation({
          id: doc.id,
          accessHash: doc.accessHash,
          fileReference: doc.fileReference,
          thumbSize: '',
        }),
      };
    }
    const ph = msg.media.photo;
    const thumb = (typeof part === 'object' && part.thumb) || largestPhoto(ph).type;
    return {
      dcId: ph.dcId,
      loc: new Api.InputPhotoFileLocation({
        id: ph.id,
        accessHash: ph.accessHash,
        fileReference: ph.fileReference,
        thumbSize: thumb,
      }),
    };
  }

  /** Fetches a small Telegram server-side thumbnail (5-30 KB) for quick list/grid previews. */
  async getThumbnailBlob(part) {
    if (!part || part.cx) return null;
    try {
      const msg = await this._message(part, false);
      const media = msg?.media;
      if (!media) return null;
      let thumbLoc = null;
      let dcId = null;
      if (media.document && media.document.thumbs?.length) {
        const doc = media.document;
        const t = doc.thumbs.find((x) => x.type === 'm' || x.type === 's')
          || doc.thumbs.find((x) => x.type && !(x instanceof Api.PhotoStrippedSize));
        if (!t || !t.type) return null;
        dcId = doc.dcId;
        thumbLoc = new Api.InputDocumentFileLocation({
          id: doc.id,
          accessHash: doc.accessHash,
          fileReference: doc.fileReference,
          thumbSize: t.type,
        });
      } else if (media.photo && media.photo.sizes?.length) {
        const ph = media.photo;
        const t = ph.sizes.find((x) => x.type === 'm' || x.type === 's')
          || ph.sizes.find((x) => x.type && !(x instanceof Api.PhotoStrippedSize));
        if (!t || !t.type) return null;
        dcId = ph.dcId;
        thumbLoc = new Api.InputPhotoFileLocation({
          id: ph.id,
          accessHash: ph.accessHash,
          fileReference: ph.fileReference,
          thumbSize: t.type,
        });
      }
      if (!thumbLoc) return null;
      const sender = await this.client.getSender(dcId);
      const r = await this.client.invokeWithSender(
        new Api.upload.GetFile({
          location: thumbLoc,
          offset: bigInt(0),
          limit: 128 * 1024,
          precise: false,
          cdnSupported: false,
        }),
        sender
      );
      if (!r?.bytes || !r.bytes.length) return null;
      return new Blob([new Uint8Array(r.bytes)], { type: 'image/jpeg' });
    } catch {
      return null;
    }
  }

  async _getChunk(part, offset, state) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._message(part, attempt > 0 && state.refRefresh);
        const { dcId: dcDoc, loc } = this._location(msg, part);
        const dcId = state.dcId || dcDoc;
        const sender = await this.client.getSender(dcId);
        const r = await this.client.invokeWithSender(
          new Api.upload.GetFile({
            location: loc,
            offset: bigInt(offset),
            limit: CHUNK,
            precise: false,
            cdnSupported: false,
          }),
          sender
        );
        return new Uint8Array(r.bytes);
      } catch (e) {
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (e.seconds) { await new Promise((r) => setTimeout(r, Math.min(e.seconds, 30) * 1000)); continue; }
        if (attempt < 4) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error('Failed to download chunk');
  }

  /** Downloads all parts of a file node as a Blob (with decryption and progress). */
  async downloadNode(node, { mime, onProgress, isCancelled } = {}) {
    const parts = node.parts || [];
    const totalSize = node.size || parts.reduce((acc, p) => acc + (p.size || 0), 0);
    if (parts.some((p) => p && p.cx) && !this.chave) {
      throw Object.assign(
        new Error('This file is encrypted. Enter the encryption password in Settings to open it.'),
        { code: 'EACCES' }
      );
    }
    const chunks = [];
    let downloaded = 0;

    for (const part of parts) {
      const pSize = part.size || 0;
      const state = {};
      if (pSize > 0) {
        let partDownloaded = 0;
        const offsets = [];
        for (let o = 0; o < pSize; o += CHUNK) offsets.push(o);
        const pending = [];
        let next = 0;
        const launch = () => {
          while (pending.length < PARALLEL_DL && next < offsets.length) {
            const o = offsets[next++];
            pending.push({ o, p: this._getChunk(part, o, state) });
          }
        };
        launch();
        while (pending.length) {
          if (isCancelled && isCancelled()) throw Object.assign(new Error('Download cancelled'), { cancelled: true });
          const { o, p } = pending.shift();
          const raw = await p;
          const plain = this._decrypt(part, o, raw);
          chunks.push(plain);
          partDownloaded += plain.length;
          downloaded += plain.length;
          if (onProgress) onProgress(downloaded, totalSize);
          launch();
          if (raw.length < CHUNK) break;
        }
        if (partDownloaded < pSize && !part.thumb) {
          throw new Error(`Incomplete download (${partDownloaded} of ${pSize} bytes). Please retry.`);
        }
      } else {
        let o = 0;
        while (true) {
          if (isCancelled && isCancelled()) throw Object.assign(new Error('Download cancelled'), { cancelled: true });
          const raw = await this._getChunk(part, o, state);
          if (!raw.length) break;
          const plain = this._decrypt(part, o, raw);
          chunks.push(plain);
          downloaded += plain.length;
          if (onProgress) onProgress(downloaded, totalSize);
          if (raw.length < CHUNK) break;
          o += raw.length;
        }
      }
    }

    return new Blob(chunks, { type: mime || guessMime(node.path) });
  }

  // ---------- Chat sync ----------
  async listarConversas() {
    const mainId = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const list = [{ key: 'self', title: 'Saved Messages', kind: 'salvas', ref: { type: 'self' }, criador: true }];
    for await (const d of this.client.iterDialogs({ limit: 1000 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === mainId) continue;
        list.push({
          key: 'c' + e.id,
          title: e.title || 'Untitled',
          kind: e.megagroup ? 'grupo' : 'canal',
          ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() },
          criador: !!e.creator,
          admin: !!e.adminRights,
          privado: !e.username,
        });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        list.push({
          key: 'g' + e.id,
          title: e.title || 'Untitled',
          kind: 'grupo',
          ref: { type: 'chat', id: e.id.toString() },
          criador: !!e.creator,
          admin: !!e.adminRights,
          privado: true,
        });
      }
    }
    return list;
  }

  async *varrerMidia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this._peerDe(ref);
    const seen = new Set();
    const filters = [
      new Api.InputMessagesFilterPhotoVideo(),
      new Api.InputMessagesFilterDocument(),
      new Api.InputMessagesFilterMusic(),
    ];
    for (const filter of filters) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || seen.has(msg.id)) continue;
        seen.add(msg.id);
        yield { msg, info: infoMidia(msg) };
      }
    }
  }

  // ---------- Index Backup/Restore inside main channel ----------
  async backupIndex(json) {
    const bytes = new TextEncoder().encode(JSON.stringify(json));
    const uploader = this.novoEnvio({ nome: INDEX_FILE_NAME, tamanho: bytes.length });
    for (let o = 0; o < bytes.length; o += UP_PARTE) {
      await uploader.pushChunk(bytes.subarray(o, Math.min(o + UP_PARTE, bytes.length)));
    }
    const { msgId } = await uploader.finish(`${CHANNEL_MARK} index rev ${json.rev}`);
    try {
      await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true }));
    } catch {}
    return msgId;
  }

  async findLatestIndex(knownMsgId) {
    const pick = (msgs) => {
      let best = null;
      for (const m of msgs || []) {
        const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
        if (name !== INDEX_FILE_NAME) continue;
        if (!best || m.id > best.id) best = m;
      }
      return best;
    };
    let best = pick(await this.client.getMessages(this.peer, { limit: 30 }));
    if (!best) best = pick(await this.client.getMessages(this.peer, { limit: 30, search: INDEX_FILE_NAME }));
    if (!best) return null;
    if (knownMsgId && best.id <= knownMsgId) return { msgId: best.id, igual: true };
    const buf = await this.client.downloadMedia(best, {});
    const data = JSON.parse(new TextDecoder().decode(buf));
    return { msgId: best.id, data };
  }

  async disconnect() {
    try { await this.client.disconnect(); } catch {}
  }
}

function largestPhoto(ph) {
  let best = { type: 'x', size: 0 };
  for (const sz of ph.sizes || []) {
    if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) continue;
    const size = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
    if (sz.type && size >= best.size) best = { type: sz.type, size };
  }
  return best;
}

const EXT_MIME = {
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac',
  'audio/flac': '.flac', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'application/pdf': '.pdf', 'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk',
};

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', m4v: 'video/mp4', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', opus: 'audio/opus', aac: 'audio/aac',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', xml: 'text/xml', html: 'text/html', log: 'text/plain',
  zip: 'application/zip', apk: 'application/vnd.android.package-archive',
};

export function guessMime(path) {
  const dot = String(path || '').lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = path.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function dateStamp(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

export function infoMidia(msg, { incluirCurtos = false } = {}) {
  const m = msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = largestPhoto(m.photo);
    if (!f.size) return null;
    return { name: `foto_${dateStamp(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker)) return null;
  const animated = at(Api.DocumentAttributeAnimated);
  if (!incluirCurtos && animated) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (!incluirCurtos && audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (!incluirCurtos && video && video.roundMessage) return null;
  const mime = (doc.mimeType || '').split(';')[0].trim().toLowerCase();
  let name = at(Api.DocumentAttributeFilename)?.fileName;
  if (!name && audio && (audio.performer || audio.title)) {
    name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  }
  if (!name) {
    name = `${video ? 'video' : animated ? 'gif' : audio ? 'audio' : 'file'}_${dateStamp(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  }
  return { name, size: Number(doc.size), mime };
}

export async function validateApiKey(apiId, apiHash) {
  const id = Number(String(apiId || '').trim());
  const hash = String(apiHash || '').trim().toLowerCase();
  if (!Number.isInteger(id) || id <= 0) throw new Error('api_id must be a number.');
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hexadecimal characters (0-9, a-f).');
  const c = new TelegramClient(new StringSession(''), id, hash, {
    connectionRetries: 1,
    autoReconnect: false,
    useWSS: true,
    deviceModel: 'MeghSilo Mobile',
    appVersion: '0.8.3',
    systemVersion: 'Android',
  });
  c.setLogLevel('error');
  try {
    await c.connect();
    await c.invoke(new Api.auth.ExportLoginToken({ apiId: id, apiHash: hash, exceptIds: [] }));
    return true;
  } catch (e) {
    const m = String((e && (e.errorMessage || e.message)) || e);
    if (/API_ID/i.test(m)) throw new Error('Telegram refused this app key (API_ID_INVALID). Check api_id and api_hash at my.telegram.org.');
    if (/FLOOD/i.test(m)) throw new Error('Telegram asked to wait a bit. Try again in a few minutes.');
    throw new Error('Could not reach Telegram to check the key: ' + m);
  } finally {
    try { await c.disconnect(); } catch {}
  }
}
