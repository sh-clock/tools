// storage.js — IndexedDB persistence: file banks + playlists.
//
// Track FILES (small binary KDT/VAB blobs) live in the 'banks' store,
// content-addressed by a 16-hex-char hash: two FNV-1a 32-bit passes (one
// over kind:name:byteLength, one over the bytes) — identical (kind, name,
// bytes) dedups to a single bank id. Playlists reference banks by id; on
// every playlist mutation (setItems / delete) banks referenced by NO
// remaining playlist are garbage-collected in the same transaction
// (delete-on-remove: a track gone from every playlist loses its files).
//
// DB 'kdt-player' v1:
//   banks     {id (auto), hash (unique index), name, kind: 'kdt'|'vab',
//              size, bytes: ArrayBuffer}
//   playlists {id (auto), name, items: [{kdtBankId: number|null,
//              vabBankId: number|null, name: string}]}
//   kv        {key, value} — 'activePlaylistId' (number|null)

const DB_NAME = 'kdt-player';
const DB_VERSION = 1;
const KV_ACTIVE = 'activePlaylistId';
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

let _db = null;       // shared IDBDatabase (one connection for the page)
let _opening = null;  // in-flight open promise (retried after failures)

// ---------------------------------------------------------------- internal

/** Wrap an IDBRequest in a promise. */
function idb(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => {
      const e = r.error;
      reject(e instanceof Error ? e
        : new Error('IndexedDB request failed: ' + (e && e.message ? e.message : String(e))));
    };
  });
}

/** Resolve when the transaction commits; reject when it errors or aborts. */
function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

/** Resolve when the transaction settles (commits OR aborts); reject only on
 *  a real error. Used where an abort is intentional. */
function txSettled(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('transaction failed'));
  });
}

/** Abort `tx` (discarding its writes), wait for the abort to settle, then
 *  throw `err`. The settle wait matters: a transaction that is still running
 *  keeps the shared connection open and would block storageWipe's
 *  deleteDatabase with a spurious "blocked". */
async function abortAndThrow(tx, err) {
  const settled = txSettled(tx);
  let aborting = true;
  try { tx.abort(); } catch (e) { aborting = false; }   // already finished
  if (aborting) await settled;
  throw err;
}

function errMsg(op, e) {
  return new Error('storage.js: ' + op + ' failed: ' +
    (e && e.message ? e.message : String(e)));
}

/** Open (or create at v1) the database. Descriptive rejection on failure. */
function openDb() {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(errMsg('open', e));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('banks')) {
        const banks = db.createObjectStore('banks', {keyPath: 'id', autoIncrement: true});
        banks.createIndex('hash', 'hash', {unique: true});
      }
      if (!db.objectStoreNames.contains('playlists'))
        db.createObjectStore('playlists', {keyPath: 'id', autoIncrement: true});
      if (!db.objectStoreNames.contains('kv'))
        db.createObjectStore('kv', {keyPath: 'key'});
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {        // another tab upgrades: let go
        db.close();
        if (_db === db) { _db = null; _opening = null; }
      };
      resolve(db);
    };
    req.onerror = () => reject(errMsg('open', req.error));
    req.onblocked = () => reject(new Error('storage.js: open of "' + DB_NAME + '" v' +
      DB_VERSION + ' is blocked by a connection in another tab'));
  });
}

/** Shared connection (opens on first use; retried after a failed open). */
function ensureDb() {
  if (_db) return Promise.resolve(_db);
  if (typeof globalThis.indexedDB === 'undefined' || globalThis.indexedDB === null)
    return Promise.reject(new Error('storage.js: IndexedDB is not available in this browser'));
  if (!_opening) {
    _opening = openDb().then(
      (db) => { _db = db; return db; },
      (err) => { _opening = null; throw err; });
  }
  return _opening;
}

/** FNV-1a 32-bit over a string's code units. */
function fnv1aStr(s) {
  let h = FNV_OFFSET;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME);
  }
  return h >>> 0;
}

/** FNV-1a 32-bit over bytes. */
function fnv1aBytes(u8) {
  let h = FNV_OFFSET;
  for (let i = 0; i < u8.length; i++) {
    h ^= u8[i];
    h = Math.imul(h, FNV_PRIME);
  }
  return h >>> 0;
}

/** Bank content hash: two FNV-1a passes (identity string + bytes) as hex. */
function bankHash(name, kind, buf) {
  const h1 = fnv1aStr(kind + ':' + name + ':' + buf.byteLength);
  const h2 = fnv1aBytes(new Uint8Array(buf));
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** ArrayBuffer | Uint8Array -> compact ArrayBuffer. A view that does not
 *  cover its whole buffer is COPIED, so the store never pins the outer
 *  buffer's megabytes. */
function toCompactArrayBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes;
  if (bytes instanceof Uint8Array) {
    if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
      return bytes.buffer;
    return bytes.slice().buffer;   // fresh buffer with just the view region
  }
  throw new Error('storage.js: bytes must be an ArrayBuffer or Uint8Array');
}

