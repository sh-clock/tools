// main.js — KDT Player application: dropzone, playlist, transport, exports, viz.

import { HwEngine } from './core/engine.js';
import { RealtimeHwPlayer } from './audio/realtimeHw.js';
import { ModernEngine } from './audio/modernEngine.js';
import { Visualizer } from './viz/visualizer.js';
import { exportMidi } from './export/midiExport.js';
import { exportSf2 } from './export/sf2Export.js';
import { encodeFlac } from './export/flacEncoder.js';
import { encodeMp3 } from './export/mp3Export.js';
import { encodeWav } from './export/wav.js';
import { SEQ_TICK_RATE } from './core/constants.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

const state = {
  playlist: [],       // {id, name, kdt: Uint8Array, vab: Uint8Array, vabName}
  current: -1,
  mode: 'hw',         // 'hw' | 'modern'
  volume: 0.9,
  loop: true,
  layerVolumes: new Uint8Array(16).fill(127),
  authoredMode: false,
  player: null,       // RealtimeHwPlayer
  modern: null,       // ModernEngine
  engine: null,       // HwEngine (current)
  audioCtx: null,
  raf: 0,
  noteOffHookInstalled: false,
};

let viz;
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
    const size = dv.getUint32(4, true);
    const tickdiv = dv.getUint32(8, true);
    const tracks = dv.getUint32(12, true);
    return { magic, size, tickdiv, tracks };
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
function esc(s) { return s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

// ---------------------------------------------------------------- playlist
function addFiles(files) {
  const kdts = [], vabs = [];
  for (const f of files) {
    const upper = f.name.toUpperCase();
    if (upper.endsWith('.KDT')) kdts.push(f);
    else if (upper.endsWith('.VAB') || upper.endsWith('.VH') || upper.endsWith('.VB')) vabs.push(f);
  }
  // concatenate split banks (.VH header + .VB body with matching base names)
  const vhs = vabs.filter(f => f.name.toUpperCase().endsWith('.VH'));
  for (const vh of vhs) {
    const base = baseName(vh.name).toUpperCase();
    const vb = vabs.find(x => x !== vh && x.name.toUpperCase().endsWith('.VB') && baseName(x.name).toUpperCase() === base);
    if (vb) {
      vabs.splice(vabs.indexOf(vh), 1);
      vabs.splice(vabs.indexOf(vb), 1);
      vabs.push({ name: base + '.VAB', _concat: [vh, vb] });
    }
  }
  // pair by same base name first; leftover KDTs/VABs pair in drop order
  const items = [];
  const usedVab = new Set();
  for (const k of kdts) {
    const base = baseName(k.name).toUpperCase();
    let v = vabs.find(x => !usedVab.has(x) && baseName(x.name).toUpperCase() === base);
    if (v) usedVab.add(v);
    items.push({ kdt: k, vab: v });
  }
  const leftoverVabs = vabs.filter(x => !usedVab.has(x));
  for (const item of items) {
    if (!item.vab && leftoverVabs.length) item.vab = leftoverVabs.shift();
  }
  for (const v of leftoverVabs) {
    if (!kdts.length) items.push({ kdt: null, vab: v });
  }
  let added = 0;
  (async () => {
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
      if (!kdtBytes && !vabBytes) continue;
      // validate
      if (kdtBytes) {
        const m = String.fromCharCode(kdtBytes[0], kdtBytes[1], kdtBytes[2], kdtBytes[3]);
        if (m !== 'KDT1' && m !== 'KDT ') {
          toast(`${it.kdt.name}: not a KDT file (magic "${m}")`, 'bad');
          continue;
        }
        if (kdtBytes.length < 0x10) {
          toast(`${it.kdt.name}: KDT file too small (${kdtBytes.length} bytes)`, 'bad');
          continue;
        }
        const dvv = new DataView(kdtBytes.buffer, kdtBytes.byteOffset);
        const tracks = dvv.getUint32(12, true);
        if (tracks > 32) {
          toast(`${it.kdt.name}: invalid track count ${tracks} (max 32)`, 'bad');
          continue;
        }
      }
      if (vabBytes && vabBytes[0] !== 0x70) {
        toast(`${it.vab.name}: not a VAB file`, 'bad');
        continue;
      }
      if (!kdtBytes || !vabBytes) {
        toast(`Need both a .KDT and a .VAB (${it.kdt ? it.kdt.name : it.vab.name} has no pair)`, 'bad');
        continue;
      }
      state.playlist.push({
        id: nextId++,
        name: baseName(it.kdt.name),
        kdt: kdtBytes, vab: vabBytes,
        info: kdtInfo(kdtBytes),
      });
      added++;
    }
    if (added) {
      renderPlaylist();
      toast(`Added ${added} track${added > 1 ? 's' : ''}`, 'ok');
      if (state.current < 0) select(0);
    }
  })();
}

