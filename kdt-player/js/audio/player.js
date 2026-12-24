// player.js — streaming chunk player (both engines).
//
// Plays a StreamingRenderer's chunks through WebAudio as gapless scheduled
// BufferSources (2 s each): playback starts as soon as the first chunk is
// rendered and the renderer stays ahead of the playhead (video-buffer style).
//   - seek within rendered chunks: instant, no simulation;
//   - seek beyond the frontier: the renderer restores a snapshot and fills
//     the target (the player stalls with `onstall`/`onun stall` feedback
//     until the chunk exists — typically well under a second);
//   - looping tracks (kdt loop-on / vab room) never end: the renderer keeps
//     producing chunks ahead of the playhead indefinitely.
//
// Chunk AudioBuffers are built once and cached on the stream (LRU-friendly:
// the stream owns the PCM; the player only adds the AudioBuffer view).

import { CHUNK_SECONDS } from '../core/streaming.js';

const SCHEDULE_AHEAD_CHUNKS = 3;   // keep ~3 chunks (6 s) scheduled ahead
const CATCHUP_CHUNKS = 2;          // chunks per pump tick while filling a far seek
const PUMP_MS = 120;
const MAX_TRACK_SECONDS = 480;     // stream runaway guard

export class BufferPlayer {
  constructor(ctx) {
    this.ctx = ctx;
    this.masterGain = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.75;
    this.masterGain.connect(this.analyser);
    this.analyser.connect(ctx.destination);
    this.stream = null;
    this.playing = false;
    this.stalled = false;
    this._srcs = [];             // scheduled sources (asc by start time)
    this._originCtx = 0;         // ctx time of the playback origin
    this._originPos = 0;         // track position at the origin
    this._pausePos = 0;
    this._pump = 0;
    this._lastScheduledChunk = -1;
    this.onended = null;         // natural end (finite tracks)
    this.onstall = null;         // (stalled: bool) => void
  }

  /** Load a StreamingRenderer (replaces any current stream). */
  load(stream) {
    this._teardown();
    this.stream = stream;
    this._pausePos = 0;
  }

  get duration() {
    if (!this.stream) return 0;
    return this.stream.ended ? this.stream.endSeconds : this.stream.totalSeconds;
  }

  /** Is the whole (finite) track rendered? */
  get complete() {
    return !!(this.stream && this.stream.ended);
  }

  get positionSeconds() {
    if (!this.stream) return 0;
    if (!this.playing || this.stalled) return this._pausePos;
    const p = this._originPos + Math.max(0, this.ctx.currentTime - this._originCtx);
    return Math.min(p, this.duration);
  }

  /** Start playing from `fromSec` (default: paused position). */
  play(fromSec) {
    if (!this.stream) return;
    let pos = fromSec === undefined ? this._pausePos : fromSec;
    if (!Number.isFinite(pos)) pos = 0;
    pos = Math.max(0, Math.min(pos, this.duration - 1e-3));
    this._stopSources();
    this._startAt(pos);
  }

  /** Internal: begin scheduling from a position (chunk-aligned + offset).
   *  Beyond the frontier: stall at the target and let the pump fill toward
   *  it (never blocks the UI on a long synchronous fill). */
  _startAt(pos) {
    const s = this.stream;
    let ci = Math.floor(pos / CHUNK_SECONDS);
    if (s.ended && ci >= Math.ceil(s.endSeconds / CHUNK_SECONDS)) ci = Math.max(0, Math.ceil(s.endSeconds / CHUNK_SECONDS) - 1);
    const off = pos - ci * CHUNK_SECONDS;
    if (!s.chunks[ci]) {
      // near miss (≤ 2 chunks past the frontier): fill synchronously — it is
      // ~150 ms and keeps the seek feeling instant
      if (ci <= s.frontier + 1) s.ensureChunk(ci);
      if (!s.chunks[ci]) { this._pausePos = pos; this._setStall(true); this._startPump(); return; }
    }
    if (s.chunks[ci].length === 0) { this._pausePos = pos; this._setStall(true); this._startPump(); return; }
    this._originCtx = this.ctx.currentTime + 0.03;
    this._originPos = pos;
    this._pausePos = 0;
    this.playing = true;
    this._setStall(false);
    this._scheduleFrom(ci, this._originCtx, off);
    this._startPump();
  }

  /** Build (or reuse) the AudioBuffer for chunk ci. */
  _chunkBuffer(ci) {
    const s = this.stream;
    const pcm = s.chunks[ci];
    if (!pcm || pcm.length === 0) return null;
    if (!s.chunkBuffers) s.chunkBuffers = [];
    if (s.chunkBuffers[ci]) return s.chunkBuffers[ci];
    const frames = pcm.length >> 1;
    const buf = this.ctx.createBuffer(2, frames, 44100);
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    for (let i = 0; i < frames; i++) { L[i] = pcm[i * 2]; R[i] = pcm[i * 2 + 1]; }
    s.chunkBuffers[ci] = buf;
    return buf;
  }

