// main.js — KDT Player application: dropzone, playlist, transport, exports, viz.
//
// Playback architecture (session 6): every playback is a deterministic
// full-track offline render (js/core/fulltrack.js — until the first loop-back
// or SEQ_END + release tail), cached, then streamed from the buffer by
// js/audio/player.js. Seek/scrub is instant and exact; exports reuse the
// render. HW and Modern modes share the whole pipeline (same driver; the
// engines differ only in the synthesis backend).

import { renderFullTrack, floatToInt16 } from './core/fulltrack.js';
import { BufferPlayer } from './audio/player.js';
import { LayerConfig, detectSongSet, SONG_LAYER_CHANNELS } from './core/layers.js';
import { VabHdr } from './core/libsd.js';
import { Visualizer } from './viz/visualizer.js';
import { exportMidi } from './export/midiExport.js';
import { exportSf2 } from './export/sf2Export.js';
import { encodeFlac } from './export/flacEncoder.js';
import { encodeMp3 } from './export/mp3Export.js';
import { encodeWav } from './export/wav.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

const state = {
  playlist: [],       // {id, name, kdt, vab, info, duration?}
  current: -1,
  mode: 'hw',         // 'hw' | 'modern'
  volume: 0.9,
  shuffle: false,
  repeat: 'off',      // 'off' | 'one' | 'all'
  layerMask: 0x7F,    // layers 1..7 enabled (game max-tension state)
  authored: false,    // raw authored playback (no layer overrides)
  currentSet: 0,
  cache: null,        // {key, rendered} — the single kept render
  _render: null,      // in-flight render {key, gen, signal, promise}
  pendingRestore: null, // {pos, playing} — intent held across an in-flight re-render
  gen: 0,             // generation counter (async supersede guard)
  rendering: false,
  renderingGen: 0,
  ctx: null,
  player: null,
  raf: 0,
  seeking: false,     // user is dragging the seek slider
};
window.__state = state; // debug/introspection hook (also used by tests)

let viz;
let vizSong = null;   // rendered object currently shown by the viz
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

// ---------------------------------------------------------------- playlist
/** ONE drop path for the whole window (the dropzone is visual only — this is
 *  what fixed the double-add bug: the old page handled the same drop event
 *  twice, once on #dropzone and once on window). */
