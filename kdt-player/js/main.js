// main.js — KDT Player application: library, playlists, transport, exports, viz.
//
// Playback architecture (session 7): every playback is a deterministic render
// streamed through WebAudio as it is produced:
//   - loop OFF: a FINITE render (first loop-back + release tail, or the
//     ambient room-stop + tail); playback starts after ~0.8 s of lead while
//     the render continues to completion in the background; completed renders
//     are cached (multi-key LRU by mode|authored|layers|loop|track).
//   - loop ON: the render never stops the driver — it streams indefinitely,
//     kept ~30 s ahead of the playhead (exact game behavior; WORKLOG finding
//     F1). A retention window bounds memory; the seek slider spans up to the
//     horizon and a target beyond the rendered frontier races the render.
// Seek works anywhere already rendered (instant); beyond the frontier the
// render races ahead and the seek applies when it arrives.

import { renderFullTrack, renderAmbient, floatToInt16 } from './core/fulltrack.js';
import { StreamPlayer } from './audio/player.js';
import { LayerConfig, detectSongSet, SONG_LAYER_CHANNELS } from './core/layers.js';
import { Library } from './library.js';
import { VabHdr } from './core/libsd.js';
import { Visualizer } from './viz/visualizer.js';
import { exportMidi } from './export/midiExport.js';
import { exportSf2 } from './export/sf2Export.js';
import { encodeFlac } from './export/flacEncoder.js';
import { encodeMp3 } from './export/mp3Export.js';
import { encodeWav } from './export/wav.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

const SAMPLE_RATE = 44100;
const START_LEAD = 1.05;        // seconds of lead before playback starts (must
                                // exceed the 1 s chunk seal so the first source
                                // starts at its scheduled time, not "now")
const STREAM_HORIZON = 30;      // streaming (loop-on) renders stay this far
                                // ahead of the playhead; the seek slider's
                                // right edge reaches this far beyond the
                                // playhead while a stream is still rendering
                                // (a seek there races the render — video-buffer
                                // style; ~26x realtime makes the wait short)
const CACHE_MAX_BYTES = 192 * 1024 * 1024;

const state = {
  lib: null,             // Library
  currentId: null,       // playing/selected file id
  currentSet: 0,
  mode: 'hw',
  loop: false,
  volume: 0.9,
  shuffle: false,
  repeat: 'off',
  layerMask: 0x7F,
  authored: false,
  cache: new Map(),      // key -> {rendered, lastUsed}
  _render: null,         // in-flight playback render
  _exportRender: null,   // in-flight export render (independent flight)
  pendingRestore: null,  // {pos, playing} held across an in-flight re-render
  pendingSeek: null,     // frames — a seek beyond the frontier, waiting for data
  gen: 0,
  rendering: false,
  renderingGen: 0,
  ctx: null,
  player: null,
  raf: 0,
  seeking: false,
  frontier: 0,           // frames rendered for the current stream
  pinnedRendered: null,  // the currently-playing rendered object (never evicted)
};

let viz;
let vizSong = null;

