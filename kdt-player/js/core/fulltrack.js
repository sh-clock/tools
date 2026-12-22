// fulltrack.js — full-track offline renderers for both engines and both
// track kinds.
//
// KDT render:
//   - loop OFF: from t=0 until the FIRST loop-back (the moment the driver
//     rewinds to its loop point — the whole song as heard once) or SEQ_END,
//     then key-off → release/reverb tail to silence (0.5 s) or 10 s cap.
//   - loop ON (finding F1): the driver NEVER stops — the render streams
//     indefinitely (a live cut at the maxSeconds cap; the player passes
//     capKeyOff for a graceful tailed ending at the cap). Bit-exact with the
//     game by construction. Non-looping sequences end at SEQ_END with the
//     same tail as loop-off (the loop flag cannot keep a finished song going).
//
// Ambient render (standalone VAB, no KDT — room/cutscene banks):
//   - key-on set = every audible tone (see AmbientEngine doc); the SPU voice
//     loop jump (current_address decrease) marks one VAG cycle.
//   - loop OFF: render until every keyed voice has wrapped once, then the
//     game's room-stop (SdVoKeyOff chain) + release tail to silence.
//   - loop ON: no end decision — the bank keeps sounding as the room does;
//     the render ends only at the maxSeconds cap (live cut, or a tailed
//     finish with capKeyOff).
//
// Rendering advances in 1/30 s steps so the 30 Hz voice snapshots are EXACT.
// The UI is kept responsive by yielding every ~0.5 s.
//
// Cancellation: pass `signal` ({cancelled:false}); a cancelled render throws
// at the next step boundary.
//
// Output: { pcm: Float32Array interleaved L/R @ 44100 Hz in ±1 scale,
//           duration, loop: {start, end}|null (seconds),
//           events, snapshots, kind: 'kdt'|'ambient', engine: 'hw'|'modern' }
// (HW Int16 output converted losslessly with /32768; the modern backend
//  emits int16-scale Float32, also /32768 — one scale for player, exports
//  and silence detection.)

import { HwEngine, ModernEngine, HwAmbientEngine, ModernAmbientEngine } from './engine.js';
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

/** Shared step-loop machinery for both renderers.
 *  endCheck(stepState) -> null | {type:'cut', frames} | {type:'tail'} */