  /** Schedule chunk ci at ctx time `when` (offset within the chunk), then
   *  keep scheduling ahead while chunks exist. */
  _scheduleFrom(ci, when, offsetSec) {
    const s = this.stream;
    let w = when;
    let idx = ci;
    if (offsetSec === undefined || offsetSec === null) offsetSec = 0;
    let first = true;
    while (idx - ci <= SCHEDULE_AHEAD_CHUNKS) {
      const buf = this._chunkBuffer(idx);
      if (!buf) break;                       // frontier reached (or hole)
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.masterGain);
      const startAt = first ? w : w;
      src.start(startAt, first ? offsetSec : 0);
      const ciHere = idx;
      const durHere = buf.duration - (first ? offsetSec : 0);
      src.onended = () => this._onSourceEnded(ciHere, src);
      this._srcs.push({ src, ci: idx, when: startAt, dur: durHere });
      w += durHere;
      first = false;
      this._lastScheduledChunk = idx;
      idx++;
      if (s.ended && idx >= Math.ceil(s.endSeconds / CHUNK_SECONDS)) break; // no more chunks
    }
    // last scheduled source's end time
    this._schedEnd = this._srcs.length ? this._srcs[this._srcs.length - 1].when + this._srcs[this._srcs.length - 1].dur : 0;
  }

  _onSourceEnded(ci, src) {
    // remove from the schedule list
    const i = this._srcs.findIndex((e) => e.src === src);
    if (i >= 0) this._srcs.splice(i, 1);
    if (!this.playing) return;
    const s = this.stream;
    const nextCi = ci + 1;
    const nextExists = s.chunks[nextCi] && s.chunks[nextCi].length > 0;
    const isLast = s.ended && nextCi >= Math.ceil(s.endSeconds / CHUNK_SECONDS);
    if (isLast) {
      // natural end of a finite track
      if (this._srcs.length === 0) {
        this.playing = false;
        this._pausePos = this.stream.endSeconds;
        this._stopPump();
        if (this.onended) this.onended();
      }
      return;
    }
    if (!nextExists) {
      // frontier hit mid-playback: stall at the chunk boundary
      this._pausePos = nextCi * CHUNK_SECONDS;
      this._setStall(true);
    }
  }

  _setStall(v) {
    if (this.stalled === v) return;
    this.stalled = v;
    if (this.onstall) this.onstall(v);
  }

  /** Top up the schedule ahead of the playhead; resume after stalls. */
  _pumpOnce() {
    if (!this.stream) return;
    const s = this.stream;
    if (this.stalled) {
      // fill toward the stalled (seek) position, then resume exactly there
      const ci = Math.floor(this._pausePos / CHUNK_SECONDS);
      if (!s.chunks[ci]) {
        s.renderToChunk(Math.min(ci, s._at + CATCHUP_CHUNKS));
        if (!s.chunks[ci]) return;                 // still filling
      }
      const off = this._pausePos - ci * CHUNK_SECONDS;
      this._setStall(false);
      if (this.playing) {
        this._originCtx = this.ctx.currentTime + 0.03;
        this._originPos = this._pausePos;
        this._pausePos = 0;
        this._scheduleFrom(ci, this._originCtx, off);
      }
      return;
    }
    if (!this.playing) {
      // paused with a pending far-seek prefill
      return;
    }
    // top-up: schedule while the schedule end is < playhead + SCHEDULE_AHEAD
    const pos = this.positionSeconds;
    const target = pos + SCHEDULE_AHEAD_CHUNKS * CHUNK_SECONDS;
    let guard = 0;
    while (this._schedEnd < target + 0.05 && guard++ < 8) {
      const nextCi = this._lastScheduledChunk + 1;
      const isLast = s.ended && nextCi >= Math.ceil(s.endSeconds / CHUNK_SECONDS);
      if (isLast) break;
      if (!s.chunks[nextCi] || s.chunks[nextCi].length === 0) {
        s.renderToChunk(Math.min(nextCi, s._at + 1));
        if (!s.chunks[nextCi] || s.chunks[nextCi].length === 0) break;
      }
      const w = Math.max(this._schedEnd, this.ctx.currentTime + 0.01);
      this._scheduleFrom(nextCi, w, 0);
      if (this._srcs.length === 0) break;
    }
  }

  _startPump() {
    if (this._pump) return;
    this._pump = setInterval(() => this._pumpOnce(), PUMP_MS);
  }

  _stopPump() {
    if (this._pump) { clearInterval(this._pump); this._pump = 0; }
  }

  pause() {
    if (!this.playing) return;
    this._pausePos = this.positionSeconds;
    this._teardownSourcesOnly();
    this.playing = false;
    this._stopPump();
  }

  /** Seek while playing (continues from the new position) or while paused.
   *  Beyond the render frontier the target is NOT clamped to what exists —
   *  the player stalls and the pump fills toward it (snapshot + simulate). */
  seek(sec) {
    if (!this.stream) return;
    const cap = this.stream.ended ? this.stream.endSeconds : MAX_TRACK_SECONDS;
    let pos = Math.max(0, Math.min(Number.isFinite(sec) ? sec : 0, Math.max(0, cap - 1e-3)));
    if (this.playing) {
      this._stopSources();
      this._startAt(pos);
    } else {
      this._stopSources();
      this._pausePos = pos;
      // paused far seek: prefill in the background so resume is instant
      const ci = Math.floor(pos / CHUNK_SECONDS);
      if (!this.stream.chunks[ci]) { this._setStall(true); this._startPump(); }
    }
  }

  stop() {
    this._teardownSourcesOnly();
    this.playing = false;
    this.stalled = false;
    this._pausePos = 0;
    this._stopPump();
  }

  setVolume(v) { this.masterGain.gain.value = Math.max(0, Math.min(1, v)); }

  _stopSources() { this._teardownSourcesOnly(); }

  _teardownSourcesOnly() {
    for (const e of this._srcs) {
      e.src.onended = null;
      try { e.src.stop(); } catch (err) { /* already stopped */ }
    }
    this._srcs = [];
    this._lastScheduledChunk = -1;
    this._schedEnd = 0;
  }

  _teardown() {
    this._teardownSourcesOnly();
    this._stopPump();
    this.playing = false;
    this.stalled = false;
    this.stream = null;
  }

  /** Back-compat: the old single-buffer API exposed `buffer` + `_pausePos`. */
  get buffer() { return null; }
}
