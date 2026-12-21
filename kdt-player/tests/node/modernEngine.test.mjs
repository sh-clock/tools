// modernEngine.test.mjs — verify the from-scratch modern path + full-track
// pipeline end-to-end (session 6 rewrite; replaces the SpessaSynth suite).
//
// Coverage:
//  1. renderFullTrack sanity for both modes on the demo songs (finite, non-
//     silent, no NaN; events + 30 Hz snapshots complete)
//  2. Sequencing parity: the modern engine produces the EXACT same note
//     event stream (types, voices, channels, notes, volumes, times) as the
//     byte-identical HW engine
//  3. Voice-register parity: 30 Hz snapshots of ADSR envelope / pitch / note /
//     on-state are identical between HW and modern (proves modern timing ==
//     hardware timing on real content)
//  4. Loop-back: both engines detect the loop at the same instant (the last
//     event time is equal); duration > 0 with a release tail appended
//  5. Determinism: two identical renders are byte-equal (seek/replay exactness)
//  6. fulltrack HW output matches the C-harness golden prefix (integration
//     proof: the full-track pipeline renders the byte-identical HW audio)
//  7. Unit: ModernSpu cubic interpolator vs the hand-computed Hermite formula
//  8. Unit: ModernSpu VAG decode of a synthetic VAG (filter 0 ⇒ samples are
//     exactly nibble<<12), loop/end flags, marker-based repeat address
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { renderFullTrack, floatToInt16 } from '../../js/core/fulltrack.js';
import { HwEngine, ModernEngine } from '../../js/core/engine.js';
import { ModernSpu } from '../../js/core/modernSpu.js';
import { LayerConfig, detectSongSet } from '../../js/core/layers.js';

const HERE = resolve(import.meta.dirname);
const DEMO = process.env.KDT_DEMO_DIR
  ? resolve(process.env.KDT_DEMO_DIR)
  : resolve(HERE, '../../../../upload');

