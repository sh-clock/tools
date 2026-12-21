// realtimeHw.js — realtime playback of the byte-identical HW engine.
// The engine is fully deterministic, so realtime playback streams pre-rendered
// chunks through WebAudio: the audible samples are exactly the offline render's.
// Pause/resume replays the engine deterministically (render is ~100x realtime).

import { MASTER_CLOCK } from '../core/constants.js';

const CHUNK_FRAMES = 4096; // ~93ms at 44.1k

export class RealtimeHwPlayer {
  constructor(audioContext) {
    this.ctx = audioContext;
    this.engine = null;
    this.playing = false;
    this.masterGain = this.ctx.createGain();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.75;
    this.masterGain.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
    this._startTime = 0;       // ctx time when frame `startFrameOffset` plays
    this._startFrameOffset = 0;
    this._framesQueued = 0;
    this._timer = null;
    this.onended = null;
    this._pausePos = 0;
    this._sources = new Set();
  }

  get isPlaying() { return this.playing; }
  get positionSeconds() {
    if (!this.playing) return this._pausePos;
    const played = (this.ctx.currentTime - this._startTime) * 44100 + this._startFrameOffset;
    return Math.max(0, Math.min(played, this._framesQueued) / 44100);
  }

  /** Start (or restart) the given engine, optionally skipping `skipSeconds`
   * silently (deterministic replay — used for resume/seek). */
  start(engine, skipSeconds = 0) {
    this._halt();
    this.engine = engine;
    this.playing = true;
    const skipFrames = Math.floor(skipSeconds * 44100);
    // silently render up to the skip point (fast: ~100x realtime)
    if (skipFrames > 0) {
      engine.advanceTo(Math.floor(skipFrames * MASTER_CLOCK / 44100));
      engine.spu.takeOutput(); // discard silently-rendered part
    }
    this._framesQueued = skipFrames;
    this._startFrameOffset = skipFrames;
    this._startTime = this.ctx.currentTime + 0.12;
    this._feed(4);
    this._timer = setInterval(() => this._feed(2), 25);
  }

  _feed(minChunks) {
    if (!this.playing) return;
    const buffered = this._framesQueued - ((this.ctx.currentTime - this._startTime) * 44100 + this._startFrameOffset);
    if (buffered > 0.50 * 44100) { this._checkEnded(); return; } // buffer full — idle
    const target = this._framesQueued +
      Math.max(minChunks, Math.ceil((0.45 * 44100 - buffered) / CHUNK_FRAMES)) * CHUNK_FRAMES;
    while (this._framesQueued < target) {
      const nextFrame = this._framesQueued + CHUNK_FRAMES;
      this.engine.advanceTo(Math.floor(nextFrame * MASTER_CLOCK / 44100));
      const chunk = this.engine.spu.takeOutput();
      const frames = chunk.length >> 1;
      if (frames === 0) { this._checkEnded(); return; }
      const buf = this.ctx.createBuffer(2, frames, 44100);
      const l = buf.getChannelData(0), r = buf.getChannelData(1);
      for (let f = 0; f < frames; f++) {
        l[f] = chunk[f * 2] / 32768;
        r[f] = chunk[f * 2 + 1] / 32768;
      }
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.masterGain);
      src.start(this._startTime + (this._framesQueued - this._startFrameOffset) / 44100);
      src.onended = () => { this._sources.delete(src); };
      this._sources.add(src);
      this._framesQueued += frames;
    }
    this._checkEnded();
  }

  _checkEnded() {
    if (!this.playing || !this.engine) return;
    if (this.engine.playing && this.engine.status === 3 /*SEQ_END*/) {
      // Song naturally finished (no infinite loop). Let buffers drain.
      const remaining = this._framesQueued - ((this.ctx.currentTime - this._startTime) * 44100 + this._startFrameOffset);
      if (remaining <= 0) {
        this._pausePos = this._framesQueued / 44100;
        this._halt();
        this.playing = false;
        if (this.onended) this.onended();
      }
    }
  }

  _halt() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    // stop everything already scheduled so pause/stop is immediate
    if (this._sources) {
      for (const s of this._sources) { try { s.stop(); } catch (e) {} }
      this._sources.clear();
    }
  }

  pause() {
    if (!this.playing) return;
    this._pausePos = this.positionSeconds;
    this._halt();
    this.playing = false;
  }

  /** Resume via deterministic replay. Returns the new engine (the app must
   * re-sync its engine reference). `layerVolumes` seeds the fresh engine. */
  resume(layerVolumes) {
    if (this.playing || !this.engine || !this.engine.restart) return null;
    const engine = this.engine.restart(layerVolumes);
    this.start(engine, this._pausePos);
    return engine;
  }

  stop() {
    this._halt();
    this.playing = false;
    this._pausePos = 0;
  }

  setVolume(v) { this.masterGain.gain.value = v; }
}
