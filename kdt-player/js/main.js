// main.js — KDT Player application: dropzone, playlists, transport, exports, viz.
//
// Playback (streaming): every track plays through a StreamingRenderer
// (js/core/streaming.js) — progressive, snapshot-seekable, cached per
// settings (LRU). Playback starts after the first 2 s chunk (~100 ms) and the
// renderer stays ahead of the playhead; seeks are instant within rendered
// audio and fill-on-demand beyond it. KDT loop-ON (repeat-one) renders past
// the loop point — the seamless in-game loop. Standalone VAB tracks (no KDT)
// play through the game's ambient path (js/core/vabplay.js).
//
// Persistence (js/storage.js): files are stored in IndexedDB banks; playlists
// reference them; removing a track from every playlist deletes its files.

import { StreamingRenderer, CHUNK_SECONDS } from './core/streaming.js';
import { BufferPlayer } from './audio/player.js';
import { LayerConfig, detectSongSet, SONG_LAYER_CHANNELS } from './core/layers.js';
import { VabHdr } from './core/libsd.js';
import { vabKeyOnPlan } from './core/vabplay.js';
import { Visualizer } from './viz/visualizer.js';
import { exportMidi } from './export/midiExport.js';
import { exportSf2 } from './export/sf2Export.js';
import { encodeFlac } from './export/flacEncoder.js';
import { encodeMp3 } from './export/mp3Export.js';
import { encodeWav } from './export/wav.js';
import { floatToInt16 } from './core/fulltrack.js';
import {
  storageInit, storageAvailable, bankPut, bankGet, playlistCreate, playlistGet,
  playlistList, playlistRename, playlistDelete, playlistSetItems,
  getActivePlaylistId, setActivePlaylistId,
} from './storage.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

const state = {
  playlists: [],       // [{id, name, tracks: [track]}]
  active: -1,          // active playlist index
  current: -1,         // current track index within the active playlist
  mode: 'hw',
  volume: 0.9,
  shuffle: false,
  repeat: 'off',       // 'off' | 'one' (game loop) | 'all'
  layerMask: 0x7F,
  authored: false,
  currentSet: 0,
  vabMode: 'room',     // standalone-VAB tracks: 'room' | 'bank'
  streams: new Map(),  // LRU: key → {stream, lastUsed}
  ctx: null,
  player: null,
  raf: 0,
  pump: 0,
  seeking: false,
  storageOk: false,
  renaming: false,
};
window.__state = state; // debug/introspection hook (also used by tests)

let viz;
let vizKey = '';        // viz data already loaded for this stream+extent
let nextId = 1;