function addFiles(files) {
  const kdts = [], vabs = [];
  const reasons = [];   // collected (a single toast() call overwrites earlier ones)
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
  // pair by stem first; leftovers pair in drop order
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
    if (!kdts.length) items.push({ kdt: null, vab: v });
  }

  (async () => {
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
      if (!kdtBytes || !vabBytes) { reasons.push(`need a .KDT + .VAB pair`); continue; }
      // validate
      const m = String.fromCharCode(kdtBytes[0], kdtBytes[1], kdtBytes[2], kdtBytes[3]);
      if (m !== 'KDT1' && m !== 'KDT ') { reasons.push(`${it.kdt.name}: not a KDT file`); continue; }
      if (kdtBytes.length < 0x10) { reasons.push(`${it.kdt.name}: KDT too small`); continue; }
      const tracks = new DataView(kdtBytes.buffer, kdtBytes.byteOffset).getUint32(12, true);
      if (tracks > 32) { reasons.push(`${it.kdt.name}: invalid track count ${tracks}`); continue; }
      if (vabBytes[0] !== 0x70) { reasons.push(`${it.vab.name}: not a VAB file`); continue; }
      // the VAB body must exist: the file must cover the header (0xA20 +
      // ps*0x200, exactly as the engine computes it) plus at least one ADPCM
      // block — a lone .VH (header-only) fails here
      {
        const vh = VabHdr.read(vabBytes, 0);
        const vhSize = 0xA20 + vh.ps * 0x200;
        if (vabBytes.length < vhSize + 16) {
          reasons.push(`${it.vab.name}: VAB body missing (header-only file?)`);
          continue;
        }
      }
      state.playlist.push({
        id: nextId++,
        name: baseName(it.kdt.name),
        kdt: kdtBytes, vab: vabBytes,
        info: kdtInfo(kdtBytes),
        duration: 0,
      });
      added++;
    }
    if (added) {
      renderPlaylist();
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
  const i = state.playlist.findIndex(t => t.id === id);
  if (i < 0) return;
  if (i === state.current) state.cache = null;   // the cached render belongs to this track
  state.playlist.splice(i, 1);
  if (state.current === i) {
    // settle the new current FIRST (an empty playlist must disable transport,
    // not leave the removed song's data on screen)
    state.current = state.playlist.length ? Math.min(i, state.playlist.length - 1) : -1;
    state.pendingRestore = null;
    stopPlayback();
    if (state.current >= 0) {
      select(state.current);
    } else {
      $('#trackTitle').textContent = '—';
      $('#trackMeta').textContent = 'drop a KDT + .VAB pair';
      $('#layerPanel').innerHTML = '<div class="empty">load a track</div>';
      viz.setSong({ events: [], duration: 0.001, snapshots: [] });
      vizSong = null;
    }
  } else if (state.current > i) {
    state.current--;
  }
  renderPlaylist();
}

function trackRowClass(i) {
  let cls = 'track';
  if (i === state.current) cls += ' active';
  if (i === state.current && state.player && state.player.playing) cls += ' playing';
  return cls;
}

function renderPlaylist() {
  const el = $('#playlist');
  $('#plCount').textContent = state.playlist.length ? `${state.playlist.length}` : '';
  if (!state.playlist.length) {
    el.innerHTML = '<div class="empty">Drop .KDT + .VAB pairs</div>';
    return;
  }
  el.innerHTML = '';
  state.playlist.forEach((t, i) => {
    const row = document.createElement('div');
    row.className = trackRowClass(i);
    row.dataset.id = t.id;
    row.draggable = true;   // playlist drag-reorder (dragstart below)
    row.innerHTML = `
      <span class="tnum">${i + 1}</span>
      <span class="tname" title="${esc(t.name)}.KDT + .VAB">${esc(t.name)}</span>
      <span class="eq"><i></i><i></i><i></i></span>
      <span class="tmeta">${t.duration ? fmtTime(t.duration) : ''}</span>
      <button class="tdel" title="remove">✕</button>`;
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('tdel')) { removeItem(t.id); return; }
      select(i);
      playFrom(0);          // modern player behavior: click plays
    });
    row.addEventListener('dragstart', (e) => {
      if (e.dataTransfer.files && e.dataTransfer.files.length) return;  // file drops are not reorders
      e.dataTransfer.setData('text/plain', String(t.id));
    });
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      // a FILE drop on a row is an add, not a reorder (the row handler must
      // not swallow it — audit round 3, agent H finding 5)
      if (e.dataTransfer.files && e.dataTransfer.files.length) {
        e.stopPropagation();
        addFiles(e.dataTransfer.files);
        return;
      }
      e.stopPropagation();
      const dragId = parseInt(e.dataTransfer.getData('text/plain'));
      const from = state.playlist.findIndex(x => x.id === dragId);
      const to = state.playlist.findIndex(x => x.id === t.id);
      if (from >= 0 && to >= 0 && from !== to) {
        const [m] = state.playlist.splice(from, 1);
        state.playlist.splice(to, 0, m);
        if (state.current === from) state.current = to;
        else if (from < state.current && to >= state.current) state.current--;
        else if (from > state.current && to <= state.current) state.current++;
        renderPlaylist();
      }
    });
    el.appendChild(row);
  });
}

// ---------------------------------------------------------------- playback
function ensureAudio() {
  if (!state.ctx) {
    state.ctx = new (window.AudioContext || window.webkitAudioContext)();
    state.player = new BufferPlayer(state.ctx);
    state.player.setVolume(state.volume);
    state.player.onended = () => {
      if (state.repeat === 'one') { playFrom(0); return; }
      if (state.repeat === 'all') { next(true); return; }
      if (state.current < state.playlist.length - 1) { next(true); return; }
      cancelRaf();
      updateTransport();
      renderPlaylist();
    };
    viz.attachAnalyser(state.player.analyser);
  }
  if (state.ctx.state === 'suspended') state.ctx.resume();
  return state.ctx;
}

function currentLayerConfig() {
  return new LayerConfig(state.currentSet, state.layerMask, state.authored);
}

function renderKey() {
  const t = state.playlist[state.current];
  if (!t) return null;
  return `${state.mode}|${state.authored ? 1 : 0}|${state.layerMask}|${t.id}`;
}