async function runRender({
  engine, keyOffAtEnd, endCheck,      // endCheck(step) -> {type:'cut'|'tail', ...} | null
  onProgress = null, onYield = null, signal = null,
  onFrontier = null,                  // (totalFrames) => void — progressive playback
  onLiveEvents = null,                // (events[]) => void — streaming viz feed
  onSnapshot = null,                  // (snapshot) => void — streaming viz feed
  gate = null,                        // async () => void, awaited per step (throttle);
                                      // the render idles while it resolves slowly
  streaming = false,                  // true: pcm is not retained (pushed via onFrontier)
  maxFrames = Infinity,               // hard cap (streaming/loop-on renders)
  capKeyOff = false,                  // at the cap: key off + release tail (player
                                      // loop-on streams end gracefully instead of
                                      // cutting mid-music)
}) {
  let pcm = new Float32Array(1 << 18);
  let pcmLen = 0;                    // in SAMPLES (frames*2) in the buffer
  let totalFrames = 0;               // timeline frames rendered (never resets)
  let reportedLen = 0;               // samples already handed out via onFrontier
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
  const snapshots = [];
  const takeSnapshot = (t) => {
    const vs = engine.voiceState();
    const data = new Uint32Array(48);
    for (let i = 0; i < 24; i++) {
      const v = vs[i];
      data[i * 2] = ((v.on ? 0x8000 : 0) | (v.env & 0x7FFF)) >>> 0;
      data[i * 2 + 1] = ((v.note & 0x7F) | ((v.chan & 0xF) << 8) | ((v.prog & 0x7F) << 16)) >>> 0;
    }
    const snap = { t, data };
    snapshots.push(snap);
    if (onSnapshot) onSnapshot(snap);
  };
  takeSnapshot(0);
  let nextSnapT = STEP_SECONDS;

  const frames = () => totalFrames;
  let stepCount = 0;
  let phase = 'render';
  const report = () => { if (onProgress) onProgress({ phase, seconds: frames() / SAMPLE_RATE }); };

  // events: collect locally AND feed the streaming viz live (main.js passes
  // onLiveEvents for streamed playback — before this hook existed the live
  // piano roll never received a single event during streaming)
  const eventsLocal = [];
  const prevOnEvents = engine.onEvents;
  engine.onEvents = (evs) => {
    for (const e of evs) eventsLocal.push(e);
    if (onLiveEvents && evs.length) onLiveEvents(evs);
  };

  for (;;) {
    if (signal && signal.cancelled) throw new RenderCancelled();
    if (++stepCount > MAX_STEPS) break;

    const targetSysclk = Math.floor((totalFrames + STEP_FRAMES) * SYSCLK_PER_SAMPLE);
    engine.advanceTo(targetSysclk);
    const raw = engine.takeOutput();
    let chunk = null;
    if (raw.length > 0) {
      chunk = new Float32Array(raw.length);
      for (let i = 0; i < raw.length; i++) chunk[i] = raw[i] / 32768;
      ensure(chunk.length);
      pcm.set(chunk, pcmLen);
      pcmLen += chunk.length;
      totalFrames += raw.length >> 1;
    }

    const t = totalFrames / SAMPLE_RATE;
    while (nextSnapT <= t + 1e-9) {
      takeSnapshot(nextSnapT);
      nextSnapT += STEP_SECONDS;
    }

    if (stepCount % STEPS_PER_PROGRESS === 0) report();
    if (onYield && stepCount % STEPS_PER_YIELD === 0) await onYield();
    if (gate) await gate();
    if (signal && signal.cancelled) throw new RenderCancelled();

    // incremental hand-off (both modes): the DELTA since the last call
    if (onFrontier && pcmLen > reportedLen) {
      onFrontier(pcm.subarray(reportedLen, pcmLen), totalFrames);
    }
    if (streaming) { pcmLen = 0; reportedLen = 0; }
    else { reportedLen = pcmLen; }

    if (totalFrames >= maxFrames) {
      // capKeyOff alone decides (A5): key off at this step boundary + release
      // tail. The shipped form `capKeyOff && keyOffAtEnd` was unsatisfiable —
      // callers pass keyOffAtEnd=!loop while capKeyOff requires loop — so the
      // "graceful tailed finish at the cap" never fired (hard cut instead).
      // keyOffAtEnd still governs only the endCheck path above.
      if (capKeyOff) { engine.stop(); phase = 'tail'; }
      break;
    }

    const decision = endCheck ? endCheck({ frames: frames(), seconds: t }) : null;
    if (decision && decision.type === 'tail') {
      if (keyOffAtEnd) engine.stop();
      phase = 'tail';
      break;
    }
    if (frames() / SAMPLE_RATE >= MAX_TOTAL_SECONDS - 1e-9) {
      // pathological guard: fall back to a tailed render
      if (keyOffAtEnd) engine.stop();
      phase = 'tail';
      break;
    }
  }

  if (phase === 'tail') {
    // ---- tail phase: watch for silence (on the normalized chunk) ----
    let tailSteps = 0, silentSteps = 0;
    for (;;) {
      if (signal && signal.cancelled) throw new RenderCancelled();
      if (++stepCount > MAX_STEPS) break;
      const targetSysclk = Math.floor((totalFrames + STEP_FRAMES) * SYSCLK_PER_SAMPLE);
      engine.advanceTo(targetSysclk);
      const raw = engine.takeOutput();
      let chunk = null;
      if (raw.length > 0) {
        chunk = new Float32Array(raw.length);
        for (let i = 0; i < raw.length; i++) chunk[i] = raw[i] / 32768;
        ensure(chunk.length);
        pcm.set(chunk, pcmLen);
        pcmLen += chunk.length;
        totalFrames += raw.length >> 1;
        if (onFrontier && pcmLen > reportedLen) onFrontier(pcm.subarray(reportedLen, pcmLen), totalFrames);
        reportedLen = pcmLen;
      }
      const t = totalFrames / SAMPLE_RATE;
      while (nextSnapT <= t + 1e-9) {
        takeSnapshot(nextSnapT);
        nextSnapT += STEP_SECONDS;
      }
      tailSteps++;
      let silent = true;
      if (chunk) {
        for (let i = 0; i < chunk.length; i++) {
          if (Math.abs(chunk[i]) > SILENCE_THRESHOLD) { silent = false; break; }
        }
      }
      silentSteps = silent ? silentSteps + 1 : 0;
      if (stepCount % STEPS_PER_PROGRESS === 0) report();
      if (onYield && stepCount % STEPS_PER_YIELD === 0) await onYield();
      if (silentSteps >= TAIL_SILENCE_STEPS) break;
      if (tailSteps * STEP_SECONDS >= TAIL_MAX_SECONDS) break;
    }
  }

  // exact-size copy (do not retain the up-to-2x growth buffer)
  const out = new Float32Array(pcmLen);
  out.set(pcm.subarray(0, pcmLen));
  engine.onEvents = prevOnEvents;

  if (onProgress) onProgress({ phase: 'done', seconds: (out.length >> 1) / SAMPLE_RATE });
  return { pcm: out, snapshots, events: eventsLocal };
}