// ---------------------------------------------------------------- utils
function fmtTime(s) {
  if (!Number.isFinite(s)) return '0:00';
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${m}:${ss.toString().padStart(2, '0')}`;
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

// ---------------------------------------------------------------- library/ui
function currentPlaylist() { return state.lib ? state.lib.currentPlaylist() : null; }
function currentTrack() {
  const pl = currentPlaylist();
  if (!pl || !state.currentId || !pl.items.includes(state.currentId)) return null;
  return state.lib.files.get(state.currentId) || null;
}
function playlistTracks() {
  const pl = currentPlaylist();
  if (!pl) return [];
  return pl.items.map(id => state.lib.files.get(id)).filter(Boolean);
}

function addFiles(files) {
  (async () => {
    const { added, rejects } = await state.lib.addFiles(files);
    if (added.length) {
      renderPlaylistBar();
      renderPlaylist();
      toast(added.length > 1
        ? `Added ${added.length} tracks${rejects.length ? ' · ' + rejects[0] : ''}`
        : `Added ${added[0].name}${rejects.length ? ' · ' + rejects[0] : ''}`);
      if (!state.currentId || !currentTrack()) select(added[0].id);
    } else if (rejects.length) {
      toast(rejects[0], 'bad');
    }
  })();
}

function removeCurrentFromPlaylist(id) {
  const pl = currentPlaylist();
  if (!pl) return;
  (async () => {
    const wasCurrent = id === state.currentId;
    if (wasCurrent) {
      state.gen++;
      cancelInFlightRender();
      if (state.player) state.player.stop();
      state.pendingRestore = null;
      state.pendingSeek = null;
      state.cache.delete(renderKeyFor(id));
      state.currentId = null;
    }
    const { deletedFile } = await state.lib.removeTrack(pl.id, id);
    if (wasCurrent) {
      const tracks = playlistTracks();
      if (tracks.length) select(tracks[Math.min(tracks.length - 1, playlistIndexBefore(pl, id))].id);
      else clearNowPlaying();
    }
    renderPlaylistBar();
    renderPlaylist();
    if (deletedFile) toast('Track deleted');
  })();
}
function playlistIndexBefore(pl, id) {
  const i = pl.items.indexOf(id);
  return Math.max(0, i - 1);
}

function clearNowPlaying() {
  $('#trackTitle').textContent = '—';
  $('#trackMeta').textContent = '';
  $('#layerPanel').innerHTML = '';
  viz.setSong({ events: [], duration: 0.001, snapshots: [] });
  vizSong = null;
  updateTransport();
}

function trackRowClass(t) {
  let cls = 'track';
  if (t.id === state.currentId) cls += ' active';
  if (t.id === state.currentId && state.player && state.player.playing) cls += ' playing';
  return cls;
}

function renderPlaylist() {
  const el = $('#playlist');
  wireRenameDelegate();
  // an inline rename is open — rebuilding the list would destroy its input
  if (el.querySelector('.renaming')) return;
  const tracks = playlistTracks();
  $('#plCount').textContent = tracks.length ? `${tracks.length}` : '';
  if (!tracks.length) {
    el.innerHTML = '<div class="empty">Drop .KDT + .VAB pairs</div>';
    return;
  }
  el.innerHTML = '';
  tracks.forEach((t, i) => {
    const row = document.createElement('div');
    row.className = trackRowClass(t);
    row.dataset.id = t.id;
    const dur = t.duration ? fmtTime(t.duration) : '';
    // The row itself must NOT be draggable: Chromium suppresses dblclick on
    // draggable subtrees (the 2nd mousedown becomes a drag gesture), which
    // made dblclick-to-rename impossible. Reordering uses the grip handle.
    row.innerHTML = `
      <span class="grip" draggable="true" title="drag to reorder">⠿</span>
      <span class="tnum">${i + 1}</span>
      <span class="tname" title="${esc(t.name)}">${esc(t.name)}</span>
      <span class="eq"><i></i><i></i><i></i></span>
      <span class="tmeta">${dur}</span>
      <button class="tren" title="rename">✎</button>
      <button class="tdel" title="remove">✕</button>`;
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('tdel')) { removeCurrentFromPlaylist(t.id); return; }
      if (e.target.classList.contains('tren')) { startRename(row, t); return; }
      if (row.querySelector('.renaming')) return;         // inline rename in progress
      if (t.id === state.currentId) { togglePlayPause(); return; }   // current row: toggle, no rebuild
      select(t.id);
      playFrom(0);
    });

    row.addEventListener('dragstart', (e) => {
      // only the grip initiates a reorder (files arriving on the row are adds)
      if (!e.target.classList.contains('grip')) { e.preventDefault(); return; }
      e.dataTransfer.setData('text/plain', String(t.id));
      e.dataTransfer.effectAllowed = 'move';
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
      const fromId = e.dataTransfer.getData('text/plain');
      if (state.lib.files.has(fromId) && fromId !== t.id) {
        const pl = currentPlaylist();
        const wasCurrent = state.currentId;
        state.lib.moveTrack(pl.id, fromId, t.id).then(() => { renderPlaylist(); updateTransport(); });
      }
    });
    el.appendChild(row);
  });
}

// In-place active/playing class sync — used instead of renderPlaylist() for
// pure state changes (select, play/pause, render completion). A full rebuild
// between the two presses of a double-click suppresses Chromium's dblclick
// dispatch (the renamed target node is detached), which is why dblclick-rename
// never fired; state changes must NOT rebuild the list.
function updateRowClasses() {
  const playing = !!(state.player && state.player.playing);
  document.querySelectorAll('#playlist .track').forEach(row => {
    const isCur = row.dataset.id === state.currentId;
    row.classList.toggle('active', isCur);
    row.classList.toggle('playing', isCur && playing);
  });
}

// dblclick-to-rename is DELEGATED (the row elements are rebuilt on every
// renderPlaylist; a per-row listener dies with the node it was attached to)
function wireRenameDelegate() {
  const el = $('#playlist');
  if (el.__renameDelegate) return;
  el.__renameDelegate = true;
  el.addEventListener('dblclick', (e) => {
    const rowEl = e.target.closest ? e.target.closest('.track') : null;
    if (!rowEl) return;
    if (e.target.closest && e.target.closest('.tdel,.tren,.grip')) return;
    if (rowEl.querySelector('.renaming')) return;
    const rec = state.lib.files.get(rowEl.dataset.id);
    if (rec) startRename(rowEl, rec);
  });
}

function startRename(row, t) {
  const nameEl = row.querySelector('.tname');
  if (!nameEl || row.querySelector('.renaming')) return;
  const input = document.createElement('input');
  input.className = 'renaming';
  input.value = t.name;
  input.setAttribute('aria-label', 'rename track');
  nameEl.replaceWith(input);
  row.classList.add('renaming-row');
  input.focus();
  input.select();
  let committed = false;
  const commit = (save) => {
    if (committed) return;
    committed = true;
    const v = input.value.trim();
    try { input.replaceWith(nameEl); } catch (e) {}
    row.classList.remove('renaming-row');
    if (save && v && v !== t.name) {
      state.lib.renameTrack(t.id, v).then(() => {
        renderPlaylist();
        if (t.id === state.currentId) { $('#trackTitle').textContent = v; }
        toast('Renamed');
      });
    } else {
      renderPlaylist();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit(true);
    else if (e.key === 'Escape') commit(false);
    e.stopPropagation();
  });
  input.addEventListener('blur', () => commit(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

function renderPlaylistBar() {
  const sel = $('#plSelect');
  const pls = state.lib.playlists;
  const cur = currentPlaylist();
  sel.innerHTML = pls.map(p => `<option value="${p.id}" ${p.id === cur?.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  $('#plDel').disabled = pls.length <= 1;
  $('#plCount').textContent = currentPlaylist()?.items.length ? `${currentPlaylist().items.length}` : '';
}

// ---------------------------------------------------------------- playback
function ensureAudio() {
  if (!state.ctx) {
    state.ctx = new (window.AudioContext || window.webkitAudioContext)();
    state.player = new StreamPlayer(state.ctx);
    state.player.setVolume(state.volume);
    state.player.onended = () => {
      if (state.repeat === 'one') { playFrom(0); return; }
      if (state.repeat === 'all') { next(true); return; }
      if (nextIndexAhead()) { next(true); return; }
      cancelRaf();
      updateTransport();
      updateRowClasses();
    };
    viz.attachAnalyser(state.player.analyser);
  }
  if (state.ctx.state === 'suspended') state.ctx.resume();
  return state.ctx;
}

function currentLayerConfig() {
  return new LayerConfig(state.currentSet, state.layerMask, state.authored);
}

function renderKeyFor(id) {
  const t = id ? state.lib.files.get(id) : null;
  if (!t) return null;
  return `${state.mode}|${state.authored ? 1 : 0}|${state.layerMask}|${state.loop ? 1 : 0}|${t.id}`;
}
function renderKey() { return renderKeyFor(state.currentId); }
function exportKeyFor(id) {
  const t = id ? state.lib.files.get(id) : null;
  if (!t) return null;
  return `${state.mode}|${state.authored ? 1 : 0}|${state.layerMask}|0|${t.id}`;
}

function setRowStatus(id, text) {
  const row = $(`#playlist .track[data-id="${id}"]`);
  if (!row) return;
  const meta = row.querySelector('.tmeta');
  if (meta) meta.textContent = text;
}

function cancelInFlightRender() {
  if (state._render) {
    state._render.signal.cancelled = true;
    state._render = null;
  }
}

function cachePut(key, rendered) {
  state.cache.set(key, { rendered, lastUsed: Date.now() });
  // LRU eviction by byte budget (never the pinned/current render)
  let total = 0;
  for (const e of state.cache.values()) total += e.rendered.pcm.length * 4;
  while (total > CACHE_MAX_BYTES && state.cache.size > 1) {
    let oldest = null, oldestT = Infinity;
    for (const [k, e] of state.cache) {
      if (e.rendered === state.pinnedRendered) continue;
      if (e.lastUsed < oldestT) { oldestT = e.lastUsed; oldest = k; }
    }
    if (!oldest) break;
    total -= state.cache.get(oldest).rendered.pcm.length * 4;
    state.cache.delete(oldest);
  }
}
function cacheGet(key) {
  const e = state.cache.get(key);
  if (e) { e.lastUsed = Date.now(); return e.rendered; }
  return null;
}

/** Per-step throttle for loop-ON streaming renders: keep STREAM_HORIZON
 *  ahead of the playhead (and race to any pending seek beyond the frontier).
 *  Semantics: the gate RELEASES the render when it is BEHIND the target
 *  (frontier < need) and IDLES it while it is far enough AHEAD. The previous
 *  polarity (`frontier >= need → return`) deadlocked at startup: frontier=0
 *  could never reach the target because the render itself was gated — the
 *  E2E loop-on case H2 never started playing (proven live). */
function makeGate(signal) {
  return async () => {
    for (;;) {
      if (signal.cancelled) return;
      const p = state.player;
      if (!p) return;
      const frontier = p.totalFrames;
      // race targets: a pending seek OR a pending paused-restore beyond the
      // frontier (the restore's position can be far past the parked playhead
      // — playFromPaused zeroes it — audit K1: without this the render parked
      // at the horizon and a restore >30 s never arrived, bricking playback)
      const raceTo = Math.max(
        state.pendingSeek != null ? state.pendingSeek : 0,
        state.pendingRestore ? Math.round(state.pendingRestore.pos * SAMPLE_RATE) : 0
      );
      if (raceTo > frontier) return;              // race there unthrottled
      // the horizon anchors to the EFFECTIVE position: during a paused
      // re-render the player's positionSeconds is 0 (stream reset), so the
      // restore position must carry the anchor (same K1 fix)
      const basePos = state.pendingRestore ? state.pendingRestore.pos : p.positionSeconds;
      const need = Math.round(basePos * SAMPLE_RATE) + Math.round(STREAM_HORIZON * SAMPLE_RATE);
      if (frontier < need) return;         // behind the target → render on
      await new Promise(r => setTimeout(r, 120));   // ahead → idle
    }
  };
}

/** The seek slider's span end. A completed render spans its full duration;
 *  a still-streaming render extends STREAM_HORIZON beyond the playhead so the
 *  slider reaches where the user wants to go — a target beyond the rendered
 *  frontier becomes a pending seek the render races to (the input handler,
 *  the raf knob writer and refreshPausedDisplay MUST share this mapping or
 *  the knob fights the drag). */
function seekSpanEnd(p) {
  return p.complete ? p.duration : Math.max(p.duration, p.positionSeconds + STREAM_HORIZON);
}

/** The render entry for a track; returns the in-flight record. */
function startTrackRender(t, { loop, streaming, gate, onFrontier, onLiveEvents, onSnapshot, signal, onProgress, onYield }) {
  const capKeyOff = loop && streaming;   // player streams end gracefully at the cap
  if (t.kind === 'ambient') {
    return renderAmbient({
      vab: t._bytes.vab, depth: t.ambient ? t.ambient.depth : null,
      mode: state.mode, loop, streaming, gate, capKeyOff,
      onFrontier, onLiveEvents, onSnapshot, signal, onProgress, onYield,
    });
  }
  return renderFullTrack({
    kdt: t._bytes.kdt, vab: t._bytes.vab, layerConfig: currentLayerConfig(),
    mode: state.mode, loop, streaming, gate, capKeyOff,
    onFrontier, onLiveEvents, onSnapshot, signal, onProgress, onYield,
  });
}

async function hydrateTrack(t) {
  if (t._bytes) return t._bytes;
  t._bytes = await state.lib.hydrate(t.id);
  return t._bytes;
}

/** Play the current track from `sec`. Supersedes any in-flight render. */
async function playFrom(sec) {
  const t = currentTrack();
  if (!t) return;
  ensureAudio();
  const gen = ++state.gen;
  cancelInFlightRender();
  if (state.player) state.player.stop();
  state.pendingSeek = null;
  try {
    await hydrateTrack(t);
    if (state.gen !== gen) return;
    const key = renderKey();
    const wantLoop = state.loop;

    // cache hit: full render already available
    const cached = wantLoop ? null : cacheGet(key);
    if (cached) {
      if (vizSong !== cached) { viz.setSong(cached); vizSong = cached; }
      state.pinnedRendered = cached;
      state.player.load(cached);
      state.player.setVolume(state.volume);
      state.player.play(sec || 0);
      applyAfterPlay(cached, sec);
      return;
    }

    // (re)render — streamed; playback starts after the first lead
    const signal = { cancelled: false };
    const trackId = t.id;
    const leadFrames = Math.round(START_LEAD * SAMPLE_RATE);
    let leadResolve = null;
    const leadPromise = new Promise(r => { leadResolve = r; });
    const events = [];
    const snapshots = [];
    let liveObj = null;
    const ensureLive = () => {
      if (!liveObj) {
        liveObj = { pcm: null, sampleRate: SAMPLE_RATE, duration: 0, loop: null, events, snapshots, kind: t.kind, engine: state.mode };
        viz.setSong(liveObj);
        vizSong = liveObj;
      }
      return liveObj;
    };
    setStatus('rendering…');
    setRowStatus(trackId, '…');
    state.rendering = true;
    state.renderingGen = gen;
    updateTransport();
    const onFrontier = (chunk, total) => {
      if (state.gen !== gen) return;
      state.frontier = total;
      state.player.append(chunk);
      // the live viz object's duration grows with the frontier (otherwise the
      // piano roll stays blind during streamed playback — pixel-audit finding)
      if (liveObj) { liveObj.duration = total / SAMPLE_RATE; viz.setDuration(liveObj.duration); }
      if (state.pendingSeek != null && total >= state.pendingSeek) {
        const target = state.pendingSeek / SAMPLE_RATE;
        const wasPlaying = state.pendingSeekPlaying;
        state.pendingSeek = null;
        state.pendingSeekPlaying = false;
        setStatus('ready');
        if (wasPlaying) { state.player.play(target); startRaf(); updateTransport(); }
        else { state.player.seek(target); refreshPausedDisplay(target); }
      }
      if (total >= leadFrames) leadResolve();
    };
    const promise = startTrackRender(t, {
      loop: wantLoop, streaming: wantLoop, gate: wantLoop ? makeGate(signal) : null,
      signal,
      onFrontier,
      onLiveEvents: (evs) => {
        if (state.gen !== gen) return;
        events.push(...evs);
        const fresh = !liveObj;
        ensureLive();                                   // first time: setSong ingests ALL events
        if (!fresh) viz.appendEvents(evs);              // afterwards: append only the delta
      },
      onSnapshot: (s) => { if (state.gen === gen) { snapshots.push(s); ensureLive(); } },
      onProgress: (p) => {
        if (state.gen !== gen) return;
        setRowStatus(trackId, p.phase === 'tail' ? 'tail…' : fmtTime(p.seconds));
        setStatus(p.phase === 'tail' ? 'release tail…' : 'rendering ' + fmtTime(p.seconds));
      },
      onYield: () => new Promise(r => setTimeout(r, 0)),
    });
    state._render = { key, gen, signal, promise };
    state.frontier = 0;

    // wait for the first lead (or completion)
    const done = promise.then(rendered => {
      if (state._render && state._render.promise === promise) state._render = null;
      if (state.gen !== gen) return rendered;
      state.player.setComplete();
      // a pending seek past the FINITE end (loop-off of a deep loop-on
      // position): the once-through content can never reach it — restart the
      // pass from the top instead of buffering forever
      if (state.pendingSeek != null && state.pendingSeek >= state.player.totalFrames) {
        const wasPlaying = state.pendingSeekPlaying;
        state.pendingSeek = null;
        state.pendingSeekPlaying = false;
        setStatus('ready');
        if (wasPlaying) { state.player.play(0); startRaf(); updateTransport(); }
        else { state.player.seek(0); refreshPausedDisplay(0); }
      }
      if (!wantLoop) {
        // B20 fix: pin the now-current render BEFORE cachePut — otherwise the
        // LRU can evict the just-cached entry (it was not pinned), forcing a
        // full re-render on the next replay of this track.
        state.pinnedRendered = rendered;
        cachePut(key, rendered);
        t.duration = rendered.duration;
        setRowStatus(trackId, fmtTime(rendered.duration));
      } else {
        t.duration = null; // unbounded
        setRowStatus(trackId, '∞');
      }
      if (state.renderingGen === gen) { state.rendering = false; setStatus('ready'); updateTransport(); }
      updateRowClasses();
      return rendered;
    }, e => {
      if (state._render && state._render.promise === promise) state._render = null;
      if (e && e.message === 'render cancelled') {
        if (state.renderingGen === gen) { state.rendering = false; }
        return null;
      }
      throw e;
    });
    await Promise.race([leadPromise, done.catch(() => {})]);
    if (state.gen !== gen) return;
    if (state.player.totalFrames > 0 && !state.player.playing) {
      const target = (sec || 0) * SAMPLE_RATE;
      if (target > state.player.totalFrames) {
        state.pendingSeek = Math.round(target);
        state.pendingSeekPlaying = true;
        setStatus('buffering…');
        updateTransport();
      } else {
        state.player.play(sec || 0);
      }
    }
    state.pendingRestore = null;
    applyAfterPlay(null, sec);
    startRaf();
    // B5 fix: playback has begun — the UI must not keep showing '…'/'rendering'
    // while the (possibly unbounded) stream render continues in the background;
    // loop-on streams stay in `rendering` for up to the 480 s cap otherwise.
    if (state.renderingGen === gen && state.player.playing) {
      state.rendering = false;
      setStatus('ready');
      updateTransport();
    }
    done.catch(e => {
      if (e && e.message === 'render cancelled') return;
      console.error(e);
      toast('Playback failed: ' + (e && e.message ? e.message : e), 'bad');
      if (state.renderingGen === gen) { state.rendering = false; updateTransport(); }
    });
  } catch (e) {
    if (e && e.message === 'render cancelled') return;
    console.error(e);
    toast('Playback failed: ' + (e && e.message ? e.message : e), 'bad');
    if (state.renderingGen === gen) { state.rendering = false; updateTransport(); }
  }
}

function applyAfterPlay(rendered, sec) {
  $('#seek').disabled = false;
  const t = currentTrack();
  const dur = rendered ? rendered.duration : (t && t.duration) || state.player.duration;
  $('#timeTotal').textContent = state.player.complete ? fmtTime(dur) : '∞';
  $('#seek').max = 1000;
  setStatus('ready');
  updateTransport();
  updateRowClasses();
  startRaf();
}

function refreshPausedDisplay(pos) {
  const p = state.player;
  const floor = p ? p.seekFloorSeconds : 0;
  const end = p ? seekSpanEnd(p) : Math.max(0.001, pos);
  $('#timeNow').textContent = fmtTime(pos);
  $('#seek').value = Math.round(Math.min(1, Math.max(0, (pos - floor) / Math.max(0.001, end - floor))) * 1000);
  viz.render(pos);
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
  state.rendering = false;
  state.pendingRestore = null;
  state.pendingSeek = null;
  setStatus('ready');
  cancelRaf();
  updateTransport();
  updateRowClasses();
}

// ---------------------------------------------------------------- next/prev
function nextIndexAhead() {
  const pl = currentPlaylist();
  if (!pl) return false;
  const i = pl.items.indexOf(state.currentId);
  return i >= 0 && i < pl.items.length - 1;
}
function pickNextIndex() {
  const items = currentPlaylist()?.items || [];
  const n = items.length;
  const cur = items.indexOf(state.currentId);
  if (n <= 1) return cur >= 0 ? cur : -1;
  if (state.shuffle) {
    let i;
    do { i = Math.floor(Math.random() * n); } while (i === cur);
    return i;
  }
  return (cur + 1) % n;
}
function next(auto = false) {
  const items = currentPlaylist()?.items || [];
  if (!items.length) return;
  const i = pickNextIndex();
  if (i < 0) return;
  select(items[i]);
  playFrom(0);
}
function prev() {
  const items = currentPlaylist()?.items || [];
  if (!items.length) return;
  if (state.player && state.player.positionSeconds > 3) {
    state.player.seek(0);
    return;
  }
  const n = items.length;
  const cur = items.indexOf(state.currentId);
  select(items[(cur - 1 + n) % n]);
  playFrom(0);
}

function select(id) {
  const t = state.lib.files.get(id);
  if (!t) return;
  if (id !== state.currentId) {
    stopSourcesOnly();
    state.currentId = id;
    state.pendingSeek = null;
  }
  state.currentSet = detectSongSet(t.stem);
  if (state.lib) state.lib.setMeta('currentTrackId', id);
  $('#trackTitle').textContent = t.name;
  $('#trackMeta').textContent = t.kind === 'ambient' ? 'ambient' : '';
  buildLayerPanel();
  updateRowClasses();
  updateTransport();
}

// ---------------------------------------------------------------- transport
function updateTransport() {
  const playing = state.player && state.player.playing;
  const btn = $('#btnPlay');
  btn.textContent = state.rendering ? '…' : (playing ? '❚❚' : '▶');
  btn.disabled = !state.currentId;
  $('#btnNext').disabled = $('#btnPrev').disabled = !(currentPlaylist()?.items.length);
  const rep = { off: '↻', one: '↻¹', all: '↻∞' }[state.repeat];
  $('#btnRepeat').textContent = rep;
  $('#btnRepeat').setAttribute('aria-pressed', state.repeat !== 'off' ? 'true' : 'false');
  $('#btnShuffle').setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');
  $('#btnLoop').setAttribute('aria-pressed', state.loop ? 'true' : 'false');
}

function togglePlayPause() {
  // blocked while a paused re-render has not yet restored its position: the
  // player stream was reset (playFromPaused stop()) and _pausePos is 0, so a
  // resume here would restart from 0 instead of the held position
  if (state.rendering && (!state.player || !state.player.totalFrames || state.pendingRestore)) return;
  if (state.player && state.player.playing) {
    state.player.pause();
    cancelRaf();
    updateTransport();
    updateRowClasses();
    return;
  }
  if (state.player && state.player.totalFrames > 0) {
    state.player.play();          // resume from the paused position
    updateTransport();
    updateRowClasses();
    startRaf();
    return;
  }
  playFrom(0);
}

// ---------------------------------------------------------------- render loop
function startRaf() {
  cancelAnimationFrame(state.raf);
  let lastTrim = 0;
  const tick = () => {
    const p = state.player;
    if (!p || !p.totalFrames) return;
    const pos = p.positionSeconds;
    // while a seek waits for the frontier, display the TARGET (the user's
    // intent) — the knob and clock must not snap back to the stale position
    // (the audio continues at the old spot until the frontier arrives)
    const disp = state.pendingSeek != null ? state.pendingSeek / SAMPLE_RATE : pos;
    $('#timeNow').textContent = fmtTime(disp);
    if (!state.seeking && p.duration > 0) {
      const floor = p.seekFloorSeconds;
      const end = seekSpanEnd(p);
      $('#seek').value = Math.round(Math.min(1, Math.max(0, (disp - floor) / Math.max(0.001, end - floor))) * 1000);
      $('#timeTotal').textContent = p.complete ? fmtTime(p.duration) : '∞';
    }
    viz.render(disp);
    // trim viz data behind the retention window for streaming tracks
    if (!p.complete && pos - lastTrim > 30) {
      lastTrim = pos;
      if (viz.trimBefore) viz.trimBefore(Math.max(0, pos - 120));
    }
    state.raf = requestAnimationFrame(tick);
  };
  state.raf = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- layer panel
function buildLayerPanel() {
  const el = $('#layerPanel');
  el.innerHTML = '';
  const t = currentTrack();
  const set = state.currentSet;
  if (!t || t.kind === 'ambient' || !set) {
    el.innerHTML = '';
    $('#layersWrap').style.display = t && t.kind === 'kdt' && set ? '' : 'none';
    return;
  }
  $('#layersWrap').style.display = '';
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
    : `<span class="laychk">—</span>`;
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

/** Layer/authored/mode/loop changes re-render and restore the position. */
function rerenderIfLoaded() {
  // proceed when a stream is loaded OR a paused re-render holds the position
  // intent (the player stream is empty while that render races — without the
  // pendingRestore clause a second settings change during the race was
  // silently IGNORED)
  if (!state.player || (!state.player.totalFrames && !state.pendingRestore)) return;
  const t = currentTrack();
  if (!t) return;
  const prior = state.pendingRestore;
  // B4 fix: an active pendingSeek (a seek still waiting for the frontier) is
  // the user's LATEST position intent — it must survive the re-render, not be
  // replaced by the stale pre-seek position.
  const pos = prior ? prior.pos
    : (state.pendingSeek != null ? state.pendingSeek / SAMPLE_RATE : state.player.positionSeconds);
  const wasPlaying = prior ? prior.playing : (state.pendingSeek != null ? state.pendingSeekPlaying : state.player.playing);
  state.pendingRestore = { pos, playing: wasPlaying };
  state.pendingSeek = null;
  if (wasPlaying) {
    playFrom(pos);
  } else {
    playFromPaused(pos);
  }
}

async function playFromPaused(pos) {
  const t = currentTrack();
  if (!t) return;
  ensureAudio();
  const gen = ++state.gen;
  cancelInFlightRender();
  try {
    await hydrateTrack(t);
    if (state.gen !== gen) return;
    const key = renderKey();
    const cached = state.loop ? null : cacheGet(key);
    if (cached) {
      if (vizSong !== cached) { viz.setSong(cached); vizSong = cached; }
      state.player.load(cached);
      state.player.seek(pos);
      state.pendingRestore = null;
      updateAfterPausedLoad(cached);
      return;
    }
    const signal = { cancelled: false };
    // the player MUST start empty for the fresh render — without the reset the
    // new stream CONCATENATES onto the previous one (paused loop-off after a
    // loop-on stream gave 146 s of audio on an 83 s track; the restore then
    // landed at the wrong audio). playFrom already resets via stop().
    if (state.player) state.player.stop();
    setStatus('rendering…');
    state.rendering = true;
    state.renderingGen = gen;
    const events = [];
    const snapshots = [];
    const liveObj = { pcm: null, sampleRate: SAMPLE_RATE, duration: 0, loop: null, events, snapshots, kind: t.kind, engine: state.mode };
    viz.setSong(liveObj);
    vizSong = liveObj;
    const promise = startTrackRender(t, {
      loop: state.loop, streaming: state.loop, gate: state.loop ? makeGate(signal) : null, signal,
      onFrontier: (chunk, total) => {
        if (state.gen !== gen) return;
        state.frontier = total;
        state.player.append(chunk);
        liveObj.duration = total / SAMPLE_RATE;   // keep the roll window live
        viz.setDuration(liveObj.duration);
        // a drag during the race (pendingSeek) applies here exactly as in
        // playFrom — without this branch the seek was silently dropped with a
        // permanent clock/audio desync (audit K2)
        if (state.pendingSeek != null && total >= state.pendingSeek) {
          const target = Math.min(state.pendingSeek / SAMPLE_RATE,
                                  (state.player.totalFrames - 1) / SAMPLE_RATE);
          const wasPlaying = state.pendingSeekPlaying;
          state.pendingSeek = null;
          state.pendingSeekPlaying = false;
          setStatus('ready');
          if (wasPlaying) { state.player.play(target); startRaf(); updateTransport(); }
          else { state.player.seek(target); refreshPausedDisplay(target); }
        }
        // a user drag during the race (pendingSeek/pendingRestore cleared by
        // the drag handlers) is the NEWER position intent — the restore branch
        // only fires while no drag has superseded it
        if (state.pendingRestore && total >= Math.round(state.pendingRestore.pos * SAMPLE_RATE)) {
          const pp = state.pendingRestore.pos;
          state.pendingRestore = null;
          state.player.seek(pp);
          updateAfterPausedLoad(null);
          setRowStatus(t.id, state.loop ? '∞' : fmtTime(total / SAMPLE_RATE));
          // the paused loop-ON render continues in the background, but the
          // user-visible work is DONE once the restore lands — the transport
          // must not show '…' for the rest of the stream (audit K7, the B5
          // fix's paused-path counterpart)
          if (state.renderingGen === gen) { state.rendering = false; setStatus('ready'); updateTransport(); }
        }
      },
      onLiveEvents: (evs) => { if (state.gen === gen) { events.push(...evs); viz.appendEvents(evs); } },
      onSnapshot: (s) => { if (state.gen === gen) snapshots.push(s); },
      onProgress: (p) => { if (state.gen === gen) setStatus(p.phase === 'tail' ? 'release tail…' : 'rendering ' + fmtTime(p.seconds)); },
      onYield: () => new Promise(r => setTimeout(r, 0)),
    });
    state._render = { key, gen, signal, promise };
    const rendered = await promise;
    if (state.gen !== gen) return;
    state.player.setComplete();
    // a restore/seek position past the FINITE end (loop-off of a deep
    // loop-on position): consume the intent — restart the once-through pass
    // from the top (pre-fix the intent was silently dropped: stuck restore,
    // position reset to 0 with a stale pendingRestore blocking nothing)
    const stuckRestore = state.pendingRestore
      && Math.round(state.pendingRestore.pos * SAMPLE_RATE) >= state.player.totalFrames;
    const stuckSeek = state.pendingSeek != null && state.pendingSeek >= state.player.totalFrames;
    if (stuckRestore || stuckSeek) {
      state.pendingRestore = null;
      state.pendingSeek = null;
      state.pendingSeekPlaying = false;
      state.player.seek(0);
      updateAfterPausedLoad(null);
    }
    if (!state.loop) { cachePut(key, rendered); t.duration = rendered.duration; }
    updateAfterPausedLoad(null);
    if (state.renderingGen === gen) { state.rendering = false; setStatus('ready'); updateTransport(); }
    setRowStatus(t.id, state.loop ? '∞' : fmtTime(t.duration || 0));
    updateRowClasses();
  } catch (e) {
    if (e && e.message === 'render cancelled') {
      // mirror playFrom's cancel path: the generation owner must clear the
      // rendering flag or a superseded paused render leaves the transport
      // showing '…' forever (audit K6a)
      if (state.renderingGen === gen) { state.rendering = false; setStatus('ready'); updateTransport(); }
      return;
    }
    console.error(e);
    toast('Re-render failed: ' + (e && e.message ? e.message : e), 'bad');
    if (state.renderingGen === gen) { state.rendering = false; updateTransport(); }
  }
}
function updateAfterPausedLoad(rendered) {
  $('#seek').disabled = false;
  $('#seek').max = 1000;
  setStatus('ready');
  updateTransport();
  updateRowClasses();
  viz.render(state.player.positionSeconds);
}

// ---------------------------------------------------------------- exports
async function doExport() {
  const t = currentTrack();
  if (!t) { toast('Load a track first', 'bad'); return; }
  const fmt = $('#expFormat').value;
  const quality = $('#expQuality').value;
  const scope = $('#expScope').value;
  const lc = currentLayerConfig();
  try {
    await hydrateTrack(t);
    setStatus('exporting…');
    await new Promise(r => setTimeout(r, 30));
    if (fmt === 'mid') {
      if (t.kind !== 'kdt') { setStatus('MIDI export needs a KDT track'); return; }
      const bytes = exportMidi(t._bytes.kdt, { tempoMode: $('#expTempoMode').value, layerConfig: lc });
      download(bytes, `${t.name}.mid`, 'audio/midi');
      setStatus(`exported ${t.name}.mid`);
      return;
    }
    if (fmt === 'sf2') {
      const bytes = exportSf2(t._bytes.vab, { name: t.name });
      download(bytes, `${t.name}.sf2`, 'audio/soundfont');
      setStatus(`exported ${t.name}.sf2`);
      return;
    }
    // audio formats: the FINITE (loop-off) full-track render
    const trackId = t.id;
    const key = exportKeyFor(t.id);
    let rendered = cacheGet(key);
    if (!rendered) {
      if (state._exportRender && state._exportRender.key === key && !state._exportRender.signal.cancelled) {
        rendered = await state._exportRender.promise;
      } else {
        if (state._exportRender) state._exportRender.signal.cancelled = true;
        const signal = { cancelled: false };
        const wantLoop = false;    // exports always use the finite render
        const promise = startTrackRender(t, {
          loop: wantLoop, streaming: false, gate: null, signal,
          onYield: () => new Promise(r => setTimeout(r, 0)),
        });
        state._exportRender = { key, signal, promise };
        setStatus('rendering (full)…');
        rendered = await promise;
        if (state._exportRender && state._exportRender.promise === promise) state._exportRender = null;
      }
      cachePut(key, rendered);
      t.duration = rendered.duration;
      renderPlaylist();
    }
    const nowT = currentTrack();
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
    setStatus(`exported ${t.name}.${ext} (${fmtTime(secs)})`);
  } catch (e) {
    if (e && e.message === 'render cancelled') { setStatus('export cancelled'); return; }
    console.error(e);
    toast('Export failed: ' + e.message, 'bad');
    setStatus('export failed');
  }
}

function download(bytes, name, mime = 'application/octet-stream') {
  const blob = new Blob([bytes], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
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
async function init() {
  viz = new Visualizer($('#vizRoll'), $('#vizVoices'), $('#vizSpec'));
  window.addEventListener('resize', () => { viz.resize(); viz.render(state.player ? state.player.positionSeconds : 0); });

  state.lib = await new Library().open();
  state.mode = state.lib.getMeta('mode', 'hw');
  state.loop = state.lib.getMeta('loop', false);
  state.volume = state.lib.getMeta('volume', 0.9);
  state.shuffle = state.lib.getMeta('shuffle', false);
  state.repeat = state.lib.getMeta('repeat', 'off');
  state.layerMask = state.lib.getMeta('layerMask', 0x7F);
  state.authored = state.lib.getMeta('authored', false);
  $('#volMaster').value = Math.round(state.volume * 100);
  $('#chkAuthored').checked = state.authored;
  $$('#modeHw, #modeModern').forEach(b => {
    const m = b.id === 'modeHw' ? 'hw' : 'modern';
    b.classList.toggle('active', state.mode === m);
    b.setAttribute('aria-pressed', state.mode === m ? 'true' : 'false');
  });
  updateTransport();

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
    state.lib.setMeta('shuffle', state.shuffle);
    updateTransport();
  });
  $('#btnRepeat').addEventListener('click', () => {
    state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
    state.lib.setMeta('repeat', state.repeat);
    updateTransport();
  });
  $('#btnLoop').addEventListener('click', () => {
    state.loop = !state.loop;
    state.lib.setMeta('loop', state.loop);
    updateTransport();
    if (state.player && state.player.totalFrames) rerenderIfLoaded();
  });

  // seek slider
  $('#seek').addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    state.seeking = true;
  });
  ['pointerup', 'pointercancel', 'lostpointercapture', 'contextmenu'].forEach(ev =>
    $('#seek').addEventListener(ev, () => { state.seeking = false; }));
  let seekTimer = 0;
  $('#seek').addEventListener('input', (e) => {
    if (!state.player || !state.player.totalFrames) return;
    const p = state.player;
    const floor = p.seekFloorSeconds;
    const end = seekSpanEnd(p);
    let target = floor + (parseInt(e.target.value, 10) / 1000) * Math.max(0.001, end - floor);
    // a newer drag ALWAYS disarms any armed debounce (audit K4: a within→
    // beyond crossing inside 120 ms left the stale timer armed — it fired the
    // superseded position, then the race jumped again: a double-jump)
    clearTimeout(seekTimer);
    const t = Math.round(target * SAMPLE_RATE);
    if (!p.complete && t > p.totalFrames - 1) {
      if (t <= p.totalFrames) {
        // EXACTLY the frontier (the parked right edge): the last rendered
        // frame already exists — seek there NOW (audit K3: pendingSeek ==
        // frontier idled the gate forever, 'buffering…' stuck while paused)
        const edge = (p.totalFrames - 1) / SAMPLE_RATE;
        state.pendingSeek = null;
        state.pendingRestore = null;   // the drag is the newest position intent
        p.seek(edge);
        if (!p.playing) refreshPausedDisplay(edge);
        return;
      }
      // beyond the rendered frontier: redirect the race IMMEDIATELY — no
      // debounce (nothing audible changes until the frontier arrives), and
      // the raf shows the pending target so the knob never snaps back
      state.pendingSeek = t;
      state.pendingSeekPlaying = p.playing;
      state.pendingRestore = null;   // the drag is the newest position intent
      setStatus('buffering…');
      return;
    }
    // within the frontier: cancel any race, then apply on the debounce (the
    // short delay avoids a source-restart per intermediate drag position).
    // The generation check makes a stale timer a no-op if a re-render or track
    // switch began inside the window (it must not seek a NEW stream or clear
    // a pendingRestore a settings change just captured).
    state.pendingSeek = null;
    if (p.complete && target >= p.duration) target = Math.max(0, p.duration - 0.05);
    const gen = state.gen;
    seekTimer = setTimeout(() => {
      if (state.gen !== gen) return;
      p.seek(target);
      state.pendingRestore = null;   // a drag supersedes a pending restore
      if (!p.playing) refreshPausedDisplay(target);
    }, 120);
  });

  // playlists
  function switchPlaylist(id) {
    if (!state.lib.playlists.some(p => p.id === id)) return;
    state.lib.setMeta('currentPlaylistId', id);
    state.lib.persistMeta();
    // full teardown (audit K6b: the old manual teardown leaked rendering /
    // pendingRestore / pendingSeek — a later settings change could restore a
    // stale position from the PREVIOUS playlist's track)
    stopPlayback();
    state.currentId = null;
    const items = currentPlaylist().items;
    if (items.length) select(items[0]); else clearNowPlaying();
    renderPlaylistBar();
    renderPlaylist();
  }
  $('#plSelect').addEventListener('change', (e) => {
    switchPlaylist(e.target.value);
  });
  $('#plAdd').addEventListener('click', async () => {
    const pl = await state.lib.createPlaylist(`Playlist ${state.lib.playlists.length + 1}`);
    // creating a playlist SWITCHES to it (otherwise the very next rename/
    // delete acts on the previous playlist — E2E K caught rename hitting
    // 'Playlist 1' instead of the just-created 'Playlist 2')
    switchPlaylist(pl.id);
  });
  $('#plRename').addEventListener('click', () => {
    const cur = currentPlaylist();
    if (!cur) return;
    const name = prompt('Playlist name', cur.name);
    if (name && name.trim()) {
      state.lib.renamePlaylist(cur.id, name.trim()).then(() => renderPlaylistBar());
    }
  });
  $('#plDel').addEventListener('click', async () => {
    const cur = currentPlaylist();
    if (!cur || state.lib.playlists.length <= 1) return;
    await state.lib.deletePlaylist(cur.id);
    state.currentId = null;
    const items = currentPlaylist().items;
    if (items.length) select(items[0]); else clearNowPlaying();
    renderPlaylistBar();
    renderPlaylist();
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
    state.lib.setMeta('mode', m);
    if (state.player && state.player.totalFrames) rerenderIfLoaded();
    else updateTransport();
  }));

  $('#volMaster').addEventListener('input', e => {
    state.volume = parseInt(e.target.value, 10) / 100;
    state.lib.setMeta('volume', state.volume);
    if (state.player) state.player.setVolume(state.volume);
  });

  $('#chkAuthored').addEventListener('change', e => {
    state.authored = e.target.checked;
    state.lib.setMeta('authored', state.authored);
    buildLayerPanel();
    if (state.player && state.player.totalFrames) rerenderIfLoaded();
  });

  $('#expFormat').addEventListener('change', updateQualityOptions);
  $('#expScope').addEventListener('change', updateQualityOptions);
  updateQualityOptions();
  $('#btnExport').addEventListener('click', doExport);

  // viz zoom controls (pure view transforms — never touch playback)
  $('#zoomIn').addEventListener('click', () => viz.zoomBy(1 / 1.6));
  $('#zoomOut').addEventListener('click', () => viz.zoomBy(1.6));
  $('#zoomFit').addEventListener('click', () => viz.zoomFit());
  const roll = $('#vizRoll');
  roll.addEventListener('wheel', (e) => {
    if (!e.deltaY) return;
    e.preventDefault();
    viz.zoomBy(e.deltaY > 0 ? 1.25 : 1 / 1.25);
  }, { passive: false });
  let panPtr = null;
  roll.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    panPtr = { x: e.clientX, t0: viz.zoomT0 };
    try { roll.setPointerCapture(e.pointerId); } catch (err) {}
  });
  roll.addEventListener('pointermove', (e) => {
    if (!panPtr) return;
    const w = viz._window();
    const secPerPx = w.span / Math.max(1, roll.clientWidth);
    viz.panBy(-(e.clientX - panPtr.x) * secPerPx);
  });
  ['pointerup', 'pointercancel'].forEach(ev => roll.addEventListener(ev, () => { panPtr = null; }));

  document.addEventListener('keydown', e => {
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
    if (e.target && e.target.closest && e.target.closest('#dropzone')) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlayPause(); }
    if (e.code === 'ArrowRight' && !e.shiftKey && state.player && state.player.totalFrames) {
      const t = state.player.positionSeconds + 5;
      const ok = state.player.seek(t);
      if (ok) {
        state.pendingSeek = null;      // a successful seek supersedes any race
      } else if (!state.player.complete) {
        state.pendingSeek = Math.round(t * SAMPLE_RATE);
        state.pendingSeekPlaying = state.player.playing;
        state.pendingRestore = null;   // the key-seek is the newest position intent
        setStatus('buffering…');
      }
    }
    if (e.code === 'ArrowLeft' && !e.shiftKey && state.player && state.player.totalFrames) {
      if (state.player.seek(Math.max(state.player.seekFloorSeconds, state.player.positionSeconds - 5)))
        state.pendingSeek = null;      // a successful seek supersedes any race
    }
    if (e.code === 'ArrowRight' && e.shiftKey) next(false);
    if (e.code === 'ArrowLeft' && e.shiftKey) prev();
  });

  renderPlaylistBar();
  renderPlaylist();
  const items = currentPlaylist()?.items || [];
  const lastId = state.lib.getMeta('currentTrackId', null);
  if (items.includes(lastId)) select(lastId);
  else if (items.length) select(items[0]);
  if (!items.length) clearNowPlaying();
  updateTransport();
  viz.render(0);
  setStatus('ready');
  window.__state = state;
  window.__viz = viz;   // test/audit introspection
}

window.addEventListener('DOMContentLoaded', () => { init(); });