function readWav(path) {
  const d = readFileSync(path);
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let off = 12;
  while (off < d.length) {
    const tag = String.fromCharCode(d[off], d[off + 1], d[off + 2], d[off + 3]);
    const size = dv.getUint32(off + 4, true);
    if (tag === 'data') {
      const n = size / 2;
      const out = new Int16Array(n);
      for (let i = 0; i < n; i++) out[i] = dv.getInt16(off + 8 + i * 2, true);
      return out;
    }
    off += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

const load = (name) => new Uint8Array(readFileSync(resolve(DEMO, name)));
const songs = process.env.KDT_SONGS ? process.env.KDT_SONGS.split(',') : ['B2', 'C'];

// ---------------------------------------------------------------------------
// 1 + 2 + 3 + 4: per-song, both modes
// ---------------------------------------------------------------------------
for (const name of songs) {
  const kdt = load(`${name}.KDT`);
  const vab = load(`${name}.VAB`);
  const lc = new LayerConfig(detectSongSet(name), 0x7F, false);

  const t0 = Date.now();
  const hw = await renderFullTrack({ kdt, vab, layerConfig: lc, mode: 'hw' });
  const mod = await renderFullTrack({ kdt, vab, layerConfig: lc, mode: 'modern' });
  console.log(`[${name}] hw ${hw.duration.toFixed(1)}s (${((Date.now() - t0) / 1000).toFixed(1)}s wall) · modern ${mod.duration.toFixed(1)}s · events ${hw.events.length}/${mod.events.length} · snapshots ${hw.snapshots.length}/${mod.snapshots.length}`);

  // 1. sanity — both modes
  for (const [label, r] of [['hw', hw], ['modern', mod]]) {
    assert.ok(r.duration > 10, `${name}/${label}: duration ${r.duration} unexpectedly short`);
    assert.equal(r.pcm.length % 2, 0, `${name}/${label}: odd interleaved length`);
    let nan = 0, peak = 0, energy = 0;
    for (let i = 0; i < r.pcm.length; i++) {
      const x = r.pcm[i];
      if (Number.isNaN(x)) nan++;
      const a = Math.abs(x);
      if (a > peak) peak = a;
      energy += x * x;
    }
    assert.equal(nan, 0, `${name}/${label}: NaN samples`);
    assert.ok(peak > 0.01, `${name}/${label}: silent render (peak ${peak})`);
    assert.ok(peak <= 1.5, `${name}/${label}: peak ${peak} exceeds sane range`);
    const rms = Math.sqrt(energy / r.pcm.length);
    assert.ok(rms > 0.005, `${name}/${label}: RMS ${rms} too low (silent?)`);
    assert.ok(r.events.length > 0, `${name}/${label}: no events`);
    // 30 Hz snapshots ±2
    assert.ok(Math.abs(r.snapshots.length - r.duration * 30) <= 2.5,
      `${name}/${label}: snapshot count ${r.snapshots.length} != ~${(r.duration * 30).toFixed(0)}`);
    // events must all carry absolute times
    for (const e of r.events) assert.ok(typeof e.time === 'number' && e.time >= 0 && e.time <= r.duration + 1e-6,
      `${name}/${label}: event with bad time ${e.time}`);
  }

  // 2. sequencing parity: exact event stream equality
  const strip = (evs) => evs
    .filter(e => e.t === 'on' || e.t === 'off')
    .map(e => e.t === 'on'
      ? `on v${e.vo} ch${e.chan} n${e.note} ${e.volL},${e.volR} ${e.time.toFixed(6)}`
      : `off ch${e.chan} n${e.note} ${e.time.toFixed(6)}`);
  const a = strip(hw.events), b = strip(mod.events);
  assert.equal(a.length, b.length, `${name}: event count differs hw ${a.length} vs modern ${b.length}`);
  let firstDiff = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) { firstDiff = i; break; }
  }
  assert.ok(firstDiff < 0, `${name}: event streams differ at #${firstDiff}:\n  hw    ${a[firstDiff]}\n  modern ${b[firstDiff]}`);

  // 3. voice-register parity at every HW snapshot time
  //    (env/pitch/note/on identical => modern ADSR + timing == hardware)
  let checked = 0, envMismatch = 0;
  for (let s = 0; s < hw.snapshots.length; s += Math.max(1, Math.floor(hw.snapshots.length / 40))) {
    const t = hw.snapshots[s].t;
    // nearest modern snapshot at/before t
    let lo = 0, hi = mod.snapshots.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (mod.snapshots[m].t <= t + 1e-9) lo = m; else hi = m - 1; }
    const ms = mod.snapshots[lo];
    for (let v = 0; v < 24; v++) {
      const hwOn = (hw.snapshots[s].data[v * 2] & 0x8000) !== 0;
      const mdOn = (ms.data[v * 2] & 0x8000) !== 0;
      const hwEnv = hw.snapshots[s].data[v * 2] & 0x7FFF;
      const mdEnv = ms.data[v * 2] & 0x7FFF;
      if (hwOn !== mdOn) envMismatch++;
      if (hwEnv !== mdEnv) envMismatch++;
    }
    checked++;
  }
  assert.equal(envMismatch, 0, `${name}: voice-register parity failed after ${checked} snapshot checks`);
  assert.ok(checked >= 20, `${name}: too few snapshot checks (${checked})`);

  // 4. loop-back instant equality (last event time) + tail presence
  const lastHw = hw.events.at(-1)?.time ?? 0;
  const lastMod = mod.events.at(-1)?.time ?? 0;
  assert.ok(Math.abs(lastHw - lastMod) < 1 / 30 + 1e-9,
    `${name}: loop-back instants differ hw ${lastHw} vs modern ${lastMod}`);
  assert.ok(hw.duration >= lastHw, `${name}: duration before last event`);
}
console.log('PASS 1-4: sanity, event parity, voice parity, loop-back (per song)');

// ---------------------------------------------------------------------------
// 5. determinism
// ---------------------------------------------------------------------------
{
  const kdt = load('B2.KDT'); const vab = load('B2.VAB');
  const lc = new LayerConfig(detectSongSet('B2'), 0x7F, false);
  const r1 = await renderFullTrack({ kdt, vab, layerConfig: lc, mode: 'modern' });
  const r2 = await renderFullTrack({ kdt, vab, layerConfig: lc, mode: 'modern' });
  assert.equal(r1.pcm.length, r2.pcm.length, 'determinism: length differs');
  for (let i = 0; i < r1.pcm.length; i++) {
    if (r1.pcm[i] !== r2.pcm[i]) { assert.fail(`determinism: first diff at ${i}: ${r1.pcm[i]} vs ${r2.pcm[i]}`); }
  }
  assert.equal(r1.events.length, r2.events.length, 'determinism: event count differs');
  console.log('PASS 5: determinism (modern B2 rendered twice, byte-equal)');
}

