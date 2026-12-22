// library.js — IndexedDB persistence: track files, playlists, settings.
//
// Layout (db "kdt-player" v1):
//   files    {id, name, stem, kind:'kdt'|'ambient', kdt:Blob|null, vab:Blob,
//             info, addedAt}            — one record per dropped FILE PAIR
//   playlists {id, name, items:[fileId]} — playlists reference files; a file
//                                          is DELETED once no playlist
//                                          references it (user rule: "delete
//                                          once removed from playlist")
//   meta     {key:'state', ...}          — UI settings + last playlist/track
//
// `stem` is captured at add time (the ORIGINAL filename stem, uppercased) —
// renaming a track must NOT change its layer mapping, so the game layer set
// is derived from `stem`, never from the display `name`.

import { lookupAmbient } from './core/ambient.js';
import { VabHdr } from './core/libsd.js';

export class Library {
  constructor() {
    this.db = null;
    this.files = new Map();      // id -> record (with Blobs)
    this.playlists = [];         // [{id, name, items:[id]}]
    this.meta = {};
    this._bytes = new Map();     // id -> {kdt:Uint8Array|null, vab:Uint8Array}
  }

  async open() {
    this.db = await new Promise((res, rej) => {
      const req = indexedDB.open('kdt-player', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('playlists')) db.createObjectStore('playlists', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    await this._reload();
    return this;
  }

  _tx(store, mode = 'readonly') {
    return this.db.transaction(store, mode).objectStore(store);
  }
  _req(r) {
    return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  }

  async _reload() {
    this.files.clear();
    for (const rec of await this._req(this._tx('files').getAll())) this.files.set(rec.id, rec);
    this.playlists = (await this._req(this._tx('playlists').getAll()))
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    this.meta = {};
    for (const m of await this._req(this._tx('meta').getAll())) this.meta[m.key] = m.value;
    if (!this.playlists.length) {
      await this.createPlaylist('Playlist 1', { silent: true });
    }
  }

  // ---- files ----
  _id() { return (crypto.randomUUID ? crypto.randomUUID() : 'id' + Date.now() + Math.random()).replace(/-/g, '').slice(0, 20); }

  /** In-memory byte cache (the engine gets Uint8Arrays). */
  async hydrate(id) {
    if (this._bytes.has(id)) return this._bytes.get(id);
    const rec = this.files.get(id);
    if (!rec) return null;
    const kdt = rec.kdt ? new Uint8Array(await rec.kdt.arrayBuffer()) : null;
    const vab = new Uint8Array(await rec.vab.arrayBuffer());
    const out = { kdt, vab };
    this._bytes.set(id, out);
    return out;
  }

  static kdtInfo(bytes) {
    if (!bytes) return { magic: '', size: 0, tickdiv: 0, tracks: 0 };
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic === 'KDT1' || magic === 'KDT ') {
      return { magic, size: dv.getUint32(4, true), tickdiv: dv.getUint32(8, true), tracks: dv.getUint32(12, true) };
    }
    return { magic, size: bytes.length, tickdiv: 0, tracks: 0 };
  }

  /** One add path for dropped/selected files. Returns {added, rejects}. */
  async addFiles(fileList) {
    const files = [...fileList];
    const rejects = [];
    const kdts = [], vabs = [];
    for (const f of files) {
      const upper = f.name.toUpperCase();
      if (upper.endsWith('.KDT')) kdts.push(f);
      else if (upper.endsWith('.VAB') || upper.endsWith('.VH') || upper.endsWith('.VB')) vabs.push(f);
      else rejects.push(`${f.name}: not a KDT/VAB file`);
    }
    // split banks (.VH + .VB with matching stems) → one .VAB
    for (let i = vabs.length - 1; i >= 0; i--) {
      const f = vabs[i];
      if (!f.name.toUpperCase().endsWith('.VH')) continue;
      const base = f.name.replace(/\.[^.]+$/, '').toUpperCase();
      const j = vabs.findIndex(x => x !== f && x.name.toUpperCase().endsWith('.VB') &&
        x.name.replace(/\.[^.]+$/, '').toUpperCase() === base);
      if (j >= 0) {
        const vb = vabs[j];
        vabs.splice(Math.max(i, j), 1);
        vabs.splice(Math.min(i, j), 1);
        vabs.push({ name: base + '.VAB', _concat: [f, vb] });
      }
    }
    // pair by stem; leftovers pair in drop order; lone VABs join as ambient
    const items = [];
    const used = new Set();
    for (const k of kdts) {
      const base = k.name.replace(/\.[^.]+$/, '').toUpperCase();
      let v = vabs.find(x => !used.has(x) && x.name.replace(/\.[^.]+$/, '').toUpperCase() === base);
      if (v) used.add(v);
      items.push({ kdt: k, vab: v });
    }
    const leftover = vabs.filter(x => !used.has(x));
    for (const it of items) if (!it.vab && leftover.length) it.vab = leftover.shift();
    for (const v of leftover) items.push({ kdt: null, vab: v });

    const added = [];
    for (const it of items) {
      const vabBytes = it.vab ? await this._read(it.vab) : null;
      const kdtBytes = it.kdt ? await this._read(it.kdt) : null;
      const vabName = it.vab ? it.vab.name : '';
      const stem = (it.kdt ? it.kdt.name : vabName).replace(/\.[^.]+$/, '').toUpperCase();
      const amb = it.vab && !it.kdt ? lookupAmbient(vabName) : null;

      // a .KDT item WITHOUT a .VAB must be rejected here (the old guard
      // `!kdtBytes && !amb` could never fire for KDT items — _read always
      // returns bytes, so lone valid KDTs slipped through as tracks with a
      // null VAB that throw on play; agent B finding, e2e R2)
      if (it.kdt && !it.vab) {
        rejects.push(`${it.kdt.name}: need a .KDT + .VAB pair`);
        continue;
      }
      if (!kdtBytes && !amb) {
        rejects.push(it.kdt ? 'need a .KDT + .VAB pair' : `${vabName}: needs a .KDT (not a known ambient bank)`);
        continue;
      }
      // KDT validation (same rules as the engine's SdSeqOpen)
      if (kdtBytes) {
        const m = String.fromCharCode(kdtBytes[0], kdtBytes[1], kdtBytes[2], kdtBytes[3]);
        if (m !== 'KDT1' && m !== 'KDT ') { rejects.push(`${it.kdt.name}: not a KDT file`); continue; }
        if (kdtBytes.length < 0x10) { rejects.push(`${it.kdt.name}: KDT too small`); continue; }
        const tracks = new DataView(kdtBytes.buffer, kdtBytes.byteOffset).getUint32(12, true);
        if (tracks > 32) { rejects.push(`${it.kdt.name}: invalid track count ${tracks}`); continue; }
      }
      if (vabBytes) {
        if (vabBytes[0] !== 0x70) { rejects.push(`${vabName}: not a VAB file`); continue; }
        const vh = VabHdr.read(vabBytes, 0);
        const vhSize = 0xA20 + vh.ps * 0x200;
        if (vabBytes.length < vhSize + 16) { rejects.push(`${vabName}: VAB body missing`); continue; }
      }
      const rec = {
        id: this._id(),
        name: it.kdt ? it.kdt.name.replace(/\.[^.]+$/, '') : vabName.replace(/\.[^.]+$/, ''),
        stem,
        kind: kdtBytes ? 'kdt' : 'ambient',
        kdt: kdtBytes ? new Blob([kdtBytes]) : null,
        vab: vabBytes ? new Blob([vabBytes]) : null,
        info: Library.kdtInfo(kdtBytes),
        ambient: amb || null,
        addedAt: Date.now(),
      };
      this._bytes.set(rec.id, { kdt: kdtBytes, vab: vabBytes });
      this.files.set(rec.id, rec);
      await this._req(this._tx('files', 'readwrite').put(rec));
      added.push(rec);
    }
    if (added.length) {
      const pl = this.currentPlaylist();
      if (pl) { pl.items.push(...added.map(a => a.id)); await this._savePlaylist(pl); }
    }
    return { added, rejects };
  }

  async _read(f) {
    if (f._concat) {
      const a = new Uint8Array(await f._concat[0].arrayBuffer());
      const b = new Uint8Array(await f._concat[1].arrayBuffer());
      const out = new Uint8Array(a.length + b.length);
      out.set(a); out.set(b, a.length);
      return out;
    }
    return new Uint8Array(await f.arrayBuffer());
  }

  renameTrack(id, name) {
    const rec = this.files.get(id);
    if (!rec) return;
    rec.name = String(name).slice(0, 120) || rec.name;
    return this._req(this._tx('files', 'readwrite').put(rec));
  }

  /** Remove from the given playlist; delete the file once unreferenced. */
  async removeTrack(playlistId, fileId) {
    const pl = this.playlists.find(p => p.id === playlistId);
    if (!pl) return { deletedFile: false };
    const i = pl.items.indexOf(fileId);
    if (i >= 0) pl.items.splice(i, 1);
    await this._savePlaylist(pl);
    let deletedFile = false;
    if (!this.playlists.some(p => p.items.includes(fileId))) {
      this.files.delete(fileId);
      this._bytes.delete(fileId);
      await this._req(this._tx('files', 'readwrite').delete(fileId));
      deletedFile = true;
    }
    return { deletedFile };
  }

  async moveTrack(playlistId, fromId, toId) {
    const pl = this.playlists.find(p => p.id === playlistId);
    if (!pl) return;
    const from = pl.items.indexOf(fromId), to = pl.items.indexOf(toId);
    if (from < 0 || to < 0 || from === to) return;
    const [m] = pl.items.splice(from, 1);
    pl.items.splice(to, 0, m);
    await this._savePlaylist(pl);
  }

  // ---- playlists ----
  currentPlaylist() { return this.playlists.find(p => p.id === this.meta.state?.currentPlaylistId) || this.playlists[0]; }

  async createPlaylist(name, { silent } = {}) {
    const pl = { id: this._id(), name: name || `Playlist ${this.playlists.length + 1}`, items: [], order: this.playlists.length };
    this.playlists.push(pl);
    await this._savePlaylist(pl);
    if (!silent) this.persistMeta();
    return pl;
  }

  renamePlaylist(id, name) {
    const pl = this.playlists.find(p => p.id === id);
    if (!pl) return;
    pl.name = String(name).slice(0, 120) || pl.name;
    return this._savePlaylist(pl);
  }

  async deletePlaylist(id) {
    if (this.playlists.length <= 1) return false;
    const i = this.playlists.findIndex(p => p.id === id);
    if (i < 0) return false;
    const [pl] = this.playlists.splice(i, 1);
    await this._req(this._tx('playlists', 'readwrite').delete(id));
    // delete files that were referenced only by it
    for (const fid of pl.items) {
      if (!this.playlists.some(p => p.items.includes(fid))) {
        this.files.delete(fid);
        this._bytes.delete(fid);
        await this._req(this._tx('files', 'readwrite').delete(fid));
      }
    }
    this.persistMeta();
    return true;
  }

  _savePlaylist(pl) {
    pl.order = this.playlists.indexOf(pl);
    return this._req(this._tx('playlists', 'readwrite').put(pl));
  }

  async persistMeta() {
    if (!this.meta.state) this.meta.state = {};
    this.meta.state.currentPlaylistId = this.currentPlaylist()?.id;
    this._metaSave = this._metaSave || 0;
    this._metaSave++;
    const seq = this._metaSave;
    await this._req(this._tx('meta', 'readwrite').put({ key: 'state', value: this.meta.state }));
    if (seq === this._metaSave && this.onMetaSaved) this.onMetaSaved();
  }

  setMeta(k, v) {
    if (!this.meta.state) this.meta.state = {};
    if (this.meta.state[k] === v) return;
    this.meta.state[k] = v;
    this.persistMeta();
  }

  getMeta(k, dflt) {
    return this.meta.state && this.meta.state[k] !== undefined ? this.meta.state[k] : dflt;
  }
}
