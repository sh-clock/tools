// player.js — streaming buffer player (both engines, both track kinds).
//
// The engines are deterministic; playback streams the rendered PCM through
// WebAudio as 1 s chunks of AudioBuffers, scheduled end-to-end:
//   - a FINITE render (loop off) is loaded at once (chunks built eagerly);
//     seek/scrub anywhere is instant and exact;
//   - an IN-PROGRESS render (loop on: the driver continues like the game)
//     appends chunks as the render advances (render-ahead). Seek works
//     anywhere already rendered; the caller waits for the frontier beyond.
// A retention window drops played-out chunks behind the playhead (never the
// playing chunk), bounding memory for unbounded loop-on streams.
//
// Scheduling model (index-based): chunks are scheduled WHOLE, exactly once,
// in order, and only once SEALED (full 1 s, or the render completed). The
// previous frame-position-based scheduler re-entered the growing tail chunk
// on every append (30x/s), stacking a new overlapping source per step —
// 1700+ live sources and doubled audio within a minute of streamed playback
// (found via the visual audit's spectrum probe).

const CHUNK_SECONDS = 1;          // AudioBuffer chunk size
const RETAIN_SECONDS = 90;        // keep this much behind the playhead

export class StreamPlayer {
  /** @param {AudioContext} ctx shared app AudioContext */
  constructor(ctx) {
    this.ctx = ctx;
    this.masterGain = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.75;
    this.masterGain.connect(this.analyser);
    this.analyser.connect(ctx.destination);
    this.sampleRate = 44100;

    this.chunks = [];             // [{start(frame), buf(AudioBuffer)}] ascending
    this.totalFrames = 0;         // frames appended so far (the frontier)
    this.complete = false;        // render finished (no more appends)
    this.playing = false;
    this._srcs = new Set();       // live BufferSources (self-removing on end)
    this._nextChunkIdx = 0;       // next chunk index to schedule (never re-scheduled)
    this._pendingOffset = 0;      // frame offset into the next scheduled chunk (seek)
    this._scheduledUntil = 0;     // frames scheduled for playback (end detection)
    this._endSrc = null;          // source currently carrying the end-detection
    this._startCtx = 0;           // ctx time when playback of _startPos began
    this._startPos = 0;           // frame position at that ctx time
    this._pausePos = 0;           // frames
    this.onended = null;          // natural end (complete && played out)
  }

  get _chunkFrames() { return Math.max(1, Math.round(CHUNK_SECONDS * this.sampleRate)); }

  get duration() { return this.totalFrames / this.sampleRate; }

  get positionSeconds() {
    if (!this.playing) return this._pausePos / this.sampleRate;
    const p = this._startPos + Math.max(0, this.ctx.currentTime - this._startCtx) * this.sampleRate;
    return Math.min(p, this.totalFrames) / this.sampleRate;
  }

  /** Load a completed render ({pcm Float32Array interleaved, sampleRate}). */
  load(rendered) {
    this._stopSources();
    this.playing = false;
    this.chunks = [];
    this.totalFrames = 0;
    this.complete = false;
    this._nextChunkIdx = 0;
    this._pendingOffset = 0;
    this._scheduledUntil = 0;
    this.sampleRate = rendered.sampleRate || 44100;
    this.append(rendered.pcm);
    this.complete = true;
    this._pausePos = 0;
  }