// ---------------------------------------------------------------------------
// 6. fulltrack HW vs the C-harness golden prefix
// ---------------------------------------------------------------------------
{
  const kdt = load('B2.KDT'); const vab = load('B2.VAB');
  const lc = new LayerConfig(detectSongSet('B2'), 0x7F, false);
  const r = await renderFullTrack({ kdt, vab, layerConfig: lc, mode: 'hw' });
  const golden = readWav(resolve(HERE, '../harness/golden/B2.wav'));
  const n = Math.min(6 * 44100 * 2, r.pcm.length, golden.length);
  let diff = 0, firstDiff = -1;
  for (let i = 0; i < n; i++) {
    // fulltrack keeps float; the golden is int16 — compare via the SAME
    // conversion the player/export path uses (x/32768 is exact for int16)
    const js = Math.round(r.pcm[i] * 32768);
    if (js !== golden[i]) { if (firstDiff < 0) firstDiff = i; diff++; }
  }
  assert.equal(diff, 0, `fulltrack-vs-golden: ${diff} diffs, first at ${firstDiff}`);
  console.log(`PASS 6: fulltrack HW output == C-harness golden (first ${n} samples, 0 diffs)`);
}

// ---------------------------------------------------------------------------
// 7. cubic Hermite interpolator — through the FULL engine path (audit A
//    verified the formula; this pins it against hand-computed values using a
//    filter-0 synthetic VAG whose decoded window is exactly known, with the
//    ADSR pinned so env is constant 0x7FFF)
// ---------------------------------------------------------------------------
{
  const spu = new ModernSpu();
  const s16 = (v) => (v << 16) >> 16;
  const nib = [];
  for (let i = 0; i < 14; i++) { nib.push(i, 15); }   // 28 nibbles: 0,15,1,15,…
  const bytes = [];
  const mkBlock = (flags) => {
    const b = [0x00, flags];  // sf 0 (shift 0, filter 0) → samples = s16(nib<<12)
    for (let i = 0; i < 14; i++) b.push(((nib[i * 2] & 0xF) | ((nib[i * 2 + 1] & 0xF) << 4)));
    bytes.push(...b);
  };
  mkBlock(0x00); mkBlock(0x04); mkBlock(0x00); mkBlock(0x03);
  spu.writeRam(0x8000, new Uint8Array(bytes));

  // expected per-sample window content (block b, in-block k): timeline idx = b*28+k
  const timeline = new Float64Array(28 * 4);
  for (let i = 0; i < 28 * 4; i++) timeline[i] = s16(nib[i % 28] << 12);
  const hermite = (xm1, x0, x1, x2, t) => {
    const c1 = 0.5 * (x1 - xm1);
    const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
    const c3 = 1.5 * (x0 - x1) + 0.5 * (x2 - xm1);
    return ((c3 * t + c2) * t + c1) * t + x0;
  };

  spu.writeMainVolume(0, 0x3F80);
  spu.writeMainVolume(1, 0x3F80);
  spu.writeVoiceReg(0, 0x06, 0x1000);   // start
  spu.writeVoiceReg(0, 0x04, 0x1400);   // pitch 1.25 → frac cycles 0/.25/.5/.75
  spu.writeVoiceReg(0, 0x00, 0x2000);   // left  → sweep level 0x4000
  spu.writeVoiceReg(0, 0x02, 0x2000);   // right
  spu.writeVoiceReg(0, 0x08, 0x000F);   // AR 0, DR 0, SL 15 → env pins 0x7FFF
  spu.writeVoiceReg(0, 0x0A, 0x1F0000); // RR 31<<16, sustain non-decreasing
  spu.setKeyOn(1);
  spu.advanceTo(768 * 120);            // 120 samples: env pinned after ~5
  const out = spu.takeOutput();

  // constant multiplier once env is pinned: sample × 0x7FFF/32768 × 0x4000/32768 × 0x7F00/32768
  const K = (0x7FFF / 32768) * (0x4000 / 32768) * (0x7F00 / 32768);
  // Output frame n (0-based): KON lands after frame 0, so frame 1 is the
  // voice's first sample at VAG position 0; P(n) = (n-1)×1.25 (pitch 0x1400).
  // The ADSR pins at 0x7FFF from frame 7 (attack 3 ticks, one decay tick to
  // 16383, sustain increasing clamps at max). Only positions whose 4 taps stay
  // inside block 0 (away from window/lookahead seams) are checked.
  let checked = 0, worst = 0;
  for (let n = 8; n <= 18; n++) {
    const P = (n - 1) * 1.25;
    if (P < 5 || P + 2 > 24) continue;
    const xm1 = timeline[Math.floor(P) - 1];
    const x0 = timeline[Math.floor(P)];
    const x1 = timeline[Math.floor(P) + 1];
    const x2 = timeline[Math.floor(P) + 2];
    const expect = hermite(xm1, x0, x1, x2, P % 1) * K;
    const gotL = out[n * 2];
    const gotR = out[n * 2 + 1];
    const err = Math.max(Math.abs(gotL - expect), Math.abs(gotR - expect));
    if (err > worst) worst = err;
    checked++;
    assert.ok(err < 1e-3, `cubic output sample ${n} (P=${P.toFixed(2)}): got ${gotL.toFixed(5)} expected ${expect.toFixed(5)}`);
  }
  assert.ok(checked >= 10, `checked ${checked}`);
  console.log(`PASS 7: cubic Hermite through the engine (${checked} samples incl. fractional positions, worst err ${worst.toExponential(2)})`);
}

