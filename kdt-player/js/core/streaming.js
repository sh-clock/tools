// streaming.js — progressive (video-buffer style) track renderer.
//
// Replaces the blocking full-track render: chunks of CHUNK_SECONDS are
// produced on demand and cached; playback starts after the first chunk and
// the renderer stays ahead of the playhead. Seeks land INSTANTLY:
//   - within rendered chunks: pure buffer playback (no simulation);
//   - beyond the frontier: the nearest snapshot (taken at chunk boundaries,
//     byte-exact — see snapshot.js + tests/node/snapshot.test.mjs) is restored
//     and only the target region is simulated (~1/20 s of CPU per second of
//     audio). Gaps left behind are back-filled in the background.
//
// A straight run (renderTo(end) with no seeks) is BIT-IDENTICAL to
// renderFullTrack (same 1/30 s stepping, same end + tail policy) — enforced
// by tests/node/streaming.test.mjs.
//
// Track kinds and end policies:
//   kdt { loop:false }  stop at the FIRST loop-back + release/reverb tail
//                       (the song heard once — renderFullTrack semantics)
//   kdt { loop:true }   keep rendering PAST loop-backs: the seamless, endless
//                       in-game loop (the driver rewinds the sequence itself)
//   vab { loop:true }   endless ambience (drones sustain as in the room)
//   vab { loop:false }  key off each looping voice after intro + one loop
//                       pass (computed from the VAG flag stream + real SPU
//                       pitch), then the release tail ends the track
//
// Determinism: every decision (key-off issue, end detection, tail counters)
// is a pure function of the simulation state, and the per-snapshot policy
// bag makes any replay from any snapshot converge to identical samples.
import { HwEngine, ModernEngine } from './engine.js';
import { snapshotEngine, restoreEngine } from './snapshot.js';
import { LayerConfig } from './layers.js';
import { SEQ_END } from './constants.js';
import { vabKeyOnPlan, vabLoopOffTimes } from './vabplay.js';

export const CHUNK_SECONDS = 2;
export const CHUNK_FRAMES = 88200;              // 44100 * 2
const STEP_FRAMES = 1470;                       // 1/30 s (fulltrack cadence)
const STEPS_PER_CHUNK = CHUNK_FRAMES / STEP_FRAMES; // 60
const SYSCLK_PER_SAMPLE = 768;
const SNAPSHOT_EVERY = 2;                       // chunks (4 s) — seek granularity
const TAIL_SILENCE_STEPS = 15;                  // 0.5 s of consecutive silence
const TAIL_MAX_STEPS = 300;                     // 10 s
const SILENCE_THRESHOLD = 1e-4;
const MAX_TOTAL_SECONDS = 480;                  // runaway guard (finite policies)

export class StreamingRenderer {
  /** @param {object} o
   *   kdt, vab, mode ('hw'|'modern'), layerConfig, name,
   *   kind: 'kdt' | 'vab', vabMode: 'room'|'bank' (vab only),
   *   loop: boolean (end policy; see header), signal: {cancelled} */
  constructor(o) {
    this.kind = o.kind || 'kdt';
    this.loop = !!o.loop;
    this.vabMode = o.vabMode || 'room';
    this.mode = o.mode || 'hw';
    this.chunks = [];            // Float32Array interleaved ±1 (last may be short)
    this.chunkEvents = [];       // viz events per chunk
    this.chunkVoiceSnaps = [];   // 30 Hz voice snapshots per chunk
    this.snapshots = [];         // {ci, snap, policy} — engine at chunk ci start
    this.ended = false;
    this.endSeconds = null;      // precise total (set when ended)
    this.loopSeconds = null;     // kdt: time of the first loop-back (1/30 s res)
    this.vabPlan = null;
    this._engine = null;
    this._at = 0;                // chunk index the engine is positioned at
    this._maxChunk = 0;          // highest chunk index ever rendered + 1
    this._phase = 'render';      // 'render' | 'tail'
    this._tailSteps = 0;
    this._silentSteps = 0;
    this._stepsDone = 0;         // absolute 1/30 s steps simulated by this pass
    this._pendingKeyOffs = [];   // vab loop:false [{voice, step}]
    this._evSink = [];
    this._signal = o.signal || null;
    this._opts = o;
    this._booted = false;
  }