  /** Append more rendered PCM (streaming). The tail chunk grows in place
   *  until it reaches the full chunk size; only sealed chunks are ever
   *  scheduled, so in-place growth never touches scheduled data. */
  append(pcm) {
    if (!pcm || !pcm.length) return;
    const frames = pcm.length >> 1;
    const cf = this._chunkFrames;
    const last = this.chunks.length ? this.chunks[this.chunks.length - 1] : null;
    if (last && last.buf.length < cf) {
      // grow the last (unsealed) chunk up to full size
      const take = Math.min(cf - last.buf.length, frames);
      if (take > 0) {
        const nb = this.ctx.createBuffer(2, last.buf.length + take, this.sampleRate);
        nb.getChannelData(0).set(last.buf.getChannelData(0));
        nb.getChannelData(1).set(last.buf.getChannelData(1));
        for (let i = 0; i < take; i++) {
          nb.getChannelData(0)[last.buf.length + i] = pcm[i * 2];
          nb.getChannelData(1)[last.buf.length + i] = pcm[i * 2 + 1];
        }
        this.chunks[this.chunks.length - 1] = { start: last.start, buf: nb };
        this.totalFrames += take;
        pcm = pcm.subarray(take * 2);
      }
    }
    for (let off = 0; off + 1 < pcm.length; ) {
      const take = Math.min(cf, (pcm.length - off) >> 1);
      const buf = this.ctx.createBuffer(2, take, this.sampleRate);
      for (let i = 0; i < take; i++) {
        buf.getChannelData(0)[i] = pcm[off + i * 2];
        buf.getChannelData(1)[i] = pcm[off + i * 2 + 1];
      }
      this.chunks.push({ start: this.totalFrames, buf });
      this.totalFrames += take;
      off += take * 2;
    }
    if (this.playing) this._scheduleAvailable();
    this._trimBehind();
  }

  /** Mark the render finished (no further appends). */
  setComplete() {
    this.complete = true;
    if (this.playing) this._scheduleAvailable();
  }

  play(fromSec) {
    if (!this.totalFrames) return;
    let pos = fromSec === undefined ? this._pausePos : Math.round(fromSec * this.sampleRate);
    if (!Number.isFinite(pos)) pos = 0;
    pos = Math.max(0, Math.min(pos, this.totalFrames - 1));
    // "at the end → restart" applies to a COMPLETED render only. On a live
    // stream the frontier is NOT the end — pos at/next to it must play at the
    // buffer edge (the scheduler appends more as the render advances), never
    // restart the track from 0 (audit K5: a pendingSeek landing exactly on a
    // step boundary restarted playback)
    if (this.complete && pos >= this.totalFrames - 1) pos = 0;
    this._stopSources();
    // resolve the chunk containing pos; playback starts mid-chunk at _pendingOffset
    let idx = this._chunkIndexFor(pos);
    if (idx < 0) idx = 0;
    const ch = this.chunks[idx];
    this._pendingOffset = Math.max(0, Math.min(pos - ch.start, ch.buf.length - 1));
    this._nextChunkIdx = idx;
    this._scheduledUntil = pos;
    this._startPos = pos;
    this._startCtx = this.ctx.currentTime + 0.03;
    this._pausePos = 0;
    this.playing = true;
    this._scheduleAvailable();
    this._trimBehind();
  }

  pause() {
    if (!this.playing) return;
    this._pausePos = Math.round(this.positionSeconds * this.sampleRate);
    this._stopSources();
    this.playing = false;
  }

  /** Seek while playing (continues from the new position) or while paused.
   *  Returns false when the target is beyond the rendered frontier (the
   *  caller should retry when more audio arrives). */
  seek(sec) {
    if (!this.totalFrames) return false;
    let pos = Math.round((Number.isFinite(sec) ? sec : 0) * this.sampleRate);
    if (pos < 0) pos = 0;
    if (pos > this.totalFrames - 1) return false;   // beyond the frontier
    if (pos >= this.totalFrames - 1 && this.complete) pos = this.totalFrames - 1;
    if (this.playing) {
      this.play(pos / this.sampleRate);
    } else {
      this._stopSources();
      this._pausePos = pos;
      this._trimBehind();
    }
    return true;
  }

  /** Full reset: stop sources AND drop the stream. The player holds exactly
   *  one render; switching tracks / re-rendering MUST start from an empty
   *  stream (stop() alone used to keep the old chunks, so the next track's
   *  append() concatenated onto the previous song — caught by E2E F2:
   *  T rendered to 207 s == C 110.8 s + T 96.2 s). */
  stop() {
    this._stopSources();
    this.playing = false;
    this._pausePos = 0;
    this._scheduledUntil = 0;
    this._nextChunkIdx = 0;
    this._pendingOffset = 0;
    this.chunks = [];
    this.totalFrames = 0;
    this.complete = false;
  }