function removeItem(id) {
  const i = state.playlist.findIndex(t => t.id === id);
  if (i < 0) return;
  state.playlist.splice(i, 1);
  if (state.current === i) {
    stopPlayback();
    state.current = state.playlist.length ? Math.min(i, state.playlist.length - 1) : -1;
    if (state.current >= 0) select(state.current);
  }
  else if (state.current > i) state.current--;
  renderPlaylist();
}

function renderPlaylist() {
  const el = $('#playlist');
  if (!state.playlist.length) {
    el.innerHTML = '<div class="empty">Drop .KDT + .VAB pairs here</div>';
    return;
  }
  el.innerHTML = '';
  state.playlist.forEach((t, i) => {
    const row = document.createElement('div');
    row.className = 'track' + (i === state.current ? ' active' : '');
    row.draggable = true;
    row.dataset.id = t.id;
    row.innerHTML = `
      <span class="tnum">${i + 1}</span>
      <span class="tname" title="${esc(t.name)}.KDT + .VAB — ${t.info.tracks} tracks, tickdiv ${t.info.tickdiv}">${esc(t.name)}</span>
      <span class="tmeta">${t.info.tracks}tr</span>
      <button class="tdel" title="remove">✕</button>`;
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('tdel')) { removeItem(t.id); return; }
      select(i);
    });
    row.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', String(t.id)));
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      const dragId = parseInt(e.dataTransfer.getData('text/plain'));
      const from = state.playlist.findIndex(x => x.id === dragId);
      const to = state.playlist.findIndex(x => x.id === t.id);
      if (from >= 0 && to >= 0 && from !== to) {
        const [m] = state.playlist.splice(from, 1);
        state.playlist.splice(to, 0, m);
        if (state.current === from) state.current = to;
        renderPlaylist();
      }
    });
    el.appendChild(row);
  });
}

// ---------------------------------------------------------------- playback
function ensureAudio() {
  if (!state.audioCtx) {
    state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    state.player = new RealtimeHwPlayer(state.audioCtx);
    state.player.onended = () => { if (state.loop) next(); else updateTransport(); };
  }
  if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
  return state.audioCtx;
}

function select(i) {
  if (i < 0 || i >= state.playlist.length) return;
  stopPlayback();
  state.current = i;
  renderPlaylist();
  const t = state.playlist[i];
  $('#trackTitle').textContent = t.name;
  $('#trackMeta').textContent = `${t.info.magic} · ${t.info.tracks} tracks · tickdiv ${t.info.tickdiv} · ${(t.vab.length / 1024).toFixed(0)} KB VAB`;
  buildChannelStrip();
  updateTransport();
}

function buildEngine() {
  const t = state.playlist[state.current];
  const eng = new HwEngine();
  eng.layerVolumes = state.authoredMode ? null : Uint8Array.from(state.layerVolumes);
  eng.load(t.kdt, t.vab);
  eng.play();
  // hook note-offs for the piano roll (key_off has no nullsub hook; observe via
  // the port stat transitions polled in the render loop instead)
  return eng;
}

