// player.js — pre-rendered-track buffer player (both engines).
//
// The engines are fully deterministic, so playback streams the pre-rendered
// full-track Float32 buffer through WebAudio: the audible samples are exactly
// the offline render's. Buffer playback makes seek/scrub instant and exact,
// and costs zero CPU while playing.

export class BufferPlayer {
  /** @param {AudioContext} ctx shared app AudioContext */
  constructor(ctx) {
    this.ctx = ctx;
    this.masterGain = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.75;
    this.masterGain.connect(this.analyser);
    this.analyser.connect(ctx.destination);
    this.buffer = null;        // AudioBuffer
    this.pcm = null;           // Float32Array interleaved (source of truth)
    this.duration = 0;
    this.sampleRate = 44100;
    this.playing = false;
    this._src = null;
    this._startCtx = 0;        // ctx time when playback of _startPos began
    this._startPos = 0;
    this._pausePos = 0;
    this.onended = null;       // natural end (buffer played out)
  }

  /** Load a rendered track ({pcm Float32Array interleaved, sampleRate}).
   *  No-op when the same pcm object is already loaded (the AudioBuffer is
   *  kept — avoids re-copying a 40-200 MB buffer on every replay/seek). */
  load(rendered) {
    if (this.pcm === rendered.pcm && this.buffer) return;
    this._stopSource();
    this.playing = false;
    this.pcm = rendered.pcm;
    this.sampleRate = rendered.sampleRate || 44100;
    const frames = this.pcm.length >> 1;
    this.buffer = this.ctx.createBuffer(2, frames, this.sampleRate);
    const L = this.buffer.getChannelData(0);
    const R = this.buffer.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      L[i] = this.pcm[i * 2];
      R[i] = this.pcm[i * 2 + 1];
    }
    this.duration = frames / this.sampleRate;
    this._pausePos = 0;
  }

  get positionSeconds() {
    if (!this.playing || !this.buffer) return this._pausePos;
    const p = this._startPos + Math.max(0, this.ctx.currentTime - this._startCtx);
    return Math.min(p, this.duration);
  }

  /** Start playing from `fromSec` (default: paused position, else 0). */
  play(fromSec) {
    if (!this.buffer) return;
    let pos = fromSec === undefined ? this._pausePos : fromSec;
    if (!Number.isFinite(pos)) pos = 0;
    pos = Math.max(0, Math.min(pos, this.duration));
    if (pos >= this.duration - 1e-3) pos = 0;   // at the end → restart
    this._stopSource();
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.connect(this.masterGain);
    this._startCtx = this.ctx.currentTime + 0.03;
    this._startPos = pos;
    this._pausePos = 0;
    const srcRef = src;
    src.onended = () => {
      if (this._src !== srcRef) return;         // stopped manually — ignore
      this._src = null;
      this.playing = false;
      this._pausePos = this.duration;
      if (this.onended) this.onended();
    };
    src.start(this._startCtx, pos);
    this._src = src;
    this.playing = true;
  }

  pause() {
    if (!this.playing) return;
    this._pausePos = this.positionSeconds;
    this._stopSource();
    this.playing = false;
  }

  /** Seek while playing (continues from the new position) or while paused. */
  seek(sec) {
    let pos = Math.max(0, Math.min(Number.isFinite(sec) ? sec : 0, this.duration));
    if (this.playing) {
      this.play(pos);
    } else {
      this._stopSource();
      this._pausePos = pos;
    }
  }

  stop() {
    this._stopSource();
    this.playing = false;
    this._pausePos = 0;
  }

  setVolume(v) { this.masterGain.gain.value = Math.max(0, Math.min(1, v)); }

  _stopSource() {
    if (this._src) {
      const s = this._src;
      this._src = null;
      s.onended = null;
      try { s.stop(); } catch (e) { /* already stopped */ }
    }
  }
}
