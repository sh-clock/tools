// fulltrack.js — full-track offline renderer for both engines.
//
// Renders from t=0 until the sequence's natural end:
//   - looping KDTs: until the FIRST loop-back (the moment the driver rewinds
//     to its loop point — i.e. the whole song as heard once) — detected via
//     engine.looped (set in engine.tick from any track position rewinding).
//   - non-looping sequences: until SEQ_END (all tracks EOF).
// then stops the sequencer (keys off → releases) and continues rendering the
// release/reverb tail until silence (0.5 s) or a 10 s cap. The 480 s total
// cap ALSO enters the tail phase (a truncated song still gets its release).
//
// Rendering advances in 1/30 s steps so the 30 Hz voice snapshots are EXACT
// (state read at the step boundary, after advancing to that time; the t=0
// snapshot is taken before any audio). The UI is kept responsive by yielding
// every ~0.5 s of audio (measured max main-thread gap ~57 ms).
//
// Cancellation: pass `signal` ({cancelled:false}); a cancelled render throws
// at the next step boundary — used by the app to supersede in-flight renders.
//
// Output: Float32Array interleaved L/R @ 44100 Hz in ±1 scale (HW Int16 output
// converted losslessly with /32768; the modern backend emits int16-scale
// Float32, also /32768 — one scale for player, exports and silence detection).

import { HwEngine, ModernEngine } from './engine.js';
import { LayerConfig } from './layers.js';
import { SEQ_END } from './constants.js';

const SAMPLE_RATE = 44100;
const SYSCLK_PER_SAMPLE = 768;
const STEP_SECONDS = 1 / 30;        // snapshot cadence
const STEPS_PER_PROGRESS = 8;       // ~0.27 s
const STEPS_PER_YIELD = 15;         // ~0.5 s
const TAIL_MAX_SECONDS = 10;
const TAIL_SILENCE_STEPS = 15;      // 0.5 s of consecutive silent steps
const SILENCE_THRESHOLD = 1e-4;     // float amplitude (~3 int16 LSB)
const MAX_TOTAL_SECONDS = 480;      // pathological guard (no loop, no EOF)
const MAX_STEPS = 400000;           // belt-and-braces loop guard (3.7 h of steps)

export class RenderCancelled extends Error {
  constructor() { super('render cancelled'); }
}