// ---------------------------------------------------------------- utils
function fmtTime(s) {
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${m}:${ss.toString().padStart(2, '0')}`;
}

function kdtInfo(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic === 'KDT1' || magic === 'KDT ') {
    return { magic, size: dv.getUint32(4, true), tickdiv: dv.getUint32(8, true), tracks: dv.getUint32(12, true) };
  }
  return { magic, size: bytes.length, tickdiv: 0, tracks: 0 };
}

function vabInfo(bytes) {
  const vh = VabHdr.read(bytes, 0);
  return { magic: 'VABp', progs: vh.ps, tones: vh.ts, vags: vh.vs, tracks: vh.ts };
}

function download(bytes, name, mime = 'application/octet-stream') {
  const blob = new Blob([bytes], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function baseName(n) { return n.replace(/\.[^.]+$/, ''); }
function stem(n) { return baseName(n).toUpperCase(); }
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

let toastTimer = 0;
function toast(msg, kind = 'ok') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
function setStatus(msg) { $('#exportStatus').textContent = msg; }

// ---------------------------------------------------------------- persistence
const playlistTracks = (pl) => pl.tracks.map(t => ({
  kind: t.kind,
  name: t.name,
  kdtBankId: t.kdtBankId ?? null,
  vabBankId: t.vabBankId ?? null,
}));

async function persistActive() {
  if (!state.storageOk || state.active < 0) return;
  const pl = state.playlists[state.active];
  if (!pl) return;
  try {
    await playlistSetItems(pl.id, playlistTracks(pl));
    await setActivePlaylistId(pl.id);
  } catch (e) { console.warn('persist failed', e); }
}

async function loadBytesFor(track) {
  if (track.kind === 'vab') {
    if (!track.vab && track.vabBankId != null && state.storageOk) {
      const b = await bankGet(track.vabBankId);
      if (b) track.vab = b.bytes;
    }
    return !!track.vab;
  }
  if (!track.kdt && track.kdtBankId != null && state.storageOk) {
    const b = await bankGet(track.kdtBankId);
    if (b) track.kdt = b.bytes;
  }
  if (!track.vab && track.vabBankId != null && state.storageOk) {
    const b = await bankGet(track.vabBankId);
    if (b) track.vab = b.bytes;
  }
  return !!(track.kdt && track.vab);
}

// ---------------------------------------------------------------- playlists UI
function activePl() { return state.playlists[state.active] || null; }
function currentTrack() { const pl = activePl(); return pl ? pl.tracks[state.current] || null : null; }

function renderTabs() {
  const el = $('#plTabs');
  el.innerHTML = '';
  state.playlists.forEach((pl, i) => {
    const tab = document.createElement('button');
    tab.className = 'tab' + (i === state.active ? ' active' : '');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'tabname';
    nameSpan.textContent = pl.name;
    tab.appendChild(nameSpan);
    if (i === state.active && state.playlists.length > 0) {
      const del = document.createElement('span');
      del.className = 'tabdel';
      del.textContent = '✕';
      del.title = 'delete playlist';
      del.addEventListener('click', (e) => { e.stopPropagation(); deletePlaylistTab(pl); });
      tab.appendChild(del);
    }
    tab.addEventListener('click', () => switchPlaylist(i));
    tab.addEventListener('dblclick', () => renamePlaylistTab(pl));
    el.appendChild(tab);
  });
  const add = document.createElement('button');
  add.className = 'tab add';
  add.textContent = '+';
  add.title = 'new playlist';
  add.addEventListener('click', () => createPlaylist());
  el.appendChild(add);
}

function renderPlaylist() {
  const el = $('#playlist');
  const pl = activePl();
  $('#plCount').textContent = pl && pl.tracks.length ? `${pl.tracks.length}` : '';
  if (!pl || !pl.tracks.length) {
    el.innerHTML = '<div class="empty">Drop .KDT + .VAB pairs or a lone .VAB</div>';
    return;
  }
  el.innerHTML = '';
  pl.tracks.forEach((t, i) => {
    const row = document.createElement('div');
    row.className = trackRowClass(i);
    row.dataset.id = t.id;
    row.draggable = true;
    row.innerHTML = `
      <span class="tnum">${i + 1}</span>
      <span class="tname" title="${esc(t.name)}">${esc(t.name)}${t.kind === 'vab' ? '<i class="tkind">VAB</i>' : ''}</span>
      <span class="eq"><i></i><i></i><i></i></span>
      <span class="tmeta">${t.duration ? (t.duration === Infinity ? '∞' : fmtTime(t.duration)) : ''}</span>
      <button class="tdel" title="remove">✕</button>`;
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('tdel')) { removeItem(t.id); return; }
      if (state.renaming) return;
      select(i);
      playFrom(0);
    });
    row.addEventListener('dblclick', (e) => {
      if (e.target.classList.contains('tdel')) return;
      startRename(row, t);
    });
    row.addEventListener('dragstart', (e) => {
      if (e.dataTransfer.files && e.dataTransfer.files.length) return;
      e.dataTransfer.setData('text/plain', String(t.id));
    });
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer.files && e.dataTransfer.files.length) {
        e.stopPropagation();
        addFiles(e.dataTransfer.files);
        return;
      }
      e.stopPropagation();
      const dragId = parseInt(e.dataTransfer.getData('text/plain'));
      const from = pl.tracks.findIndex(x => x.id === dragId);
      const to = pl.tracks.findIndex(x => x.id === t.id);
      if (from >= 0 && to >= 0 && from !== to) {
        const [m] = pl.tracks.splice(from, 1);
        pl.tracks.splice(to, 0, m);
        if (state.current === from) state.current = to;
        else if (from < state.current && to >= state.current) state.current--;
        else if (from > state.current && to <= state.current) state.current++;
        renderPlaylist();
        persistActive();
      }
    });
    el.appendChild(row);
  });
}

function startRename(row, track) {
  const nameEl = row.querySelector('.tname');
  if (!nameEl || state.renaming) return;
  state.renaming = true;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'rename';
  input.value = track.name;
  input.maxLength = 80;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;                      // Esc re-render fires blur → without
  // this flag the blur handler commits the typed value AFTER the cancel
  // (audit agent F finding 2)
  const commit = (save) => {
    if (done) return;
    done = true;
    state.renaming = false;
    const v = input.value.trim();
    if (save && v && v !== track.name) {
      track.name = v;
      persistActive();
    }
    renderPlaylist();
    if (state.current >= 0) {
      const t = currentTrack();
      if (t) $('#trackTitle').textContent = t.name;
    }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') commit(true);
    if (e.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

async function createPlaylist(silent = false) {
  const list = await playlistList();
  const name = 'Playlist ' + (state.playlists.length + 1);
  const id = await playlistCreate(name);
  const pl = { id, name, tracks: [] };
  state.playlists.push(pl);
  switchPlaylist(state.playlists.length - 1);
  if (!silent) toast('Created ' + name);
}

function renamePlaylistTab(pl) {
  const newName = prompt('Rename playlist', pl.name);
  if (newName && newName.trim() && newName.trim() !== pl.name) {
    pl.name = newName.trim();
    playlistRename(pl.id, pl.name).catch(() => {});
    renderTabs();
  }
}

async function deletePlaylistTab(pl) {
  if (!confirm(`Delete playlist "${pl.name}"?`)) return;
  const idx = state.playlists.indexOf(pl);
  if (idx < 0) return;
  stopPlayback();
  state.playlists.splice(idx, 1);
  await playlistDelete(pl.id).catch(() => {});
  if (!state.playlists.length) {
    await createPlaylist(true);
    state.active = -1;                 // the fresh playlist sits at the OLD
                                        // active index — reset so the early-return
                                        // guard in switchPlaylist cannot skip the
                                        // re-render (audit agent F finding 4)
    switchPlaylist(0);
    toast('Deleted');
    return;
  }
  const nextIdx = Math.min(idx, state.playlists.length - 1);
  state.active = -1;
  switchPlaylist(nextIdx);
  toast('Deleted');
}

function switchPlaylist(i) {
  if (i < 0 || i >= state.playlists.length) return;
  if (i === state.active) return;
  stopPlayback();
  state.active = i;
  state.current = -1;
  setActivePlaylistId(activePl().id).catch(() => {});
  renderTabs();
  // restore bytes for this playlist (files are tiny)
  (async () => {
    for (const t of activePl().tracks) await loadBytesFor(t);
    renderPlaylist();
    if (activePl().tracks.length) select(0); else selectNone();
  })();
}

function selectNone() {
  state.current = -1;
  $('#trackTitle').textContent = '—';
  $('#trackMeta').textContent = '';
  $('#layerPanel').innerHTML = '';
  $('#seek').disabled = true;
  $('#timeNow').textContent = '0:00';
  $('#timeTotal').textContent = '0:00';
  viz.setSong({ events: [], duration: 0.001, snapshots: [] });
  vizKey = '';
  updateTransport();
}

// ---------------------------------------------------------------- add/remove
function addFiles(files) {
  const kdts = [], vabs = [];
  const reasons = [];
  for (const f of files) {
    const upper = f.name.toUpperCase();
    if (upper.endsWith('.KDT')) kdts.push(f);
    else if (upper.endsWith('.VAB') || upper.endsWith('.VH') || upper.endsWith('.VB')) vabs.push(f);
    else reasons.push(`${f.name}: not a KDT/VAB file`);
  }
  // concatenate split banks (.VH header + .VB body with matching stems)
  for (let i = vabs.length - 1; i >= 0; i--) {
    const f = vabs[i];
    if (!f.name.toUpperCase().endsWith('.VH')) continue;
    const base = stem(f.name);
    const j = vabs.findIndex(x => x !== f && x.name.toUpperCase().endsWith('.VB') && stem(x.name) === base);
    if (j >= 0) {
      const vb = vabs[j];
      vabs.splice(Math.max(i, j), 1);
      vabs.splice(Math.min(i, j), 1);
      vabs.push({ name: base + '.VAB', _concat: [f, vb] });
    }
  }
  // pair by stem; leftovers pair in drop order; UNPAIRED vabs become
  // standalone ambient tracks (no KDT needed)
  const items = [];
  const usedVab = new Set();
  for (const k of kdts) {
    const base = stem(k.name);
    let v = vabs.find(x => !usedVab.has(x) && stem(x.name) === base);
    if (v) usedVab.add(v);
    items.push({ kdt: k, vab: v });
  }
  const leftover = vabs.filter(x => !usedVab.has(x));
  for (const it of items) {
    if (!it.vab && leftover.length) it.vab = leftover.shift();
  }
  for (const v of leftover) {
    items.push({ kdt: null, vab: v });
  }

  (async () => {
    const pl = activePl();
    if (!pl) return;
    let added = 0;
    for (const it of items) {
      const kdtBytes = it.kdt ? new Uint8Array(await it.kdt.arrayBuffer()) : null;
      let vabBytes = null;
      if (it.vab) {
        if (it.vab._concat) {
          const a = new Uint8Array(await it.vab._concat[0].arrayBuffer());
          const b = new Uint8Array(await it.vab._concat[1].arrayBuffer());
          vabBytes = new Uint8Array(a.length + b.length);
          vabBytes.set(a); vabBytes.set(b, a.length);
        } else vabBytes = new Uint8Array(await it.vab.arrayBuffer());
      }
      if (!vabBytes) { reasons.push('need a .KDT + .VAB pair or a lone .VAB'); continue; }
      if (vabBytes[0] !== 0x70) { reasons.push(`${it.vab.name}: not a VAB file`); continue; }
      {
        const vh = VabHdr.read(vabBytes, 0);
        const vhSize = 0xA20 + vh.ps * 0x200;
        if (vabBytes.length < vhSize + 16) {
          reasons.push(`${it.vab.name}: VAB body missing (header-only file?)`);
          continue;
        }
      }
      if (kdtBytes) {
        const m = String.fromCharCode(kdtBytes[0], kdtBytes[1], kdtBytes[2], kdtBytes[3]);
        if (m !== 'KDT1' && m !== 'KDT ') { reasons.push(`${it.kdt.name}: not a KDT file`); continue; }
        if (kdtBytes.length < 0x10) { reasons.push(`${it.kdt.name}: KDT too small`); continue; }
        const tracks = new DataView(kdtBytes.buffer, kdtBytes.byteOffset).getUint32(12, true);
        if (tracks > 32) { reasons.push(`${it.kdt.name}: invalid track count ${tracks}`); continue; }
      }
      const track = {
        id: nextId++,
        kind: kdtBytes ? 'kdt' : 'vab',
        name: baseName((kdtBytes ? it.kdt.name : it.vab.name)),
        kdt: kdtBytes, vab: vabBytes,
        info: kdtBytes ? kdtInfo(kdtBytes) : vabInfo(vabBytes),
        duration: 0,
      };
      // persist the files (bankPut dedups identical content)
      if (state.storageOk) {
        try {
          if (kdtBytes) track.kdtBankId = await bankPut(it.kdt.name, 'kdt', kdtBytes);
          track.vabBankId = await bankPut(it.vab._concat ? (stem(it.vab.name) + '.VAB') : it.vab.name, 'vab', vabBytes);
        } catch (e) { console.warn('bank put failed', e); }
      }
      pl.tracks.push(track);
      added++;
    }
    if (added) {
      renderPlaylist();
      await persistActive();
      toast(added > 1
        ? `Added ${added} tracks${reasons.length ? ' · ' + reasons.length + ' skipped (' + reasons[0] + ')' : ''}`
        : `Added 1 track${reasons.length ? ' · ' + reasons[0] : ''}`);
      if (state.current < 0) select(0);
    } else if (reasons.length) {
      toast(reasons[0], 'bad');
    }
  })();
}

function removeItem(id) {
  const pl = activePl();
  if (!pl) return;
  const i = pl.tracks.findIndex(t => t.id === id);
  if (i < 0) return;
  const wasStreamOwner = i === state.current;
  pl.tracks.splice(i, 1);
  if (i === state.current) {
    state.current = pl.tracks.length ? Math.min(i, pl.tracks.length - 1) : -1;
    stopPlayback();
    if (state.current >= 0) select(state.current);
    else selectNone();
  } else if (state.current > i) {
    state.current--;
  }
  renderPlaylist();
  persistActive();   // delete-on-remove: banks unreferenced by ANY playlist are GC'd
  void wasStreamOwner;
}

function trackRowClass(i) {
  let cls = 'track';
  if (i === state.current) cls += ' active';
  if (i === state.current && state.player && state.player.playing) cls += ' playing';
  return cls;
}

// ---------------------------------------------------------------- streams (LRU)
function renderKey(track) {
  const loop = state.repeat === 'one' ? 1 : 0;
  if (track.kind === 'vab') {
    return `vab|${state.mode}|${state.vabMode}|${loop}|${track.id}`;
  }
  return `${state.mode}|${state.authored ? 1 : 0}|${state.layerMask}|${loop}|${track.id}`;
}

function evictStreams() {
  // keep at most 5 streams, never the active one
  const key = currentTrack() ? renderKey(currentTrack()) : null;
  while (state.streams.size > 5) {
    let oldest = null, oldestT = Infinity;
    for (const [k, v] of state.streams) {
      if (k === key) continue;
      if (v.lastUsed < oldestT) { oldestT = v.lastUsed; oldest = k; }
    }
    if (!oldest) break;
    const v = state.streams.get(oldest);
    v.stream.destroy();
    state.streams.delete(oldest);
  }
}

async function getStream(track) {
  const key = renderKey(track);
  const hit = state.streams.get(key);
  if (hit) { hit.lastUsed = performance.now(); return hit.stream; }
  await loadBytesFor(track);
  if (track.kind === 'vab' && !track.vab) throw new Error('VAB data unavailable');
  if (track.kind === 'kdt' && !(track.kdt && track.vab)) throw new Error('KDT/VAB data unavailable');
  const stream = new StreamingRenderer({
    kind: track.kind,
    kdt: track.kdt, vab: track.vab, name: track.name,
    mode: state.mode,
    layerConfig: track.kind === 'kdt' ? new LayerConfig(state.currentSet, state.layerMask, state.authored) : null,
    vabMode: state.vabMode,
    loop: state.repeat === 'one',
  });
  stream.begin();
  stream.renderToChunk(0);           // first 2 s — playback can start now
  state.streams.set(key, { stream, lastUsed: performance.now() });
  evictStreams();
  return stream;
}

// ---------------------------------------------------------------- playback
function ensureAudio() {
  if (!state.ctx) {
    state.ctx = new (window.AudioContext || window.webkitAudioContext)();
    state.player = new BufferPlayer(state.ctx);
    state.player.setVolume(state.volume);
    state.player.onended = () => {
      if (state.repeat === 'one') return;      // looping streams never end
      if (state.current < activePl().tracks.length - 1 || state.repeat === 'all') { next(true); return; }
      cancelRaf();
      updateTransport();
      renderPlaylist();
    };
    state.player.onstall = (v) => {
      setStatus(v ? 'buffering…' : 'ready');
    };
    viz.attachAnalyser(state.player.analyser);
  }
  if (state.ctx.state === 'suspended') state.ctx.resume();
  return state.ctx;
}

function setVizFromStream(stream, force = false) {
  const data = stream.vizData();
  const key = `${renderKey(currentTrack())}|${data.events.length}|${data.snapshots.length}`;
  if (!force && key === vizKey) return;
  vizKey = key;
  viz.setSong({ events: data.events, duration: data.duration, snapshots: data.snapshots });
}

async function playFrom(sec) {
  const track = currentTrack();
  if (!track) return;
  ensureAudio();
  try {
    const stream = await getStream(track);
    // a settings/track change may have happened while awaiting
    if (currentTrack() !== track) return;
    if (stream.ended && sec >= stream.endSeconds) sec = 0;
    state.player.load(stream);
    state.player.setVolume(state.volume);
    state.player.play(sec || 0);
    $('#seek').disabled = false;
    setVizFromStream(stream, true);
    track.duration = stream.ended ? stream.endSeconds : Infinity;
    setStatus('ready');
    updateTransport();
    updateRowClasses();
    startRaf();
  } catch (e) {
    console.error(e);
    toast('Playback failed: ' + (e && e.message ? e.message : e), 'bad');
    updateTransport();
  }
}

function stopPlayback() {
  if (state.player) state.player.stop();
  cancelRaf();
  updateTransport();
  renderPlaylist();
}

function cancelRaf() {
  cancelAnimationFrame(state.raf);
  state.raf = 0;
}

function startRaf() {
  cancelAnimationFrame(state.raf);
  const tick = () => {
    if (!state.player || !state.player.stream) return;
    const stream = state.player.stream;
    const pos = state.player.positionSeconds;
    $('#timeNow').textContent = fmtTime(pos);
    // duration grows with the render for infinite tracks
    const dur = stream.ended ? stream.endSeconds : Infinity;
    $('#timeTotal').textContent = stream.ended ? fmtTime(stream.endSeconds) : '∞';
    if (!state.seeking) {
      const denom = stream.ended ? stream.endSeconds : Math.max(stream.renderedSeconds, pos + CHUNK_SECONDS);
      $('#seek').value = Math.round(Math.min(1, pos / Math.max(0.001, denom)) * 1000);
    }
    viz.render(pos);
    state.raf = requestAnimationFrame(tick);
  };
  state.raf = requestAnimationFrame(tick);
}

/** Background render pump: keep the active stream ahead of the playhead,
 *  prerender finite tracks fully when idle, and refresh viz/duration. */
function startPump() {
  if (state.pump) return;
  state.pump = setInterval(async () => {
    const track = currentTrack();
    if (!track) return;
    const entry = state.streams.get(renderKey(track));
    if (!entry) return;
    const stream = entry.stream;
    try {
      const pos = state.player && state.player.stream === stream ? state.player.positionSeconds : 0;
      const playing = state.player && state.player.stream === stream && state.player.playing;
      const infinite = !stream.ended && stream.loop;
      if (!stream.ended) {
        // targets are in SECONDS (mixing chunk indices with seconds stalled the
        // idle prerender — audit agent F finding 3); at most ONE chunk (~75 ms)
        // per tick keeps the UI smooth (≈4.5 chunks/s)
        let targetSec;
        if (playing) targetSec = pos + 6 * CHUNK_SECONDS;               // ~12 s ahead
        else if (infinite) targetSec = Math.min(pos + 240, stream._at * CHUNK_SECONDS + 8);
        else targetSec = stream._at * CHUNK_SECONDS + 8;                 // finite: prerender to the end
        const targetChunk = Math.floor(targetSec / CHUNK_SECONDS);
        if (stream._at <= targetChunk) {
          stream.renderToChunk(Math.min(targetChunk, stream._at + 1));
        }
        if (infinite && stream.chunks.length > 240) stream.trimWindow(pos);
      }
      if (!stream.ended || track.duration === Infinity) {
        track.duration = stream.ended ? stream.endSeconds : Infinity;
      }
      setVizFromStream(stream);
      const row = $(`#playlist .track[data-id="${track.id}"] .tmeta`);
      if (row) {
        if (!stream.ended) {
          if (!row.textContent.match(/…$/)) row.textContent = stream.renderedSeconds < 4 ? '…' : fmtTime(stream.renderedSeconds) + '…';
        } else if (row.textContent !== fmtTime(stream.endSeconds)) {
          row.textContent = fmtTime(stream.endSeconds);
        }
      }
    } catch (e) {
      if (e && e.message === 'render cancelled') return;
      console.warn('pump error', e);
    }
  }, 220);
}