  /** Boot the engine (chunk-0 snapshot taken at t=0). */
  begin() {
    if (this._booted) return;
    const o = this._opts;
    const engine = o.mode === 'modern' ? new ModernEngine() : new HwEngine();
    this._engine = engine;
    engine.layerConfig = o.layerConfig || new LayerConfig(0, 0x7F, false);
    engine.onEvents = (evs) => { for (const e of evs) this._evSink.push(e); };

    if (this.kind === 'vab') {
      const plan = vabKeyOnPlan(o.vab, o.name || 'VAB', this.vabMode);
      this.vabPlan = plan;
      engine.loadVab(o.vab, plan);
      if (!this.loop) {
        this._pendingKeyOffs = vabLoopOffTimes(engine, plan)
          .map((k) => ({ voice: k.voice, step: Math.floor(k.seconds * 30) }))
          .sort((a, b) => a.step - b.step);
      }
    } else {
      engine.load(o.kdt, o.vab);
      engine.play();
    }
    this._booted = true;
    this._takeSnapshot(0);       // engine state at t=0 (chunk 0 start)
  }

  _policyBag() {
    return {
      phase: this._phase,
      tailSteps: this._tailSteps,
      silentSteps: this._silentSteps,
      stepsDone: this._stepsDone,
      pending: this._pendingKeyOffs.slice(),
      loopSeconds: this.loopSeconds,
    };
  }

  _restorePolicy(p) {
    this._phase = p.phase;
    this._tailSteps = p.tailSteps;
    this._silentSteps = p.silentSteps;
    this._stepsDone = p.stepsDone;
    this._pendingKeyOffs = p.pending.slice();
    this.loopSeconds = p.loopSeconds;
  }

  /** Snapshot at chunk boundary `ci` (engine must be positioned there).
   *  Bounded memory: chunk 0, every SNAPSHOT_EVERY-th, recent ones, and a
   *  sparse long-term spine (every 16 s) for far-back seeks. */
  _takeSnapshot(ci) {
    if (ci !== 0 && ci % SNAPSHOT_EVERY !== 0) return;
    this.snapshots.push({ ci, snap: snapshotEngine(this._engine), policy: this._policyBag() });
    if (this.snapshots.length > 80) {
      // drop one redundant middle snapshot (never index 0 / the newest)
      for (let i = 1; i < this.snapshots.length - 1; i++) {
        const s = this.snapshots[i];
        const onSpine = s.ci % (SNAPSHOT_EVERY * 8) === 0;
        const adjacent = this.snapshots.some((t, j) => j !== i && Math.abs(t.ci - s.ci) <= SNAPSHOT_EVERY);
        if (!onSpine && adjacent) { this.snapshots.splice(i, 1); break; }
      }
    }
  }

  get frontier() {
    let i = 0;
    while (i < this.chunks.length && this.chunks[i]) i++;
    return i;
  }

  get totalSeconds() {
    return this.ended ? this.endSeconds : this._maxChunk * CHUNK_SECONDS;
  }