function isBankRef(v) {
  return v === null || (typeof v === 'number' && Number.isFinite(v));
}

/** Validate + copy playlist items for storage. Throws a descriptive Error
 *  on the first bad item. */
function normalizeItems(items) {
  if (!Array.isArray(items))
    throw new Error('storage.js: playlistSetItems: items must be an array');
  return items.map((it, i) => {
    const w = 'items[' + i + ']';
    if (!it || typeof it !== 'object')
      throw new Error('storage.js: playlistSetItems: ' + w + ' must be an object');
    if (typeof it.name !== 'string')
      throw new Error('storage.js: playlistSetItems: ' + w + '.name must be a string');
    if (!isBankRef(it.kdtBankId))
      throw new Error('storage.js: playlistSetItems: ' + w + '.kdtBankId must be a number or null');
    if (!isBankRef(it.vabBankId))
      throw new Error('storage.js: playlistSetItems: ' + w + '.vabBankId must be a number or null');
    return {kdtBankId: it.kdtBankId, vabBankId: it.vabBankId, name: it.name};
  });
}

/** Inside `tx` (scope must include 'playlists' + 'banks'): delete every bank
 *  referenced by no remaining playlist. Callers await txDone afterwards. */
async function gcUnreferencedBanks(tx) {
  const playlists = await idb(tx.objectStore('playlists').getAll());
  const referenced = new Set();
  for (const pl of playlists)
    for (const it of (pl.items || [])) {
      if (typeof it.kdtBankId === 'number') referenced.add(it.kdtBankId);
      if (typeof it.vabBankId === 'number') referenced.add(it.vabBankId);
    }
  const ids = await idb(tx.objectStore('banks').getAllKeys());
  const banks = tx.objectStore('banks');
  for (const id of ids)
    if (!referenced.has(id)) banks.delete(id);
}

// ---------------------------------------------------------------- public API

/** Open/upgrade the database. Idempotent (later calls are no-ops once the
 *  shared connection is open); stores nothing. Rejects with a descriptive
 *  Error when IndexedDB is missing or the open fails. */
export async function storageInit() {
  await ensureDb();
}

/** Synchronous feature check: true when IndexedDB exists in this browser. */
export function storageAvailable() {
  return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
}

/** Store a file bank; returns its id. Identical (name, kind, bytes) dedups
 *  to the existing bank id. `bytes`: ArrayBuffer or Uint8Array (a partial
 *  view is copied to a compact ArrayBuffer first). */
export async function bankPut(name, kind, bytes) {
  if (typeof name !== 'string')
    throw new Error('storage.js: bankPut: name must be a string');
  if (kind !== 'kdt' && kind !== 'vab')
    throw new Error("storage.js: bankPut: kind must be 'kdt' or 'vab'");
  const buf = toCompactArrayBuffer(bytes);
  const db = await ensureDb();
  const hash = bankHash(name, kind, buf);
  const tx = db.transaction('banks', 'readwrite');
  const store = tx.objectStore('banks');
  const existingId = await idb(store.index('hash').getKey(hash));
  if (existingId !== undefined) {          // content already stored — dedup
    await txDone(tx);                      // settle the (write-less) tx
    return existingId;
  }
  const id = await idb(store.add({hash, name, kind, size: buf.byteLength, bytes: buf}));
  await txDone(tx);
  return id;
}

/** Fetch one bank: {name, kind, bytes: Uint8Array} or null when unknown. */
export async function bankGet(id) {
  const db = await ensureDb();
  const tx = db.transaction('banks', 'readonly');
  const rec = await idb(tx.objectStore('banks').get(id));
  await txDone(tx);
  if (!rec) return null;
  return {name: rec.name, kind: rec.kind, bytes: new Uint8Array(rec.bytes)};
}

/** All banks as [{id, name, kind, size}] (no bytes), sorted by id. */
export async function bankList() {
  const db = await ensureDb();
  const tx = db.transaction('banks', 'readonly');
  const recs = await idb(tx.objectStore('banks').getAll());
  await txDone(tx);
  return recs
    .map((r) => ({id: r.id, name: r.name, kind: r.kind, size: r.size}))
    .sort((a, b) => a.id - b.id);
}

/** Create an empty playlist; returns its id. */
export async function playlistCreate(name) {
  if (typeof name !== 'string')
    throw new Error('storage.js: playlistCreate: name must be a string');
  const db = await ensureDb();
  const tx = db.transaction('playlists', 'readwrite');
  const id = await idb(tx.objectStore('playlists').add({name, items: []}));
  await txDone(tx);
  return id;
}