function pickNextIndex() {
  const n = activePl().tracks.length;
  if (n <= 1) return state.current;
  if (state.shuffle) {
    let i;
    do { i = Math.floor(Math.random() * n); } while (i === state.current);
    return i;
  }
  return (state.current + 1) % n;
}

function next(auto = false) {
  const pl = activePl();
  if (!pl || !pl.tracks.length) return;
  const i = pickNextIndex();
  select(i);
  playFrom(0);
}

function prev() {
  const pl = activePl();
  if (!pl || !pl.tracks.length) return;
  if (state.player && state.player.positionSeconds > 3) {
    state.player.seek(0);
    return;
  }
  const n = pl.tracks.length;
  select((state.current - 1 + n) % n);
  playFrom(0);
}

function select(i) {
  const pl = activePl();
  if (!pl || i < 0 || i >= pl.tracks.length) return;
  if (i !== state.current && state.player) state.player.stop();
  state.current = i;
  const t = pl.tracks[i];
  state.currentSet = t.kind === 'kdt' ? detectSongSet(t.name) : 0;
  $('#trackTitle').textContent = t.name;
  $('#trackMeta').textContent = t.kind === 'vab'
    ? `${t.info.progs} programs · ${t.info.vags} VAGs`
    : `${t.info.tracks} tracks · tickdiv ${t.info.tickdiv} · ${(t.vab ? t.vab.length : 0) / 1024 | 0} KB VAB`;
  buildLayerPanel();
  updateRowClasses();    // in place — a full re-render here breaks the live
                         // dblclick rename (audit agent F finding 1)
  updateTransport();
}