/** KDT full-track render. */
export async function renderFullTrack({
  kdt, vab, layerConfig,
  mode = 'hw',                     // 'hw' | 'modern'
  loop = false,                    // loop ON: the driver keeps looping (streaming
                                   // continuation — exact game behavior; finding F1)
  onProgress = null,
  onYield = null,
  signal = null,
  onFrontier = null,
  onLiveEvents = null,              // streaming viz feed (called per event batch)
  onSnapshot = null,                // streaming viz feed (called per 30 Hz snapshot)
  gate = null,                     // per-step throttle (streaming playback)
  streaming = false,               // push-only mode (unbounded loop-on playback)
  maxSeconds = 480,                // cap for loop-on renders (finite comparisons)
  capKeyOff = false,               // tailed finish at the cap (player streams)
}) {
  const engine = mode === 'modern' ? new ModernEngine() : new HwEngine();
  engine.layerConfig = layerConfig || new LayerConfig(0, 0x7F, false);
  engine.load(kdt, vab);
  engine.play();

  // loop ON: no end decision — the driver continues as the game does
  // (streaming). The render ends only at the maxSeconds cap (no tail — a
  // live cut at the cap instant). loop OFF: stop at the first rewind or
  // SEQ_END, then the release tail (the finite once-through render).
  const maxFrames = loop ? Math.max(1, Math.floor(maxSeconds * SAMPLE_RATE)) : Infinity;
  const endCheck = loop ? null : ({ seconds }) => {
    if (engine.looped || engine.status === SEQ_END) return { type: 'tail' };
    return null;
  };

  const rendered = await runRender({
    engine, keyOffAtEnd: !loop, endCheck,
    onProgress, onYield, signal, onFrontier, onLiveEvents, onSnapshot, gate,
    streaming: loop && streaming, maxFrames, capKeyOff: capKeyOff && loop,
  });
  let outPcm = rendered.pcm;
  // live-cut loop-on renders are trimmed to the exact cap; capKeyOff renders
  // KEEP their release tail — trimming would cut the tailed ending off
  // (the C harness --capoff mode mirrors this: no final trim)
  if (loop && !capKeyOff && (outPcm.length >> 1) > maxFrames) outPcm = outPcm.subarray(0, maxFrames * 2);
  return {
    pcm: outPcm,
    sampleRate: SAMPLE_RATE,
    duration: (outPcm.length >> 1) / SAMPLE_RATE,
    loop: null,
    events: rendered.events,
    snapshots: rendered.snapshots,
    kind: 'kdt',
    engine: mode,
  };
}

/** Standalone-VAB (ambient) full-track render. */
export async function renderAmbient({
  vab, depth = null,
  mode = 'hw',
  loop = false,
  onProgress = null,
  onYield = null,
  signal = null,
  onFrontier = null,
  onLiveEvents = null,
  onSnapshot = null,
  gate = null,
  streaming = false,
  maxSeconds = 480,
  capKeyOff = false,
}) {
  const engine = mode === 'modern' ? new ModernAmbientEngine() : new HwAmbientEngine();
  engine.load(vab, depth === undefined ? null : depth);
  const nVoices = engine.keyOnAudible();
  const events = engine.takeKeyOnEvents();
  if (nVoices === 0) {
    return {
      pcm: new Float32Array(0), sampleRate: SAMPLE_RATE, duration: 0,
      loop: null, events, snapshots: [], kind: 'ambient', engine: mode,
    };
  }
  engine.start();
  if (onLiveEvents && events.length) onLiveEvents(events);   // key-ons at t≈0

  // per-voice wrap bookkeeping (loop OFF end: all wrapped once → room-stop)
  const wrapCount = () => {
    const m = new Map();
    for (const w of engine.wraps) m.set(w.voice, (m.get(w.voice) || 0) + 1);
    return m;
  };
  const maxFrames = loop ? Math.max(1, Math.floor(maxSeconds * SAMPLE_RATE)) : Infinity;
  const endCheck = loop ? null : () => {
    const counts = wrapCount();
    if (engine.keyed.every(k => (counts.get(k.voice) || 0) >= 1)) return { type: 'tail' };
    return null;
  };

  const rendered = await runRender({
    engine, keyOffAtEnd: !loop, endCheck,
    onProgress, onYield, signal, onFrontier, onSnapshot, gate,
    streaming: loop && streaming, maxFrames, capKeyOff: capKeyOff && loop,
  });
  let outPcm = rendered.pcm;
  // same rule as renderFullTrack: a capKeyOff render keeps its release tail
  if (loop && !capKeyOff && (outPcm.length >> 1) > maxFrames) outPcm = outPcm.subarray(0, maxFrames * 2);
  return {
    pcm: outPcm,
    sampleRate: SAMPLE_RATE,
    duration: (outPcm.length >> 1) / SAMPLE_RATE,
    loop: null,
    events,
    snapshots: rendered.snapshots,
    kind: 'ambient',
    engine: mode,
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