function play() {
  if (state.current < 0) return;
  const ctx = ensureAudio();
  stopPlayback();
  const t = state.playlist[state.current];

  try {
  if (state.mode === 'hw') {
    state.engine = buildEngine();
    state.engine.onEvents = (evs) => viz.pushEvents(evs, state.player.positionSeconds);
    state.player.setVolume(state.volume);
    state.player.start(state.engine, 0);
    viz.attachAnalyser(state.player.analyser);
  } else {
    const mod = new ModernEngine(ctx);
    mod.layerVolumes = state.authoredMode ? null : Uint8Array.from(state.layerVolumes);
    mod.load(t.kdt, t.vab);
    mod.play();
    state.modern = mod;
    viz.attachAnalyser(mod.analyser);
    state._modAdvance = setInterval(() => {
      if (!mod.playing) return;
      mod.advanceToCtx(ctx.currentTime + 0.25);
      if (mod.status === 3) { clearInterval(state._modAdvance); state._modAdvance = null; }
    }, 80);
  }
  state.playing = true;
  updateTransport();
  startRaf();
  } catch (e) {
    console.error(e);
    toast('Playback failed: ' + (e && e.message ? e.message : e), 'bad');
    stopPlayback();
  }
}

function pause() {
  if (state.mode === 'hw' && state.player) state.player.pause();
  if (state.mode === 'modern' && state.modern) state.modern.pause();
  state.playing = false;
  updateTransport();
}

function resume() {
  if (state.mode === 'hw' && state.player && state.player.engine && state.player._pausePos) {
    const eng = state.player.resume(state.authoredMode ? null : Uint8Array.from(state.layerVolumes));
    if (eng) {
      eng.onEvents = (evs) => viz.pushEvents(evs, state.player.positionSeconds);
      state.engine = eng; // re-sync: resume created a fresh engine
    }
    state.playing = true;
  } else if (state.mode === 'modern' && state.modern && state.modern.playing) {
    state.modern.unpause();
    state.playing = true;
  } else play();
  updateTransport();
  startRaf();
}

function stopPlayback() {
  if (state.player) state.player.stop();
  if (state.modern) { state.modern.stop(); state.modern.pause(); state.modern = null; }
  if (state._modAdvance) { clearInterval(state._modAdvance); state._modAdvance = null; }
  state.playing = false;
  state.engine = null;
  cancelAnimationFrame(state.raf);
  updateTransport();
}

function next() {
  if (!state.playlist.length) return;
  select((state.current + 1) % state.playlist.length);
  play();
}
function prev() {
  if (!state.playlist.length) return;
  select((state.current - 1 + state.playlist.length) % state.playlist.length);
  play();
}

function updateTransport() {
  $('#btnPlay').disabled = state.current < 0;
  $('#btnPause').textContent = '❚❚';
  $('#btnPause').classList.toggle('active', !!state.playing);
  if (!state.playing) $('#posBar').style.width = '0%';
}

