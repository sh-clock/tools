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
    this._srcs = new Set();       // active BufferSources
    this._scheduledUntil = 0;     // frames scheduled for playback
    this._startCtx = 0;           // ctx time when playback of _startPos began
    this._startPos = 0;           // frame position at that ctx time
    this._pausePos = 0;           // frames
    this._endedArmedFlag = false;
    this.onended = null;          // natural end (complete && played out)
  }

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
    this.sampleRate = rendered.sampleRate || 44100;
    this.append(rendered.pcm);
    this.complete = true;
    this._pausePos = 0;
  }

  /** Append more rendered PCM (streaming). Idempotent for duplicate objects. */
  append(pcm) {
    if (!pcm || !pcm.length) return;
    const frames = pcm.length >> 1;
    const cf = Math.max(1, Math.round(CHUNK_SECONDS * this.sampleRate));
    // append in chunk-size pieces; the first piece continues an open chunk
    let need = cf;
    const last = this.chunks.length ? this.chunks[this.chunks.length - 1] : null;
    if (last) {
      const lastLen = last.buf.length;
      if (lastLen < cf) {
        // grow the last chunk up to full size by moving tail samples in
        // (cheap: only happens while the render is in flight)
        const take = Math.min(cf - lastLen, frames);
        if (take > 0) {
          const nb = this.ctx.createBuffer(2, lastLen + take, this.sampleRate);
          nb.getChannelData(0).set(last.buf.getChannelData(0));
          nb.getChannelData(1).set(last.buf.getChannelData(1));
          for (let i = 0; i < take; i++) {
            nb.getChannelData(0)[lastLen + i] = pcm[i * 2];
            nb.getChannelData(1)[lastLen + i] = pcm[i * 2 + 1];
          }
          this.chunks[this.chunks.length - 1] = { start: last.start, buf: nb };
          this.totalFrames += take;
          pcm = pcm.subarray(take * 2);
        }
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
    if (pos >= this.totalFrames - 1) pos = 0;   // at the end → restart
    this._stopSources();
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
    const cf = this._scheduledUntil;   // frames already scheduled
    if (cf >= this.totalFrames) {
      // nothing more to schedule: arm the natural end on the last source
      this._armEnded();
      return;
    }
    const idx = this._chunkIndexFor(cf);
    if (idx < 0) return;
    for (let i = idx; i < this.chunks.length; i++) {
      const ch = this.chunks[i];
      const at = this._startCtx + (ch.start - this._startPos) / this.sampleRate;
      const src = this.ctx.createBufferSource();
      src.buffer = ch.buf;
      src.connect(this.masterGain);
      const off = Math.max(0, cf - ch.start);
      if (off >= ch.buf.length) continue;
      if (off > 0) {
        src.start(Math.max(this.ctx.currentTime, at), off);
      } else {
        src.start(Math.max(this.ctx.currentTime, at));
      }
      this._srcs.add(src);
      this._scheduledUntil = ch.start + ch.buf.length;
    }
    this._armEnded();
    this._trimBehind();
  }

  _armEnded() {
    // natural end detection: when everything scheduled has played out and
    // the render is complete, fire onended exactly once (on the last source).
    if (this._endedArmedFlag) return;
    if (!this.complete || !this.playing) return;
    let last = null;
    for (const s of this._srcs) last = s;
    if (!last) return;
    this._endedArmedFlag = true;
    const srcRef = last;
    last.onended = () => {
      if (!this._srcs.has(srcRef)) return;
      this._srcs.delete(srcRef);
      if (!this.playing) return;
      if (this._scheduledUntil >= this.totalFrames) {
        this.playing = false;
        this._pausePos = this.totalFrames;
        this._endedArmedFlag = false;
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
      // dropped chunks may still be referenced by scheduled sources — the
      // sources keep their buffers alive themselves, so dropping the ref is safe
      drop++;
    }
    if (drop > 0) this.chunks.splice(0, drop);
  }

  _stopSources() {
    for (const s of this._srcs) {
      s.onended = null;
      try { s.stop(); } catch (e) { /* already stopped */ }
    }
    this._srcs.clear();
    this._scheduledUntil = this.playing ? this._scheduledUntil : 0;
    this._endedArmedFlag = false;
  }
}
