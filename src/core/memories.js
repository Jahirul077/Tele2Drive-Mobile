// MeghSilo Memories — private shared photo & video group albums powered by Telegram Supergroups.
// Every member of a private Memory group can upload, view, download, and share original-quality media.
import { nomeSeguro } from './sync.js';

export class MemoriesManager {
  constructor(engine) {
    this.e = engine;
    this.activeId = null;
    this.itemsByGroup = new Map(); // groupId -> { items, memberCount, loadedAt }
    this.candidates = null; // existing Telegram groups for "Add Existing"
    this.loadingList = false;
    this.loadingItems = false;
    this.error = '';
  }

  _saved() {
    if (!Array.isArray(this.e.config.memories)) this.e.config.memories = [];
    return this.e.config.memories;
  }

  groups() {
    return this._saved().slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  }

  activeGroup() {
    if (!this.activeId) return null;
    return this._saved().find((g) => String(g.id) === String(this.activeId)) || null;
  }

  activeItems() {
    if (!this.activeId) return [];
    return this.itemsByGroup.get(String(this.activeId))?.items || [];
  }

  info() {
    const active = this.activeGroup();
    const cached = active ? this.itemsByGroup.get(String(active.id)) : null;
    return {
      groups: this.groups(),
      activeGroup: active,
      items: cached ? cached.items : [],
      memberCount: cached?.memberCount || active?.memberCount || 0,
      loadingList: this.loadingList,
      loadingItems: this.loadingItems,
      error: this.error,
    };
  }