/** Per-row render progress text, looked up by track ID (survives reorders). */
function setRowStatus(id, text) {
  const row = $(`#playlist .track[data-id="${id}"]`);
  if (!row) return;
  const meta = row.querySelector('.tmeta');
  if (meta) meta.textContent = text;
}

/** Cancel any in-flight render (supersede / stop). */
function cancelInFlightRender() {
  if (state._render) {
    state._render.signal.cancelled = true;
    state._render = null;
  }
}

/** Render the current track fully (deterministic); caches the result.
 *
 *  Single-flight: at most one render runs at a time. Same-key requests while
 *  the matching render is in flight AWAIT it (dedup — export during playback
 *  render reuses it). A newer generation CANCELS the in-flight render at its
 *  next step boundary and starts fresh; the cancelled promise rejects with
 *  RenderCancelled, which callers treat as a silent no-op. */
async function ensureRendered(label = '') {
  const t = state.playlist[state.current];
  if (!t) throw new Error('no track');
  const key = renderKey();
  if (state.cache && state.cache.key === key) return state.cache.rendered;

  // dedup: same key, not cancelled, still the current generation
  const infl = state._render;
  if (infl && infl.key === key && !infl.signal.cancelled && infl.gen === state.gen) {
    const r = await infl.promise;   // may throw RenderCancelled if superseded later
    if (state.cache && state.cache.key === key) return r; // completed by the owner
    return r;                        // owner finished but was superseded after — value is valid for this key
  }

  // supersede: cancel whatever is in flight, start a fresh render
  cancelInFlightRender();
  const gen = state.gen;
  state.rendering = true;
  state.renderingGen = gen;
  updateTransport();
  const trackId = t.id;
  setStatus(`${label}rendering…`);
  setRowStatus(trackId, '…');
  const signal = { cancelled: false };
  const promise = (async () => {
    return await renderFullTrack({
      kdt: t.kdt, vab: t.vab,
      layerConfig: currentLayerConfig(),
      mode: state.mode,
      signal,
      onProgress: (p) => {
        if (state.gen !== gen) return;
        setRowStatus(trackId, p.phase === 'tail' ? 'tail…' : fmtTime(p.seconds));
        setStatus(`${label}${p.phase === 'tail' ? 'release tail…' : 'rendering ' + fmtTime(p.seconds)}`);
      },
      onYield: () => new Promise(r => setTimeout(r, 0)),
    });
  })();
  state._render = { key, gen, signal, promise };

  let rendered;
  try {
    rendered = await promise;
  } catch (e) {
    if (state._render && state._render.promise === promise) state._render = null;
    if (e && e.message === 'render cancelled') {
      if (state.renderingGen === gen) { state.rendering = false; setStatus('ready'); updateTransport(); }
      throw e;                       // callers treat as a silent no-op
    }
    // real error: the render is dead — we own the flag unless a newer
    // generation took over; clean up so the transport never bricks
    if (state.renderingGen === gen) { state.rendering = false; setStatus('ready'); updateTransport(); }
    throw e;
  }
  if (state._render && state._render.promise === promise) state._render = null;
  if (state.gen !== gen) {
    // superseded by a newer generation; if nothing newer owns the flag, clear it
    if (state.renderingGen === gen) { state.rendering = false; setStatus('ready'); updateTransport(); }
    return rendered;
  }
  state.cache = { key, rendered };
  t.duration = rendered.duration;
  setRowStatus(trackId, fmtTime(rendered.duration));
  if (state.renderingGen === gen) state.rendering = false;
  setStatus('ready');
  updateTransport();
  return rendered;
}

/** Play the current track from `sec`. Safe to call while another render is
 *  in flight — the newer call supersedes (gen counter, cancel + restart). */