/** Update row .active/.playing classes in place (no DOM replacement). */
function updateRowClasses() {
  const pl = activePl();
  if (!pl) return;
  const rows = $$('#playlist .track');
  rows.forEach((row) => {
    const id = parseInt(row.dataset.id, 10);
    const idx = pl.tracks.findIndex(t => t.id === id);
    if (idx >= 0) row.className = trackRowClass(idx);
  });
  const playing = state.player && state.player.playing;
  $$('#btnPlay').forEach(b => { b.textContent = playing ? '❚❚' : '▶'; });
}

// ---------------------------------------------------------------- transport
function updateTransport() {
  const playing = state.player && state.player.playing;
  const btn = $('#btnPlay');
  btn.textContent = playing ? '❚❚' : '▶';
  btn.disabled = state.current < 0;
  $('#btnNext').disabled = $('#btnPrev').disabled = !activePl() || activePl().tracks.length === 0;
  const rep = { off: '↻', one: '↻¹', all: '↻∞' }[state.repeat];
  $('#btnRepeat').textContent = rep;
  $('#btnRepeat').setAttribute('aria-pressed', state.repeat !== 'off' ? 'true' : 'false');
  $('#btnRepeat').title = `repeat: ${state.repeat}`;
  $('#btnShuffle').setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');
}