  setVolume(v) { this.masterGain.gain.value = Math.max(0, Math.min(1, v)); }

  /** Earliest retained position (retention window floor), in seconds. */
  get seekFloorSeconds() {
    return this.chunks.length ? this.chunks[0].start / this.sampleRate : 0;
  }

  // ---- internals ----

  _scheduleAvailable() {
    if (!this.playing) return;
    const cf = this._chunkFrames;
    while (this._nextChunkIdx < this.chunks.length) {
      const ch = this.chunks[this._nextChunkIdx];
      const sealed = ch.buf.length >= cf || this.complete;
      if (!sealed) break;                       // wait for the chunk to fill
      const off = this._pendingOffset;
      this._pendingOffset = 0;
      if (off >= ch.buf.length) { this._nextChunkIdx++; continue; }
      const src = this.ctx.createBufferSource();
      src.buffer = ch.buf;
      src.connect(this.masterGain);
      const at = this._startCtx + (ch.start + off - this._startPos) / this.sampleRate;
      src.start(Math.max(this.ctx.currentTime, at), off);
      // self-removal keeps _srcs bounded (played-out sources release themselves)
      const srcRef = src;
      src.onended = () => { this._srcs.delete(srcRef); };
      this._srcs.add(src);
      this._scheduledUntil = ch.start + ch.buf.length;
      this._nextChunkIdx++;
    }
    this._armEnded();
    this._trimBehind();
  }

  _armEnded() {
    // natural end detection: when everything scheduled has played out and the
    // render is complete, fire onended exactly once. The handler follows the
    // NEWEST scheduled source (sources are scheduled incrementally while the
    // render streams, so re-arming on each batch is required).
    if (!this.complete || !this.playing) return;
    let last = null;
    for (const s of this._srcs) last = s;
    if (!last || last === this._endSrc) return;
    if (this._endSrc) this._endSrc.onended = () => { this._srcs.delete(this._endSrc); };
    this._endSrc = last;
    const srcRef = last;
    last.onended = () => {
      this._srcs.delete(srcRef);
      if (srcRef !== this._endSrc) return;
      if (!this.playing) return;
      if (this._scheduledUntil >= this.totalFrames) {
        this.playing = false;
        this._pausePos = this.totalFrames;
        this._endSrc = null;
        if (this.onended) this.onended();
      }
    };
  }

  _chunkIndexFor(frame) {
    // binary search the chunk containing `frame`
    let a = 0, b = this.chunks.length - 1;
    while (a < b) {
      const m = (a + b + 1) >> 1;
      if (this.chunks[m].start <= frame) a = m; else b = m - 1;
    }
    return this.chunks.length && this.chunks[a].start <= frame ? a : -1;
  }

  _trimBehind() {
    const floorFrame = this.playing
      ? this._startPos + Math.max(0, this.ctx.currentTime - this._startCtx) * this.sampleRate - RETAIN_SECONDS * this.sampleRate
      : this._pausePos - RETAIN_SECONDS * this.sampleRate;
    let drop = 0;
    while (drop < this.chunks.length - 1) {
      const ch = this.chunks[drop];
      if (ch.start + ch.buf.length >= floorFrame) break;
      // never drop chunks that are scheduled or about to be scheduled
      if (drop >= this._nextChunkIdx - 1 && this.playing) break;
      drop++;
    }
    if (drop > 0) {
      this.chunks.splice(0, drop);
      this._nextChunkIdx -= drop;
    }
  }

  _stopSources() {
    for (const s of this._srcs) {
      s.onended = null;
      try { s.stop(); } catch (e) { /* already stopped */ }
    }
    this._srcs.clear();
    this._endSrc = null;
    this._scheduledUntil = 0;
    this._nextChunkIdx = 0;
    this._pendingOffset = 0;
  }
}