async function playFrom(sec) {
  if (state.current < 0) return;
  ensureAudio();
  const gen = ++state.gen;
  cancelInFlightRender();
  stopSourcesOnly();
  try {
    const rendered = await ensureRendered();
    if (state.gen !== gen) return;
    if (vizSong !== rendered) {
      viz.setSong(rendered);
      vizSong = rendered;
    }
    state.player.load(rendered);
    state.player.setVolume(state.volume);
    state.player.play(sec || 0);
    state.pendingRestore = null;      // the intent has been applied
    $('#seek').disabled = false;
    $('#timeTotal').textContent = fmtTime(rendered.duration);
    $('#seek').max = 1000;
    setStatus('ready');
    updateTransport();
    renderPlaylist();
    startRaf();
  } catch (e) {
    if (e && e.message === 'render cancelled') return;   // superseded — silent
    console.error(e);
    toast('Playback failed: ' + (e && e.message ? e.message : e), 'bad');
    if (state.renderingGen === gen) { state.rendering = false; updateTransport(); }
  }
}

function stopSourcesOnly() {
  if (state.player) state.player.stop();
}

function cancelRaf() {
  cancelAnimationFrame(state.raf);
  state.raf = 0;
}

function stopPlayback() {
  state.gen++;
  cancelInFlightRender();
  if (state.player) state.player.stop();
  state.rendering = false;   // a stopped session unsticks the UI immediately
  state.pendingRestore = null;
  setStatus('ready');
  cancelRaf();
  updateTransport();
  renderPlaylist();
}

function pickNextIndex() {
  const n = state.playlist.length;
  if (n <= 1) return state.current;
  if (state.shuffle) {
    let i;
    do { i = Math.floor(Math.random() * n); } while (i === state.current);
    return i;
  }
  return (state.current + 1) % n;
}

function next(auto = false) {
  if (!state.playlist.length) return;
  if (!auto && state.repeat === 'one') { /* manual next always advances */ }
  const i = pickNextIndex();
  select(i);
  playFrom(0);
}

function prev() {
  if (!state.playlist.length) return;
  if (state.player && state.player.positionSeconds > 3) {
    state.player.seek(0);   // standard player behavior: prev restarts if deep in the track
    return;
  }
  const n = state.playlist.length;
  select((state.current - 1 + n) % n);
  playFrom(0);
}

function select(i) {
  if (i < 0 || i >= state.playlist.length) return;
  if (i !== state.current) stopSourcesOnly();
  state.current = i;
  const t = state.playlist[i];
  state.currentSet = detectSongSet(t.name);
  $('#trackTitle').textContent = t.name;
  $('#trackMeta').textContent = `${t.info.tracks} tracks · tickdiv ${t.info.tickdiv} · ${(t.vab.length / 1024).toFixed(0)} KB VAB`;
  buildLayerPanel();
  renderPlaylist();
  updateTransport();
}

// ---------------------------------------------------------------- transport
function updateTransport() {
  const playing = state.player && state.player.playing;
  const btn = $('#btnPlay');
  btn.textContent = state.rendering ? '…' : (playing ? '❚❚' : '▶');
  btn.disabled = state.current < 0 || state.rendering;
  $('#btnNext').disabled = $('#btnPrev').disabled = state.playlist.length === 0 || state.rendering;
  const rep = { off: '↻', one: '↻¹', all: '↻∞' }[state.repeat];
  $('#btnRepeat').textContent = rep;
  $('#btnRepeat').setAttribute('aria-pressed', state.repeat !== 'off' ? 'true' : 'false');
  $('#btnRepeat').title = `repeat: ${state.repeat}`;
  $('#btnShuffle').setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');
}

function togglePlayPause() {
  if (state.rendering) return;
  if (state.player && state.player.playing) {
    state.player.pause();
    cancelRaf();
    updateTransport();
    renderPlaylist();
    return;
  }
  if (state.player && state.player.buffer && state.player._pausePos > 0) {
    state.player.play();          // resume from the paused position
    updateTransport();
    renderPlaylist();
    startRaf();
    return;
  }
  playFrom(0);
}