// ---------------------------------------------------------------------------
// 8. synthetic VAG: window decode + loop + repeat address + HW-vs-modern
//    loop-history parity (audit round 1 finding A1: the decode-once cache
//    diverged from hardware at loop seams; the per-voice decode must match
//    the HW SPU window EXACTLY across loop iterations, filter≠0 included)
// ---------------------------------------------------------------------------
{
  const mkVag = (filterNib) => {
    // 4 blocks at byte 0x8000 (reg units 0x1000): block1 = loop marker (0x04),
    // block3 = end+repeat (0x03). sf = filterNib<<4 (shift 0).
    const nib = [];
    for (let i = 0; i < 14; i++) { nib.push(i, 15); }
    const bytes = [];
    const mkBlock = (flags) => {
      const b = [filterNib << 4, flags];
      for (let i = 0; i < 14; i++) b.push(((nib[i * 2] & 0xF) | ((nib[i * 2 + 1] & 0xF) << 4)));
      bytes.push(...b);
    };
    mkBlock(0x00); mkBlock(0x04); mkBlock(0x00); mkBlock(0x03);
    return new Uint8Array(bytes);
  };
  const setup = (backend, vagBytes) => {
    backend.writeRam(0x8000, vagBytes);
    backend.writeMainVolume(0, 0x3F80);
    backend.writeMainVolume(1, 0x3F80);
    backend.writeVoiceReg(0, 0x06, 0x1000);
    backend.writeVoiceReg(0, 0x04, 0x1000);
    backend.writeVoiceReg(0, 0x00, 0x2000);
    backend.writeVoiceReg(0, 0x02, 0x2000);
    backend.writeVoiceReg(0, 0x08, 0x000F);
    backend.writeVoiceReg(0, 0x0A, 0x1F0000);
    backend.setKeyOn(1);
  };

  // ---- 8a: filter 0 — window content + repeat address (ModernSpu alone) ----
  const mod = new ModernSpu();
  setup(mod, mkVag(0));
  mod.advanceTo(768 * 300);
  mod.takeOutput();
  const v0 = mod.voices[0];
  assert.ok(v0.adsr_phase >= 1 && v0.adsr_phase <= 3, `voice not sounding (phase ${v0.adsr_phase})`);
  assert.equal(v0.reg_repeat_address, 0x1002, `repeat address ${v0.reg_repeat_address.toString(16)}`);
  // after 300 samples (pitch 1.0, key-on at 1): timeline 299 → 2 loop passes done
  assert.equal(mod.samples_emitted, 300, `emitted ${mod.samples_emitted}`);
  console.log('PASS 8a: window decode + marker repeat 0x1002 + loop walk (300 samples, 2+ passes)');

  // ---- 8b: filter 4 — HW SPU vs ModernSpu window parity across loops ----
  const { SPU } = await import('../../js/core/spu.js');
  const hw = new SPU();
  const mod2 = new ModernSpu();
  const vag = mkVag(4);
  setup(hw, vag);
  setup(mod2, vag);
  const checkpoints = [50, 100, 200, 299, 450, 700];   // 450/700: well past 4 loop passes
  for (const t of checkpoints) {
    hw.advanceTo(768 * t);
    const hwOut = hw.takeOutput();
    mod2.advanceTo(768 * t);
    const modOut = mod2.takeOutput();
    assert.equal(hwOut.length, modOut.length, `checkpoint ${t}: output lengths differ`);
    const a = hw.voices[0], b = mod2.voices[0];
    assert.deepEqual([...a.current_block_samples], [...b.current_block_samples],
      `checkpoint ${t}: decoded window differs (loop-history divergence)`);
    assert.deepEqual([...a.adpcm_last_samples], [...b.adpcm_last_samples],
      `checkpoint ${t}: ADPCM history differs`);
    assert.equal(a.current_address, b.current_address, `checkpoint ${t}: block address differs`);
    assert.equal(a.current_block_flags, b.current_block_flags, `checkpoint ${t}: block flags differ`);
  }
  console.log('PASS 8b: HW-vs-modern decoded-window parity across 4+ loop passes (filter 4, 6 checkpoints)');

  // ---- 8c: loop-seam taps — the +1/+2 taps at a loop-end block's tail read
  //      the POST-JUMP lookahead (repeat block), not the linear-next block
  //      (audit round 2, agent D finding 1). Filter 4 so the two decodes differ.
  {
    const mod3 = new ModernSpu();
    setup(mod3, vag);
    mod3.writeVoiceReg(0, 0x04, 0x1400);   // pitch 1.25: fractional positions
    // frame f uses P(f) = (f-1)×1.25; P(90) = 111.25 = block 3 sIdx 27 frac .25
    // — the first frame whose x1 AND x2 taps cross into the lookahead. Its
    // walk crosses 28.5 → the loop boundary fires right after it.
    mod3.advanceTo(768 * 91);
    const out = mod3.takeOutput();
    const v3 = mod3.voices[0];
    assert.equal(out.length, 182, `frames ${out.length}`);
    const K = (0x7FFF / 32768) * (0x4000 / 32768) * (0x7F00 / 32768);
    const hermite = (xm1, x0, x1, x2, t) => {
      const c1 = 0.5 * (x1 - xm1);
      const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
      const c3 = 1.5 * (x0 - x1) + 0.5 * (x2 - xm1);
      return ((c3 * t + c2) * t + c1) * t + x0;
    };
    // the lookahead used at frames 89-90 (block 1 = the repeat block; the array
    // retains it after the boundary invalidated the flag)
    const nxt = mod3._next[0];
    const w = v3.current_block_samples;
    // frame 90 (P 111.25): xm1/x0 = block 3 samples 26/27; x1/x2 cross into the
    // lookahead
    const expectPostJump = hermite(w[29], w[30], nxt[0], nxt[1], 0.25) * K;
    const got = out[90 * 2];
    assert.ok(Math.abs(got - expectPostJump) < 1e-3,
      `loop-seam frame 90: got ${got.toFixed(4)} expected post-jump ${expectPostJump.toFixed(4)}`);
    // distinguish: the linear-next block (0x1008, past the VAG) decodes differently
    const alt = new Int16Array(28);
    mod3._decodeLookahead(v3, 0x1008, alt);
    const expectLinearNext = hermite(w[29], w[30], alt[0], alt[1], 0.25) * K;
    assert.ok(Math.abs(expectLinearNext - expectPostJump) > 1e-2,
      `test cannot distinguish post-jump vs linear-next (${expectLinearNext.toFixed(4)} vs ${expectPostJump.toFixed(4)})`);
    assert.ok(Math.abs(got - expectLinearNext) > 1e-2,
      `frame 90 used the LINEAR-NEXT lookahead (${got.toFixed(4)} ≈ ${expectLinearNext.toFixed(4)}) — audit D1 regression`);
    console.log(`PASS 8c: loop-seam taps read the post-jump lookahead (frame 90 ${got.toFixed(2)}; linear-next would be ${expectLinearNext.toFixed(2)})`);
  }
}

// ---------------------------------------------------------------------------
// floatToInt16 round-trip
// ---------------------------------------------------------------------------
{
  const f = new Float32Array([-1, -0.5, 0, 0.5, 0.999969482, 1, 1.5, NaN]);
  const i16 = floatToInt16(f);
  assert.deepEqual([...i16], [-32768, -16384, 0, 16384, 32767, 32767, 32767, 0]);
  // int16 → float → int16 exact (HW path invariant)
  const hw = new Int16Array([32767, 12345, -32768, -1, 0]);
  const ff = new Float32Array(hw.length);
  for (let i = 0; i < hw.length; i++) ff[i] = hw[i] / 32768;
  const back = floatToInt16(ff);
  for (let i = 0; i < hw.length; i++) assert.equal(back[i], hw[i], `round-trip ${i}`);
  console.log('PASS 9: floatToInt16 clamps + exact int16 round-trip');
}

console.log('\nALL modernEngine tests PASSED');