function togglePlayPause() {
  if (!currentTrack()) return;
  if (state.player && state.player.playing) {
    state.player.pause();
    cancelRaf();
    updateTransport();
    updateRowClasses();
    return;
  }
  if (state.player && state.player.stream && state.player._pausePos > 0) {
    state.player.play();
    updateTransport();
    updateRowClasses();
    startRaf();
    return;
  }
  playFrom(0);
}

// ---------------------------------------------------------------- layer panel
function buildLayerPanel() {
  const el = $('#layerPanel');
  el.innerHTML = '';
  const t = currentTrack();
  if (!t) { el.innerHTML = '<div class="empty">load a track</div>'; return; }
  if (t.kind === 'vab') {
    // VAB mode toggle (room/bank) + terse plan summary
    const plan = t.vab ? vabKeyOnPlan(t.vab, t.name, state.vabMode) : null;
    const div = document.createElement('div');
    div.className = 'layerrow vabmode';
    div.innerHTML = `
      <label class="laychk">Mode
        <select id="vabModeSel">
          <option value="room"${state.vabMode === 'room' ? ' selected' : ''}>room</option>
          <option value="bank"${state.vabMode === 'bank' ? ' selected' : ''}>bank</option>
        </select>
      </label>
      <span class="laych">${plan ? `${plan.mode}${plan.keyOns.length ? ' · ' + plan.keyOns.length + ' tones' : ''}${plan.dropped ? ' · ' + plan.dropped + ' dropped' : ''} · reverb ${plan.reverbDepth}` : ''}</span>`;
    el.appendChild(div);
    div.querySelector('#vabModeSel').addEventListener('change', (e) => {
      state.vabMode = e.target.value;
      buildLayerPanel();
      rerenderIfLoaded();
    });
    return;
  }
  const set = state.currentSet;
  if (!set || !t) {
    el.innerHTML = '<div class="empty">no layers</div>';
    return;
  }
  const row = SONG_LAYER_CHANNELS[set];
  const byLayer = new Map();
  for (let ch = 0; ch < 16; ch++) {
    const v = row[ch];
    if (!byLayer.has(v)) byLayer.set(v, []);
    byLayer.get(v).push(ch);
  }
  const hasLayers = [...byLayer.keys()].some(v => v !== 0);
  const base = byLayer.get(0) || [];
  const bdiv = document.createElement('div');
  bdiv.className = 'layerrow base';
  bdiv.innerHTML = hasLayers
    ? `<span class="laychk">Base</span><span class="laych">${base.map(c => 'ch' + c).join(' ')}</span>`
    : `<span class="laychk">None</span>`;
  el.appendChild(bdiv);
  for (let v = 1; v <= 7; v++) {
    const chs = byLayer.get(v);
    if (!chs) continue;
    const div = document.createElement('div');
    div.className = 'layerrow';
    div.innerHTML = `
      <label class="laychk"><input type="checkbox" data-layer="${v}"> Layer ${v}</label>
      <span class="laych">${chs.map(c => 'ch' + c).join(' ')}</span>`;
    el.appendChild(div);
  }
  el.querySelectorAll('input[data-layer]').forEach(inp => {
    const v = parseInt(inp.dataset.layer);
    inp.checked = ((state.layerMask >> (v - 1)) & 1) === 1;
    inp.disabled = state.authored;
    inp.addEventListener('change', () => {
      if (inp.checked) state.layerMask |= (1 << (v - 1));
      else state.layerMask &= ~(1 << (v - 1));
      rerenderIfLoaded();
    });
  });
}