// ---------------------------------------------------------------- render loop
function startRaf() {
  cancelAnimationFrame(state.raf);
  const tick = () => {
    if (!state.player || !state.player.buffer) return;
    const pos = state.player.positionSeconds;
    $('#timeNow').textContent = fmtTime(pos);
    if (!state.seeking && state.player.duration > 0) {
      $('#seek').value = Math.round(Math.min(1, pos / state.player.duration) * 1000);
    }
    viz.render(pos);
    state.raf = requestAnimationFrame(tick);
  };
  state.raf = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- layer panel
function buildLayerPanel() {
  const el = $('#layerPanel');
  el.innerHTML = '';
  const set = state.currentSet;
  if (!set || !state.playlist[state.current]) {
    el.innerHTML = '<div class="empty">no layer map (unknown song) — channels play as authored</div>';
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
    : `<span class="laychk">None</span><span class="laych">this song plays every channel at its authored volume</span>`;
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

/** Layer/authored/mode changes re-render (deterministic replay) and restore
 *  the same position — playing resumes, paused stays paused at that position.
 *  The position/playing intent is held in state.pendingRestore across an
 *  in-flight re-render: while the render runs the player is stopped, so a
 *  SECOND settings change during the render must not read pos=0/paused from
 *  the stopped player (audit round 2, MAJOR). Cleared once applied. */
function rerenderIfLoaded() {
  if (!state.player || !state.player.buffer) return;
  const t = state.playlist[state.current];
  if (!t) return;
  const prior = state.pendingRestore;
  const pos = prior
    ? prior.pos
    : Math.max(0, Math.min(state.player.positionSeconds, t.duration || state.player.duration));
  const wasPlaying = prior ? prior.playing : state.player.playing;
  state.pendingRestore = { pos, playing: wasPlaying };
  state.cache = null;              // force a fresh render with the new settings
  if (wasPlaying) {
    playFrom(pos);
  } else {
    // paused: re-render in the background; re-load at the paused position
    // (togglePlayPause is blocked while rendering, so no resume mid-render)
    playFromPaused(pos);
  }
}

async function playFromPaused(pos) {
  if (state.current < 0) return;
  ensureAudio();
  const gen = ++state.gen;
  cancelInFlightRender();
  try {
    const rendered = await ensureRendered();
    if (state.gen !== gen) return;
    if (vizSong !== rendered) {
      viz.setSong(rendered);
      vizSong = rendered;
    }
    state.player.load(rendered);
    state.player.setVolume(state.volume);
    state.player.seek(pos);         // stores the paused position; no playback
    state.pendingRestore = null;    // the intent has been applied
    $('#seek').disabled = false;
    $('#seek').value = Math.round(Math.min(1, pos / rendered.duration) * 1000);
    $('#timeNow').textContent = fmtTime(pos);
    $('#timeTotal').textContent = fmtTime(rendered.duration);
    setStatus('ready');
    updateTransport();
    renderPlaylist();
    viz.render(pos);
  } catch (e) {
    if (e && e.message === 'render cancelled') return;
    console.error(e);
    toast('Re-render failed: ' + (e && e.message ? e.message : e), 'bad');
    if (state.renderingGen === gen) { state.rendering = false; updateTransport(); }
  }
}

// ---------------------------------------------------------------- exports
async function doExport() {
  if (state.current < 0) { toast('Load a track first', 'bad'); return; }
  const t = state.playlist[state.current];
  const fmt = $('#expFormat').value;
  const quality = $('#expQuality').value;
  const scope = $('#expScope').value;
  const lc = currentLayerConfig();
  try {
    setStatus('exporting…');
    await new Promise(r => setTimeout(r, 30));
    if (fmt === 'mid') {
      const bytes = exportMidi(t.kdt, { tempoMode: $('#expTempoMode').value, layerConfig: lc });
      download(bytes, `${t.name}.mid`, 'audio/midi');
      setStatus(`exported ${t.name}.mid (${(bytes.length / 1024).toFixed(1)} KB)`);
      return;
    }
    if (fmt === 'sf2') {
      const bytes = exportSf2(t.vab, { name: t.name });
      download(bytes, `${t.name}.sf2`, 'audio/soundfont');
      setStatus(`exported ${t.name}.sf2 (${(bytes.length / 1024).toFixed(0)} KB)`);
      return;
    }
    // audio formats: reuse/produce the full-track render, then slice
    const trackId = t.id;
    const gen = state.gen;
    const rendered = await ensureRendered('export: ');
    if (state.gen !== gen && state.rendering) return;  // superseded mid-export
    // the 30 ms yield lets the user switch tracks — never export the current
    // render under the CAPTURED track's name (audit round 2, MINOR)
    const nowT = state.playlist[state.current];
    if (!nowT || nowT.id !== trackId) { setStatus('export cancelled — track changed'); return; }
    let pcmF = rendered.pcm;
    let secs = rendered.duration;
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
    if (e && e.message === 'render cancelled') { setStatus('export cancelled'); return; }
    console.error(e);
    toast('Export failed: ' + e.message, 'bad');
    setStatus('export failed');
  }
}

function updateQualityOptions() {
  const fmt = $('#expFormat').value;
  const q = $('#expQuality');
  const audio = fmt === 'wav' || fmt === 'flac' || fmt === 'mp3';
  $('#expScope').parentElement.style.display = audio ? '' : 'none';
  $('#expDurWrap').style.display = (audio && $('#expScope').value === 'first') ? '' : 'none';
  $('#qualityWrap').style.display = audio ? '' : 'none';
  $('#expTempoWrap').style.display = fmt === 'mid' ? '' : 'none';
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
window.addEventListener('DOMContentLoaded', () => {
  viz = new Visualizer($('#vizRoll'), $('#vizVoices'), $('#vizSpec'));
  window.__viz = viz;
  window.addEventListener('resize', () => { viz.resize(); viz.render(state.player ? state.player.positionSeconds : 0); });

  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
  // NOTE: no drop handler here — the single window-level handler below is the
  // ONLY add path (the dropzone click still opens the browser).
  dz.addEventListener('click', () => $('#fileInput').click());
  dz.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();   // keep the global Space handler out of it
      $('#fileInput').click();
    }
  });
  $('#fileInput').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });

  // whole-window drop: the single drop path for files (playlist reordering uses
  // its own row-level handlers with stopPropagation).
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
    state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
    updateTransport();
  });

  $('#seek').addEventListener('pointerdown', (e) => {
    // only PRIMARY pointers start a scrub (a swallowed right-button pointerup
    // must not freeze the knob — audit round 4, agent I finding 2)
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    state.seeking = true;
  });
  $('#seek').addEventListener('pointerup', () => { state.seeking = false; });
  $('#seek').addEventListener('pointercancel', () => { state.seeking = false; });
  $('#seek').addEventListener('lostpointercapture', () => { state.seeking = false; });
  $('#seek').addEventListener('contextmenu', () => { state.seeking = false; });
  let seekTimer = 0;
  $('#seek').addEventListener('input', (e) => {
    if (!state.player || !state.player.buffer || state.player.duration <= 0) return;
    const target = (parseInt(e.target.value, 10) / 1000) * state.player.duration;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      state.player.seek(target);
      if (!state.player.playing) {   // paused: refresh the display directly
        $('#timeNow').textContent = fmtTime(target);
        viz.render(target);
      }
    }, 120);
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
    if (state.player && state.player.buffer) rerenderIfLoaded();
    else updateTransport();
  }));

  $('#volMaster').addEventListener('input', e => {
    state.volume = parseInt(e.target.value, 10) / 100;
    if (state.player) state.player.setVolume(state.volume);
  });

  $('#chkAuthored').addEventListener('change', e => {
    state.authored = e.target.checked;
    buildLayerPanel();
    if (state.player && state.player.buffer) rerenderIfLoaded();
  });

  $('#expFormat').addEventListener('change', updateQualityOptions);
  $('#expScope').addEventListener('change', updateQualityOptions);
  updateQualityOptions();
  $('#btnExport').addEventListener('click', doExport);

  document.addEventListener('keydown', e => {
    // let focused native controls handle their own keys (buttons activate on
    // Space, the dropzone handles its own Enter/Space) — only bare-document
    // keys drive the player here.
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
    if (e.target && e.target.closest && e.target.closest('#dropzone')) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlayPause(); }
    if (e.code === 'ArrowRight' && !e.shiftKey && state.player && state.player.buffer)
      state.player.seek(Math.min(state.player.duration, state.player.positionSeconds + 5));
    if (e.code === 'ArrowLeft' && !e.shiftKey && state.player && state.player.buffer)
      state.player.seek(Math.max(0, state.player.positionSeconds - 5));
    if (e.code === 'ArrowRight' && e.shiftKey) next(false);
    if (e.code === 'ArrowLeft' && e.shiftKey) prev();
  });

  renderPlaylist();
  updateTransport();
  viz.render(0);   // paint the empty-state hints before the first play
  setStatus('ready — drop KDT + VAB files');
});