export async function renderFullTrack({
  kdt, vab, layerConfig,
  mode = 'hw',                     // 'hw' | 'modern'
  onProgress = null,                // ({phase:'render'|'tail'|'done', seconds}) => void
  onYield = null,                   // async () => void, called every ~0.5 s
  signal = null,                    // {cancelled:false} — abort at the next step
}) {
  const engine = mode === 'modern' ? new ModernEngine() : new HwEngine();
  engine.layerConfig = layerConfig || new LayerConfig(0, 0x7F, false);
  const events = [];
  engine.onEvents = (evs) => { for (const e of evs) events.push(e); };
  engine.load(kdt, vab);
  engine.play();

  // growing output buffer (interleaved Float32, ±1 scale)
  let pcm = new Float32Array(1 << 18);
  let pcmLen = 0;                    // in SAMPLES (frames*2)
  const ensure = (n) => {
    if (pcmLen + n <= pcm.length) return;
    let cap = pcm.length;
    while (cap < pcmLen + n) cap *= 2;
    const nb = new Float32Array(cap);
    nb.set(pcm.subarray(0, pcmLen));
    pcm = nb;
  };

  const STEP_FRAMES = Math.round(STEP_SECONDS * SAMPLE_RATE);   // 1470
  const STEP_SYSCLK = STEP_FRAMES * SYSCLK_PER_SAMPLE;

  const snapshots = [];              // {t, data: Uint32Array(48)}
  const takeSnapshot = (t) => {
    const vs = engine.voiceState();
    const data = new Uint32Array(48);
    for (let i = 0; i < 24; i++) {
      const v = vs[i];
      data[i * 2] = ((v.on ? 0x8000 : 0) | (v.env & 0x7FFF)) >>> 0;
      data[i * 2 + 1] = ((v.note & 0x7F) | ((v.chan & 0xF) << 8) | ((v.prog & 0x7F) << 16)) >>> 0;
    }
    snapshots.push({ t, data });
  };
  // the t=0 snapshot is the state BEFORE any audio (all voices off)
  takeSnapshot(0);
  let nextSnapT = STEP_SECONDS;

  const totalSeconds = () => (pcmLen >> 1) / SAMPLE_RATE;

  let ended = false;                 // loop-back or SEQ_END or cap seen
  let tailSteps = 0;
  let silentSteps = 0;
  let stepCount = 0;
  let phase = 'render';

  const report = () => {
    if (onProgress) onProgress({ phase, seconds: totalSeconds() });
  };

  for (;;) {
    if (signal && signal.cancelled) throw new RenderCancelled();
    if (++stepCount > MAX_STEPS) break;         // belt-and-braces guard

    // advance exactly one step
    const targetSysclk = Math.floor(((pcmLen >> 1) + STEP_FRAMES) * SYSCLK_PER_SAMPLE);
    engine.advanceTo(targetSysclk);
    const raw = engine.takeOutput();
    let chunk = null;               // normalized (±1) floats, interleaved
    if (raw.length > 0) {
      chunk = new Float32Array(raw.length);
      for (let i = 0; i < raw.length; i++) chunk[i] = raw[i] / 32768;
      ensure(chunk.length);
      pcm.set(chunk, pcmLen);
      pcmLen += chunk.length;
    }

    const t = totalSeconds();
    while (nextSnapT <= t + 1e-9) {
      takeSnapshot(nextSnapT);
      nextSnapT += STEP_SECONDS;
    }

    if (stepCount % STEPS_PER_PROGRESS === 0) report();
    if (onYield && stepCount % STEPS_PER_YIELD === 0) await onYield();
    if (signal && signal.cancelled) throw new RenderCancelled();

    if (!ended) {
      if (engine.looped || engine.status === SEQ_END ||
          totalSeconds() >= MAX_TOTAL_SECONDS - 1e-9) {
        ended = true;
        engine.stop();               // keys off → releases; ticks stop
        phase = 'tail';
        tailSteps = 0;
        silentSteps = 0;
        report();
      }
      continue;
    }

    // ---- tail phase: watch for silence (on the normalized chunk) ----
    tailSteps++;
    let silent = true;
    if (chunk) {
      for (let i = 0; i < chunk.length; i++) {
        if (Math.abs(chunk[i]) > SILENCE_THRESHOLD) { silent = false; break; }
      }
    }
    silentSteps = silent ? silentSteps + 1 : 0;
    if (silentSteps >= TAIL_SILENCE_STEPS) break;
    if (tailSteps * STEP_SECONDS >= TAIL_MAX_SECONDS) break;
  }

  engine.stop();

  // exact-size copy (do not retain the up-to-2x growth buffer)
  const out = new Float32Array(pcmLen);
  out.set(pcm.subarray(0, pcmLen));

  if (onProgress) onProgress({ phase: 'done', seconds: (out.length >> 1) / SAMPLE_RATE });
  return {
    pcm: out,
    sampleRate: SAMPLE_RATE,
    duration: (out.length >> 1) / SAMPLE_RATE,
    events,
    snapshots,
    engine: mode,                    // 'hw' | 'modern'
  };
}

/** Float32 [-1,1] → Int16 via round(x*32768) clamped to [-32768, 32767].
 *  Exact for values that came from Int16 (HW engine): x/32768*32768 === x. */
export function floatToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    let x = f32[i];
    if (Number.isNaN(x)) x = 0;
    if (x < -1) x = -1;
    else if (x > 0.999969482) x = 0.999969482;   // *32768 → 32767
    out[i] = Math.round(x * 32768);
  }
  return out;
}