/** Settings changed (mode/layers/authored/vabMode/repeat-loop): swap the
 *  stream and resume at the same position (snapshot seek makes this cheap). */
function rerenderIfLoaded() {
  const t = currentTrack();
  if (!t) return;
  if (!(state.player && state.player.stream)) { updateTransport(); return; }
  const pos = state.player.positionSeconds;
  const wasPlaying = state.player.playing;
  state.player.stop();
  playFromResume(pos, wasPlaying);
}

async function playFromResume(pos, wasPlaying) {
  const track = currentTrack();
  if (!track) return;
  ensureAudio();
  try {
    const stream = await getStream(track);
    if (currentTrack() !== track) return;
    if (!stream.chunks[Math.floor(pos / CHUNK_SECONDS)]) {
      stream.ensureChunk(Math.floor(pos / CHUNK_SECONDS));
    }
    state.player.load(stream);
    state.player.setVolume(state.volume);
    if (wasPlaying) {
      state.player.play(pos);
    } else {
      state.player._pausePos = Math.min(pos, stream.ended ? stream.endSeconds - 1e-3 : pos);
      $('#seek').value = Math.round(Math.min(1, pos / Math.max(0.001, stream.ended ? stream.endSeconds : stream.renderedSeconds)) * 1000);
      $('#timeNow').textContent = fmtTime(pos);
      viz.render(pos);
    }
    $('#seek').disabled = false;
    setVizFromStream(stream, true);
    updateTransport();
    renderPlaylist();
    if (wasPlaying) startRaf();
  } catch (e) {
    console.error(e);
    toast('Re-render failed: ' + (e && e.message ? e.message : e), 'bad');
    updateTransport();
  }
}