// ---------------------------------------------------------------- render loop
function startRaf() {
  cancelAnimationFrame(state.raf);
  const tick = () => {
    if (!state.playing) return;
    let nowSec = 0;
    if (state.mode === 'hw' && state.player) {
      nowSec = state.player.positionSeconds;
      if (state.engine) {
        viz.voiceState = state.engine.voiceState();
        viz.channelState = state.engine.channelState();
        const ev = state.engine._events;
        if (ev.length) viz.pushEvents(ev, nowSec);
      }
    } else if (state.mode === 'modern' && state.modern) {
      nowSec = state.modern.positionSeconds;
      viz.voiceState = state.modern.voiceState();
      viz.channelState = state.modern.channelState();
    }
    // note-off detection for piano roll: watch voice drops
    updateChannelsUI();
    $('#timeNow').textContent = fmtTime(nowSec);
    $('#posBar').style.width = ((nowSec % 30) / 30 * 100).toFixed(1) + '%';
    viz.render(nowSec);
    state.raf = requestAnimationFrame(tick);
  };
  state.raf = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- channel strip
function buildChannelStrip() {
  const el = $('#channels');
  el.innerHTML = '';
  for (let ch = 0; ch < 16; ch++) {
    const div = document.createElement('div');
    div.className = 'chstrip';
    div.dataset.ch = ch;
    div.innerHTML = `
      <div class="chhead"><span class="chnum">${ch}</span><span class="chprog" id="chprog-${ch}">—</span></div>
      <input type="range" min="0" max="127" value="${state.layerVolumes[ch]}" class="chvol" data-ch="${ch}"
        title="Layer volume — what the game's layer engine sets via CC7">
      <div class="chbars"><div class="chbar" id="chbar-${ch}"></div></div>`;
    el.appendChild(div);
  }
  el.querySelectorAll('.chvol').forEach(inp => {
    inp.addEventListener('input', () => {
      const ch = parseInt(inp.dataset.ch);
      state.layerVolumes[ch] = parseInt(inp.value);
      if (state.mode === 'hw' && state.engine && state.engine.playing) {
        state.engine.libsd.SdSetMidiVol(0, ch, state.layerVolumes[ch]);
      }
      if (state.mode === 'modern' && state.modern) {
        state.modern.libsd.SdSetMidiVol(0, ch, state.layerVolumes[ch]);
      }
    });
  });
}

function updateChannelsUI() {
  const cs = viz.channelState;
  if (!cs.length) return;
  for (let ch = 0; ch < 16; ch++) {
    const p = $('#chprog-' + ch);
    if (p) p.textContent = cs[ch].prog ? ('P' + cs[ch].prog) : '—';
    const bar = $('#chbar-' + ch);
    if (bar) {
      const v = (cs[ch].vol / 127) * (cs[ch].express / 127);
      bar.style.height = Math.round(v * 100) + '%';
    }
  }
}

// ---------------------------------------------------------------- exports
async function doExport() {
  if (state.current < 0) { toast('Load a track first', 'bad'); return; }
  const t = state.playlist[state.current];
  const fmt = $('#expFormat').value;
  const dur = Math.max(1, Math.min(600, parseFloat($('#expDur').value) || 30));
  const quality = $('#expQuality').value;
  try {
    setStatus('exporting…');
    await new Promise(r => setTimeout(r, 30)); // let the UI paint
    if (fmt === 'mid') {
      const bytes = exportMidi(t.kdt, { tempoMode: $('#expTempoMode').value });
      download(bytes, `${t.name}.mid`, 'audio/midi');
      setStatus(`exported ${t.name}.mid (${(bytes.length / 1024).toFixed(1)} KB)`);
    } else if (fmt === 'sf2') {
      const bytes = exportSf2(t.vab, { name: t.name });
      download(bytes, `${t.name}.sf2`, 'audio/soundfont');
      setStatus(`exported ${t.name}.sf2 (${(bytes.length / 1024).toFixed(0)} KB)`);
    } else {
      // render through the HW engine (byte-identical), then encode.
      // Chunked + awaited so the UI stays responsive and progress paints.
      const eng = new HwEngine();
      eng.layerVolumes = state.authoredMode ? null : Uint8Array.from(state.layerVolumes);
      eng.load(t.kdt, t.vab);
      eng.play();
      const endClock = Math.floor(dur * 33868800);
      let clock = 0;
      const chunks = [];
      const CHUNK = Math.floor(33868800 / 2); // 0.5 s of audio per await
      while (clock < endClock && eng.playing) {
        clock = Math.min(clock + CHUNK, endClock);
        eng.advanceTo(clock);
        chunks.push(eng.spu.takeOutput());
        setStatus(`rendering… ${((clock / endClock) * 100).toFixed(0)}%`);
        await new Promise(r => setTimeout(r, 0));
      }
      let total = 0;
      for (const c of chunks) total += c.length;
      const pcm = new Int16Array(total);
      let off = 0;
      for (const c of chunks) { pcm.set(c, off); off += c.length; }
      let bytes, ext, mime;
      if (fmt === 'wav') {
        bytes = encodeWav(pcm, 44100, 2, parseInt(quality)); ext = 'wav'; mime = 'audio/wav';
      } else if (fmt === 'flac') {
        bytes = encodeFlac(pcm, 44100, 2, { compression: parseInt(quality) }); ext = 'flac'; mime = 'audio/flac';
      } else if (fmt === 'mp3') {
        bytes = encodeMp3(pcm, 44100, 2, { bitrate: parseInt(quality) }); ext = 'mp3'; mime = 'audio/mpeg';
      }
      download(bytes, `${t.name}.${ext}`, mime);
      setStatus(`exported ${t.name}.${ext} (${(bytes.length / 1024).toFixed(0)} KB, ${fmtTime(dur)})`);
    }
  } catch (e) {
    console.error(e);
    toast('Export failed: ' + e.message, 'bad');
    setStatus('export failed');
  }
}

// ---------------------------------------------------------------- misc UI
let toastTimer = 0;
function toast(msg, kind = 'ok') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
function setStatus(msg) { $('#exportStatus').textContent = msg; }

function updateQualityOptions() {
  const fmt = $('#expFormat').value;
  const q = $('#expQuality');
  const t = $('#expTempoMode');
  if (fmt === 'wav') {
    q.innerHTML = '<option value="16">16-bit</option><option value="24">24-bit</option>';
    t.style.display = 'none';
  } else if (fmt === 'flac') {
    q.innerHTML = Array.from({length: 9}, (_, i) => `<option value="${i}" ${i===5?'selected':''}>Level ${i}</option>`).join('');
    t.style.display = 'none';
  } else if (fmt === 'mp3') {
    q.innerHTML = [96, 128, 160, 192, 256, 320].map(b => `<option value="${b}" ${b===192?'selected':''}>${b} kbps</option>`).join('');
    t.style.display = 'none';
  } else {
    q.innerHTML = '';
    t.style.display = fmt === 'mid' ? 'inline-block' : 'none';
  }
}

// ---------------------------------------------------------------- init
window.__state = state; // debug/introspection hook
window.addEventListener('DOMContentLoaded', () => {
  viz = new Visualizer($('#vizRoll'), $('#vizVoices'), $('#vizSpec'));
  window.__viz = viz;
  window.addEventListener('resize', () => viz.resize());

  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
  dz.addEventListener('drop', e => addFiles(e.dataTransfer.files));
  dz.addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', e => addFiles(e.target.files));

  // whole-window drop
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });

  $('#btnPlay').addEventListener('click', () => state.playing ? null : (state.player && state.player._pausePos ? resume() : play()));
  $('#btnPause').addEventListener('click', () => state.playing ? pause() : resume());
  $('#btnStop').addEventListener('click', stopPlayback);
  $('#btnPrev').addEventListener('click', prev);
  $('#btnNext').addEventListener('click', next);

  $$('#modeHw, #modeModern').forEach(b => b.addEventListener('click', () => {
    $$('#modeHw, #modeModern').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    state.mode = b.id === 'modeHw' ? 'hw' : 'modern';
    $('#modeNote').textContent = state.mode === 'hw'
      ? 'byte-identical PS1 SPU emulation (verified vs the game driver)'
      : 'modern WebAudio synthesis — same events, envelopes & mix, modern signal path';
    if (state.playing) play(); // restart in the new mode
  }));

  $('#volMaster').addEventListener('input', e => {
    state.volume = parseInt(e.target.value) / 100;
    if (state.player) state.player.setVolume(state.volume);
    if (state.modern) state.modern.master.gain.value = state.volume;
  });

  $('#chkLoop').addEventListener('change', e => state.loop = e.target.checked);
  $('#chkAuthored').addEventListener('change', e => {
    state.authoredMode = e.target.checked;
    toast(state.authoredMode
      ? 'Authored mode: using only the volume levels stored in the KDT (some songs start silent — that is exactly what the file says)'
      : 'Layer mode: channel volumes set to full, like the game\'s layer engine', 'ok');
  });

  $('#expFormat').addEventListener('change', updateQualityOptions);
  updateQualityOptions();
  $('#btnExport').addEventListener('click', doExport);

  $('#vizVoices').title = '24 SPU voices';
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); state.playing ? pause() : resume(); }
    if (e.code === 'ArrowRight' && e.shiftKey) next();
    if (e.code === 'ArrowLeft' && e.shiftKey) prev();
  });

  renderPlaylist();
  setStatus('ready — drop KDT + VAB files to begin');
});