  get renderedSeconds() {
    let s = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      if (this.chunks[i]) s = i * CHUNK_SECONDS + this.chunks[i].length / 2 / 44100;
    }
    return s;
  }

  /** Simulate chunk `ci` at the engine's current position (must be `ci`).
   *  All end-policy decisions happen PER STEP (1/30 s) — identical instants
   *  to renderFullTrack — so a straight run is bit-identical to it. */
  _simulateChunk(ci) {
    const engine = this._engine;
    const pcm = new Float32Array(CHUNK_FRAMES * 2);
    let pcmLen = 0;
    const voiceSnaps = [];
    this._evSink.length = 0;

    for (let s = 0; s < STEPS_PER_CHUNK; s++) {
      if (this._signal && this._signal.cancelled) { this._evSink.length = 0; throw new Error('render cancelled'); }
      const absStep = this._stepsDone;
      this._stepsDone++;

      // vab loop:false — issue due key-offs at the step boundary (SdUtKeyOffV
      // is a no-op when the port is already off → replay-safe). The paired
      // viz note-off mirrors the sequence path (smf_io key_off → onKeyOff).
      if (this._pendingKeyOffs.length && this._pendingKeyOffs[0].step <= absStep) {
        while (this._pendingKeyOffs.length && this._pendingKeyOffs[0].step <= absStep) {
          const k = this._pendingKeyOffs.shift();
          const port = engine.libsd.smf_port[k.voice];
          if (port.stat_16 !== 0) {
            this._evSink.push({ t: 'off', chan: 0, note: port.note_6, time: absStep / 30 });
            engine.libsd.SdUtKeyOffV(k.voice);
          }
        }
      }

      const framesEnd = (ci * STEPS_PER_CHUNK + s + 1) * STEP_FRAMES;
      engine.advanceTo(Math.floor(framesEnd * SYSCLK_PER_SAMPLE));
      const raw = engine.takeOutput();
      let stepSilent = true;
      if (raw.length) {
        if (pcmLen + raw.length > pcm.length) throw new Error('chunk overflow');
        for (let i = 0; i < raw.length; i++) {
          const v = raw[i] / 32768;
          pcm[pcmLen++] = v;
          if (stepSilent && Math.abs(v) > SILENCE_THRESHOLD) stepSilent = false;
        }
      }
      voiceSnaps.push(this._voiceSnap());

      // ---- end policy — PER STEP, fulltrack instants ----
      if (!this.ended) {
        if (this._phase === 'render') {
          const t = framesEnd / 44100;
          if (this.kind === 'kdt' && engine.looped && this.loopSeconds === null) {
            this.loopSeconds = t;
          }
          let stopNow = false;
          if (this.kind === 'kdt') {
            stopNow = (engine.looped && !this.loop) || engine.status === SEQ_END ||
                      t >= MAX_TOTAL_SECONDS;
          } else {
            // vab: the game's SFX key-on path (Sd_SfxPlay → SdVoKeyOn →
            // SdUtKeyOnV) gives each tone its authored ADSR — a drone whose
            // envelope decays sounds ONCE (the C-harness golden proves it: the
            // MAP302 drones die in ~1.2 s). End when every voice has gone
            // quiet (loop policies only matter for tones that sustain).
            stopNow = (this._pendingKeyOffs.length === 0 && this._allVoicesQuiet()) ||
                      t >= MAX_TOTAL_SECONDS;
          }
          if (stopNow) {
            engine.stop();
            this._phase = 'tail';
            this._tailSteps = 0;
            this._silentSteps = 0;
          }
        } else {
          // tail phase
          this._tailSteps++;
          this._silentSteps = stepSilent ? this._silentSteps + 1 : 0;
          if (this._silentSteps >= TAIL_SILENCE_STEPS || this._tailSteps >= TAIL_MAX_STEPS) {
            this.ended = true;
            this.endSeconds = (ci * CHUNK_FRAMES + pcmLen / 2) / 44100;
          }
        }
      }
      if (this.ended) break;   // fulltrack breaks at the same step — keep parity
    }

    this.chunkEvents[ci] = this._evSink.slice();
    this._evSink.length = 0;
    this.chunkVoiceSnaps[ci] = voiceSnaps;

    this._at = ci + 1;
    if (this._at > this._maxChunk) this._maxChunk = this._at;
    if (pcmLen === 0) { this.chunks[ci] = new Float32Array(0); return this.chunks[ci]; }
    this.chunks[ci] = pcmLen === pcm.length ? pcm : pcm.slice(0, pcmLen);
    return this.chunks[ci];
  }

  _allVoicesQuiet() {
    for (const v of this._engine.spu.voices) {
      if (v.adsr_phase !== 0 && v.reg_adsr_volume > 0) return false;
    }
    return true;
  }

  _voiceSnap() {
    const vs = this._engine.voiceState();
    const data = new Uint32Array(48);
    for (let i = 0; i < 24; i++) {
      const v = vs[i];
      data[i * 2] = ((v.on ? 0x8000 : 0) | (v.env & 0x7FFF)) >>> 0;
      data[i * 2 + 1] = ((v.note & 0x7F) | ((v.chan & 0xF) << 8) | ((v.prog & 0x7F) << 16)) >>> 0;
    }
    return { data };
  }

  /** Render forward from the engine's current position until chunk `ci`
   *  exists (or the track ends). */
  renderToChunk(ci) {
    while (!this.ended && this._at <= ci) {
      this._simulateChunk(this._at);
      this._takeSnapshot(this._at);   // engine now at the new chunk boundary
    }
    if (this.ended && this.endSeconds === null) this.endSeconds = this._maxChunk * CHUNK_SECONDS;
    return this.chunks[ci] || null;
  }

  /** Ensure chunk `ci` is available (seek target). Instant when rendered;
   *  otherwise restore the nearest snapshot at/before ci and simulate forward
   *  (re-rendering existing chunks with identical bytes — the engine must
   *  traverse them to reach ci in the correct state; deterministic). */
  ensureChunk(ci) {
    if (this.chunks[ci]) return this.chunks[ci];
    if (ci < 0) return null;
    let best = null;
    for (const s of this.snapshots) if (s.ci <= ci && (!best || s.ci > best.ci)) best = s;
    if (!best) return null;                       // chunk 0 snapshot always exists
    restoreEngine(this._engine, best.snap);
    this._restorePolicy(best.policy);
    this._at = best.ci;
    for (let idx = best.ci; idx <= ci; idx++) {
      this._simulateChunk(idx);
      this._takeSnapshot(this._at);
    }
    return this.chunks[ci] || null;
  }

  /** True when every chunk below the current extent is rendered (the whole
   *  rendered region is contiguous — always true with simulate-through). */
  isContiguous() {
    for (let i = 0; i < this.chunks.length; i++) if (!this.chunks[i]) return false;
    return true;
  }

  /** Rolling-window trim for INFINITE tracks (loop policies): drop chunks
   *  and snapshots far behind the playhead so memory stays bounded. Backward
   *  seeks beyond the window re-render deterministically from the spine. */
  trimWindow(playheadSec, keepSeconds = 180) {
    const cut = Math.floor((playheadSec - keepSeconds) / CHUNK_SECONDS);
    if (cut <= 4) return;
    for (let i = 0; i < cut; i++) {
      this.chunks[i] = null;
      if (this.chunkBuffers) this.chunkBuffers[i] = null;
    }
    if (this.snapshots.length > 24) {
      this.snapshots = this.snapshots.filter((s, i) =>
        s.ci === 0 || s.ci % 60 === 0 || i >= this.snapshots.length - 16);
    }
  }

  /** Merged viz data (events + 30 Hz voice snapshots) up to what's rendered. */
  vizData() {
    const events = [];
    const snaps = [];
    for (let i = 0; i < this.chunks.length; i++) {
      if (!this.chunks[i]) continue;
      if (this.chunkEvents[i]) for (const e of this.chunkEvents[i]) events.push(e);
      if (this.chunkVoiceSnaps[i]) {
        const arr = this.chunkVoiceSnaps[i];
        for (let s = 0; s < arr.length; s++) snaps.push({ t: i * CHUNK_SECONDS + s / 30, data: arr[s].data });
      }
    }
    const duration = this.ended ? this.endSeconds : Math.max(this.renderedSeconds, 0.001);
    return { events, snapshots: snaps, duration, loopSeconds: this.loopSeconds };
  }

  /** Concatenated PCM (export use). Throws if holes remain below the end. */
  fullPcm() {
    let n = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      if (!this.chunks[i]) throw new Error('track not fully rendered (hole at chunk ' + i + ')');
      n += this.chunks[i].length;
    }
    const out = new Float32Array(n);
    let o = 0;
    for (let i = 0; i < this.chunks.length; i++) { out.set(this.chunks[i], o); o += this.chunks[i].length; }
    return out;
  }

  destroy() {
    this._engine = null;
    this.chunks = null;
    this.snapshots = [];
  }
}