// ---------------------------------------------------------------- exports
async function doExport() {
  const t = currentTrack();
  if (!t) { toast('Load a track first', 'bad'); return; }
  await loadBytesFor(t);
  const fmt = $('#expFormat').value;
  const quality = $('#expQuality').value;
  let scope = $('#expScope').value;
  const lc = new LayerConfig(state.currentSet, state.layerMask, state.authored);
  try {
    setStatus('exporting…');
    await new Promise(r => setTimeout(r, 30));
    if (fmt === 'mid') {
      if (t.kind !== 'kdt') { toast('MIDI export needs a KDT track', 'bad'); setStatus('ready'); return; }
      const bytes = exportMidi(t.kdt, { tempoMode: $('#expTempoMode').value, layerConfig: lc });
      download(bytes, `${t.name}.mid`, 'audio/midi');
      setStatus(`exported ${t.name}.mid (${(bytes.length / 1024).toFixed(1)} KB)`);
      return;
    }
    if (fmt === 'sf2') {
      if (!t.vab) { toast('No VAB', 'bad'); setStatus('ready'); return; }
      const bytes = exportSf2(t.vab, { name: t.name });
      download(bytes, `${t.name}.sf2`, 'audio/soundfont');
      setStatus(`exported ${t.name}.sf2 (${(bytes.length / 1024).toFixed(0)} KB)`);
      return;
    }
    // audio: render through the streaming pipeline
    const trackId = t.id;
    const stream = await getStream(t);
    const loopingInfinite = !stream.ended && stream.loop;
    if (loopingInfinite && scope === 'full') scope = 'first';
    if (scope === 'full') {
      while (!stream.ended) stream.renderToChunk(stream._at + 4);
    } else {
      const n = Math.max(1, Math.min(600, parseFloat($('#expDur').value) || 60));
      const need = Math.ceil(n / CHUNK_SECONDS);
      while (!stream.chunks[need] && !stream.ended) stream.renderToChunk(Math.min(stream._at + 4, Math.max(need, stream._at)));
      if (stream.ended && stream.endSeconds < n) scope = 'full';
    }
    if (currentTrack() && currentTrack().id !== trackId) { setStatus('export cancelled — track changed'); return; }
    let pcmF = stream.fullPcm();
    let secs = pcmF.length / 2 / 44100;
    if (scope === 'first') {
      const n = Math.max(1, Math.min(600, parseFloat($('#expDur').value) || 60));
      const frames = Math.min(Math.round(n * 44100), pcmF.length >> 1);
      pcmF = pcmF.subarray(0, frames * 2);
      secs = frames / 44100;
    }
    const pcm = floatToInt16(pcmF);
    let bytes, ext, mime;
    if (fmt === 'wav') {
      bytes = encodeWav(pcm, 44100, 2, parseInt(quality)); ext = 'wav'; mime = 'audio/wav';
    } else if (fmt === 'flac') {
      bytes = encodeFlac(pcm, 44100, 2, { compression: parseInt(quality) }); ext = 'flac'; mime = 'audio/flac';
    } else {
      bytes = encodeMp3(pcm, 44100, 2, { bitrate: parseInt(quality) }); ext = 'mp3'; mime = 'audio/mpeg';
    }
    download(bytes, `${t.name}.${ext}`, mime);
    setStatus(`exported ${t.name}.${ext} (${(bytes.length / 1024).toFixed(0)} KB, ${fmtTime(secs)}, ${state.mode})`);
  } catch (e) {
    console.error(e);
    toast('Export failed: ' + e.message, 'bad');
    setStatus('export failed');
  }
}

function updateQualityOptions() {
  const fmt = $('#expFormat').value;
  const q = $('#expQuality');
  const t = currentTrack();
  const audio = fmt === 'wav' || fmt === 'flac' || fmt === 'mp3';
  const looping = !!(t && t.kind === 'vab' && state.repeat === 'one');
  $('#expScope').parentElement.style.display = audio ? '' : 'none';
  $('#expDurWrap').style.display = (audio && $('#expScope').value === 'first') ? '' : 'none';
  $('#qualityWrap').style.display = audio ? '' : 'none';
  $('#expTempoWrap').style.display = (fmt === 'mid' && t && t.kind === 'kdt') ? '' : 'none';
  const fullOpt = $('#expScope').querySelector('option[value="full"]');
  if (fullOpt) fullOpt.disabled = looping;
  if (looping && $('#expScope').value === 'full') $('#expScope').value = 'first';
  $('#expDurWrap').style.display = (audio && $('#expScope').value === 'first') ? '' : 'none';
  if (fmt === 'wav') {
    q.innerHTML = '<option value="16">16-bit</option><option value="24">24-bit</option>';
  } else if (fmt === 'flac') {
    q.innerHTML = Array.from({ length: 9 }, (_, i) => `<option value="${i}" ${i === 5 ? 'selected' : ''}>Level ${i}</option>`).join('');
  } else if (fmt === 'mp3') {
    q.innerHTML = [96, 128, 160, 192, 256, 320].map(b => `<option value="${b}" ${b === 192 ? 'selected' : ''}>${b} kbps</option>`).join('');
  } else {
    q.innerHTML = '';
  }
}