  async _upsert(entry) {
    const list = this._saved();
    const idx = list.findIndex((g) => String(g.id) === String(entry.id));
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...entry };
    } else {
      list.unshift({
        id: String(entry.id),
        hash: String(entry.hash || ''),
        title: String(entry.title || 'Memory Album'),
        inviteLink: entry.inviteLink || '',
        memberCount: Number(entry.memberCount) || 0,
        lastCount: Number(entry.lastCount) || 0,
        addedAt: Date.now(),
      });
    }
    await this.e._saveConfig();
    this.e._emitNow();
    return this._saved().find((g) => String(g.id) === String(entry.id));
  }

  async refreshGroups() {
    if (!this.e.tg || this.loadingList) return this.groups();
    this.loadingList = true;
    this.error = '';
    this.e._emit();
    try {
      const found = await this.e.tg.listMemoryCandidates();
      // Auto-add any #meghsilo-memory-v1 group found on Telegram (including ones joined in Telegram app!)
      for (const g of found) {
        if (g.isMemory) {
          await this._upsert({
            id: g.ref.id,
            hash: g.ref.hash,
            title: g.title,
            memberCount: g.memberCount || 0,
          });
        } else {
          const existing = this._saved().find((x) => String(x.id) === String(g.ref.id));
          if (existing) {
            existing.title = g.title;
            if (g.memberCount) existing.memberCount = g.memberCount;
          }
        }
      }
      await this.e._saveConfig();
      this.candidates = found;
      return this.groups();
    } catch (err) {
      this.error = err.message || 'Could not load groups';
      return this.groups();
    } finally {
      this.loadingList = false;
      this.e._emitNow();
    }
  }

  async loadCandidates() {
    if (!this.e.tg) throw new Error('Connect to Telegram first.');
    this.candidates = await this.e.tg.listMemoryCandidates();
    return this.candidates;
  }

  async createGroup(title) {
    if (!this.e.tg) throw new Error('Connect to Telegram first.');
    const clean = String(title || '').trim();
    if (!clean) throw new Error('Enter a name for the memory album.');
    const created = await this.e.tg.createMemoryGroup(clean);
    const saved = await this._upsert({
      id: created.ref.id,
      hash: created.ref.hash,
      title: created.title,
      inviteLink: created.inviteLink || '',
      memberCount: 1,
      lastCount: 0,
      addedAt: Date.now(),
    });
    this.itemsByGroup.set(String(saved.id), { items: [], memberCount: 1, loadedAt: Date.now() });
    this.e.log(`Memory created: ${saved.title}`);
    await this.openGroup(saved.id);
    return saved;
  }

  async joinGroup(inviteLink) {
    if (!this.e.tg) throw new Error('Connect to Telegram first.');
    const joined = await this.e.tg.joinMemoryByInvite(inviteLink);
    const saved = await this._upsert({
      id: joined.ref.id,
      hash: joined.ref.hash,
      title: joined.title,
      inviteLink: String(inviteLink || '').trim(),
      memberCount: joined.memberCount || 0,
      addedAt: Date.now(),
    });
    this.e.log(`Joined Memory: ${saved.title}`);
    await this.openGroup(saved.id);
    return saved;
  }

  async addExistingGroup(candidate) {
    if (!candidate?.ref?.id) return null;
    const saved = await this._upsert({
      id: candidate.ref.id,
      hash: candidate.ref.hash || '',
      title: candidate.title,
      memberCount: candidate.memberCount || 0,
      addedAt: Date.now(),
    });
    await this.openGroup(saved.id);
    return saved;
  }

  async removeGroup(groupId) {
    const id = String(groupId);
    this.e.config.memories = this._saved().filter((g) => String(g.id) !== id);
    this.itemsByGroup.delete(id);
    if (String(this.activeId) === id) this.activeId = null;
    await this.e._saveConfig();
    this.e._emitNow();
  }

  closeGroup() {
    this.activeId = null;
    this.error = '';
    this.e.clearThumbQueue();
    this.e._emitNow();
  }

  async openGroup(groupId) {
    this.activeId = String(groupId);
    this.error = '';
    this.e._emitNow();
    await this.refreshItems(groupId);
  }

  async refreshItems(groupId = this.activeId) {
    const id = String(groupId || '');
    const group = this._saved().find((g) => String(g.id) === id);
    if (!group || !this.e.tg) return [];
    this.loadingItems = true;
    this.error = '';
    this.e._emitNow();
    try {
      const ref = { type: 'channel', id: group.id, hash: group.hash || '' };
      const { items, memberCount } = await this.e.tg.listMemoryMedia(ref, { limit: 160 });
      this.itemsByGroup.set(id, { items, memberCount, loadedAt: Date.now() });
      group.lastCount = items.length;
      if (memberCount > 0) group.memberCount = memberCount;
      await this.e._saveConfig();
      return items;
    } catch (err) {
      this.error = err.message || 'Could not load memory photos';
      return [];
    } finally {
      this.loadingItems = false;
      this.e._emitNow();
    }
  }

  async getInviteLink(groupId) {
    const group = this._saved().find((g) => String(g.id) === String(groupId));
    if (!group) throw new Error('Memory not found.');
    if (group.inviteLink) return group.inviteLink;
    if (!this.e.tg) throw new Error('Connect to Telegram first.');
    const ref = { type: 'channel', id: group.id, hash: group.hash || '' };
    const link = await this.e.tg.getMemoryInviteLink(ref);
    if (link) {
      group.inviteLink = link;
      await this.e._saveConfig();
      this.e._emit();
    }
    return link;
  }

  async uploadFiles(groupId, files) {
    const group = this._saved().find((g) => String(g.id) === String(groupId));
    if (!group) throw new Error('Memory not found.');
    if (!this.e.tg) throw new Error('Connect to Telegram first.');
    const ref = { type: 'channel', id: group.id, hash: group.hash || '' };
    const arr = [...(files || [])];
    if (!arr.length) return 0;

    let uploaded = 0;
    const myName = this.e.user?.name || 'You';
    for (const file of arr) {
      const safeName = nomeSeguro(file.name || `memory_${Date.now()}`);
      const txId = `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const tx = {
        id: txId,
        type: 'up',
        name: `${group.title}: ${safeName}`,
        done: 0,
        total: file.size || 0,
        status: 'active',
        cancellable: true,
        cancelled: false,
        cancelFn: () => { tx.cancelled = true; },
      };
      this.e.transfers.unshift(tx);
      if (this.e.transfers.length > 40) this.e.transfers.length = 40;
      this.e._emitNow();

      try {
        const res = await this.e.tg.uploadBlob({
          blob: file,
          fileName: safeName,
          remotePath: `/__memory__/${group.id}/${safeName}`,
          ref,
          encryptKey: null, // shared album must stay readable by all friends!
          onProgress: (done, total) => {
            tx.done = done;
            tx.total = total;
            this.e._emit();
          },
          isCancelled: () => tx.cancelled,
        });
        tx.status = 'done';
        tx.done = tx.total;
        tx.cancellable = false;
        uploaded++;

        const firstPart = res.parts?.[0];
        if (firstPart) {
          const item = {
            path: `/__memory__/${group.id}/${safeName}`,
            name: safeName,
            type: 'file',
            size: file.size,
            mtime: Date.now(),
            senderName: myName,
            msgId: firstPart.msgId,
            isMemory: true,
            groupId: String(group.id),
            parts: res.parts.map((pt) => ({ ...pt, chat: ref })),
          };
          const cache = this.itemsByGroup.get(String(group.id)) || { items: [], memberCount: group.memberCount || 0, loadedAt: Date.now() };
          cache.items = [item, ...cache.items];
          this.itemsByGroup.set(String(group.id), cache);
          group.lastCount = cache.items.length;
          await this.e._saveConfig();
        }
        this.e._emitNow();
      } catch (err) {
        tx.status = tx.cancelled ? 'cancelled' : 'error';
        tx.error = err.message;
        tx.cancellable = false;
        this.e._emitNow();
      }
    }
    return uploaded;
  }
}