/** Fetch one playlist: {id, name, items} or null when unknown. */
export async function playlistGet(id) {
  const db = await ensureDb();
  const tx = db.transaction('playlists', 'readonly');
  const rec = await idb(tx.objectStore('playlists').get(id));
  await txDone(tx);
  if (!rec) return null;
  return {
    id: rec.id,
    name: rec.name,
    items: (rec.items || []).map((it) => ({
      kdtBankId: it.kdtBankId, vabBankId: it.vabBankId, name: it.name})),
  };
}

/** All playlists as [{id, name, itemCount}], sorted by name (ties: id). */
export async function playlistList() {
  const db = await ensureDb();
  const tx = db.transaction('playlists', 'readonly');
  const recs = await idb(tx.objectStore('playlists').getAll());
  await txDone(tx);
  return recs
    .map((r) => ({id: r.id, name: r.name, itemCount: (r.items || []).length}))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id));
}

/** Rename a playlist. Throws when `id` is unknown. */
export async function playlistRename(id, name) {
  if (typeof name !== 'string')
    throw new Error('storage.js: playlistRename: name must be a string');
  const db = await ensureDb();
  const tx = db.transaction('playlists', 'readwrite');
  const store = tx.objectStore('playlists');
  const rec = await idb(store.get(id));
  if (!rec)
    await abortAndThrow(tx, new Error('storage.js: playlistRename: no playlist with id ' + id));
  rec.name = name;
  await idb(store.put(rec));
  await txDone(tx);
}

/** Delete a playlist (no-op when `id` is unknown). Banks left unreferenced
 *  by any playlist are garbage-collected; the active-playlist id is cleared
 *  when it pointed at the deleted playlist. */
export async function playlistDelete(id) {
  const db = await ensureDb();
  const tx = db.transaction(['playlists', 'banks', 'kv'], 'readwrite');
  await idb(tx.objectStore('playlists').delete(id));
  const kvRec = await idb(tx.objectStore('kv').get(KV_ACTIVE));
  if (kvRec && kvRec.value === id) {
    kvRec.value = null;
    tx.objectStore('kv').put(kvRec);
  }
  await gcUnreferencedBanks(tx);
  await txDone(tx);
}

/** Replace a playlist's whole item list (validated: each item has
 *  kdtBankId/vabBankId number-or-null and a string name), then
 *  garbage-collect banks unreferenced by any playlist. Throws on invalid
 *  items or an unknown playlist id. */
export async function playlistSetItems(id, items) {
  const clean = normalizeItems(items);
  const db = await ensureDb();
  const tx = db.transaction(['playlists', 'banks'], 'readwrite');
  const store = tx.objectStore('playlists');
  const rec = await idb(store.get(id));
  if (!rec)
    await abortAndThrow(tx, new Error('storage.js: playlistSetItems: no playlist with id ' + id));
  rec.items = clean;
  await idb(store.put(rec));
  await gcUnreferencedBanks(tx);
  await txDone(tx);
}

/** The persisted active-playlist id (number) or null. */
export async function getActivePlaylistId() {
  const db = await ensureDb();
  const tx = db.transaction('kv', 'readonly');
  const rec = await idb(tx.objectStore('kv').get(KV_ACTIVE));
  await txDone(tx);
  const v = rec ? rec.value : null;
  return typeof v === 'number' ? v : null;
}

/** Persist the active-playlist id (null allowed). */
export async function setActivePlaylistId(id) {
  if (id !== null && typeof id !== 'number')
    throw new Error('storage.js: setActivePlaylistId: id must be a number or null');
  const db = await ensureDb();
  const tx = db.transaction('kv', 'readwrite');
  await idb(tx.objectStore('kv').put({key: KV_ACTIVE, value: id}));
  await txDone(tx);
}

/** Best-effort navigator.storage.estimate() -> {usage, quota}; zeros when
 *  unavailable. */
export async function storageEstimate() {
  try {
    const st = typeof navigator !== 'undefined' ? navigator.storage : null;
    if (st && typeof st.estimate === 'function') {
      const est = await st.estimate();
      return {usage: est.usage || 0, quota: est.quota || 0};
    }
  } catch (e) { /* best effort — fall through to zeros */ }
  return {usage: 0, quota: 0};
}

/** Delete the whole database (tests / factory reset). The shared connection
 *  is closed first; the next call (or storageInit) reopens an empty DB. */
export async function storageWipe() {
  if (_opening) {
    try { await _opening; } catch (e) { /* failed open — nothing to close */ }
  }
  if (_db) {
    const db = _db;
    _db = null;
    _opening = null;
    db.close();
  }
  if (typeof globalThis.indexedDB === 'undefined' || globalThis.indexedDB === null)
    return;                                // nothing to wipe
  await new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(errMsg('deleteDatabase', req.error));
    // 'blocked' = some connection has not closed yet (ours with a tx that is
    // still settling, or a real other tab). The delete still completes once
    // it closes, so keep waiting rather than fail spuriously.
    req.onblocked = () => {};
  });
}