// ---------------------------------------------------------------- init
async function restoreFromStorage() {
  try {
    await storageInit();
    state.storageOk = await storageAvailable();
  } catch (e) {
    state.storageOk = false;
  }
  if (!state.storageOk) return;
  try {
    const list = await playlistList();
    if (!list.length) {
      await createPlaylist(true);
      return;
    }
    const activeId = await getActivePlaylistId();
    for (const p of list) {
      const full = await playlistGet(p.id);
      state.playlists.push({
        id: p.id,
        name: p.name,
        tracks: (full ? full.items : []).map(it => ({
          id: nextId++,
          kind: it.kind || (it.kdtBankId != null ? 'kdt' : 'vab'),
          name: it.name,
          kdt: null, vab: null,
          kdtBankId: it.kdtBankId ?? null,
          vabBankId: it.vabBankId ?? null,
          info: { tracks: 0, tickdiv: 0 },
          duration: 0,
        })),
      });
    }
    const ai = Math.max(0, state.playlists.findIndex(p => p.id === activeId));
    state.active = ai;
    const pl = activePl();
    for (const t of pl.tracks) {
      await loadBytesFor(t);
      if (t.kdt) t.info = kdtInfo(t.kdt);
      else if (t.vab) t.info = vabInfo(t.vab);
    }
    renderTabs();
    renderPlaylist();
    if (pl.tracks.length) select(0); else selectNone();
    return;
  } catch (e) {
    console.warn('restore failed', e);
  }
  await createPlaylist(true);
}

window.addEventListener('DOMContentLoaded', () => {
  viz = new Visualizer($('#vizRoll'), $('#vizVoices'), $('#vizSpec'));
  window.__viz = viz;
  window.addEventListener('resize', () => { viz.resize(); viz.render(state.player ? state.player.positionSeconds : 0); });

  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
  dz.addEventListener('click', () => $('#fileInput').click());
  dz.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      $('#fileInput').click();
    }
  });
  $('#fileInput').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });

  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => {
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });

  $('#btnPlay').addEventListener('click', togglePlayPause);
  $('#btnPrev').addEventListener('click', prev);
  $('#btnNext').addEventListener('click', () => next(false));

  $('#btnShuffle').addEventListener('click', () => {
    state.shuffle = !state.shuffle;
    updateTransport();
  });
  $('#btnRepeat').addEventListener('click', () => {
    const was = state.repeat;
    state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
    updateTransport();
    updateQualityOptions();
    if (was === 'one' || state.repeat === 'one') rerenderIfLoaded();  // loop policy swap
  });

  $('#seek').addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    state.seeking = true;
  });
  $('#seek').addEventListener('pointerup', () => { state.seeking = false; });
  $('#seek').addEventListener('pointercancel', () => { state.seeking = false; });
  $('#seek').addEventListener('lostpointercapture', () => { state.seeking = false; });
  $('#seek').addEventListener('contextmenu', () => { state.seeking = false; });
  let seekTimer = 0;
  $('#seek').addEventListener('input', (e) => {
    if (!state.player || !state.player.stream) return;
    const stream = state.player.stream;
    const denom = stream.ended ? stream.endSeconds : Math.max(stream.renderedSeconds, state.player.positionSeconds + CHUNK_SECONDS);
    const target = (parseInt(e.target.value, 10) / 1000) * denom;
    $('#timeNow').textContent = fmtTime(target);
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      state.player.seek(target);
      if (!state.player.playing) {
        viz.render(target);
      }
    }, 60);
  });

  $$('#modeHw, #modeModern').forEach(b => b.addEventListener('click', () => {
    const m = b.id === 'modeHw' ? 'hw' : 'modern';
    if (state.mode === m) return;
    $$('#modeHw, #modeModern').forEach(x => {
      x.classList.remove('active');
      x.setAttribute('aria-pressed', 'false');
    });
    b.classList.add('active');
    b.setAttribute('aria-pressed', 'true');
    state.mode = m;
    if (state.player && state.player.stream) rerenderIfLoaded();
    else updateTransport();
  }));

  $('#volMaster').addEventListener('input', e => {
    state.volume = parseInt(e.target.value, 10) / 100;
    if (state.player) state.player.setVolume(state.volume);
  });

  $('#chkAuthored').addEventListener('change', e => {
    state.authored = e.target.checked;
    buildLayerPanel();
    if (state.player && state.player.stream) rerenderIfLoaded();
  });

  $('#expFormat').addEventListener('change', updateQualityOptions);
  $('#expScope').addEventListener('change', updateQualityOptions);
  $('#btnExport').addEventListener('click', doExport);

  document.addEventListener('keydown', e => {
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
    if (e.target && e.target.closest && e.target.closest('#dropzone')) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlayPause(); }
    if (e.code === 'ArrowRight' && !e.shiftKey && state.player && state.player.stream)
      state.player.seek(state.player.positionSeconds + 5);
    if (e.code === 'ArrowLeft' && !e.shiftKey && state.player && state.player.stream)
      state.player.seek(Math.max(0, state.player.positionSeconds - 5));
    if (e.code === 'ArrowRight' && e.shiftKey) next(false);
    if (e.code === 'ArrowLeft' && e.shiftKey) prev();
  });

  updateQualityOptions();
  updateTransport();
  viz.render(0);
  setStatus('ready');
  restoreFromStorage().then(() => {
    renderTabs();
    startPump();
  });
});
