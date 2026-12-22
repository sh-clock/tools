// compare.js — Node test: run the JS HwEngine on KDT+VAB pairs and compare the
// output sample-for-sample against the C reference harness goldens
// (ref/golden/*.wav — produced by compiling the ACTUAL decomp libsd C code).
// Usage: node tests/node/compare.js <kdt> <vab> <golden.wav> <seconds>
//        node tests/node/compare.js --all  (runs the standard golden set)

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HwEngine } from '../../js/core/engine.js';
import { detectSongSet, LayerConfig } from '../../js/core/layers.js';
import { renderFullTrack, renderAmbient } from '../../js/core/fulltrack.js';
import { lookupAmbient } from '../../js/core/ambient.js';

function readWav(path) {
  const d = readFileSync(path);
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  // find data chunk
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

function compare(kdtPath, vabPath, goldenPath, seconds) {
  const kdt = new Uint8Array(readFileSync(kdtPath));
  const vab = new Uint8Array(readFileSync(vabPath));
  const golden = readWav(goldenPath);

  const eng = new HwEngine();
  // Game layer model: same auto-detection as the C harness (KDT base name ->
  // channel-set row; all layers enabled, steady state).
  eng.layerConfig = new LayerConfig(detectSongSet(kdtPath), 0x7F, false);
  eng.load(kdt, vab);
  eng.play();
  const out = eng.renderSeconds(seconds);

  // Golden must match the FULL JS render — zero-length, truncated OR LONGER
  // goldens fail: a longer golden used to pass as a prefix compare (agent C
  // finding C1: the loop-on goldens were 170.06/60.10 s vs the JS 170.05/60.05
  // s renders and passed silently)
  if (golden.length === 0)
    return { ok: false, reason: 'golden is empty (0 samples)' };
  if (golden.length !== out.length)
    return { ok: false, reason: `length mismatch (golden ${golden.length} != js ${out.length} samples; ${(golden.length / 88200).toFixed(3)}s vs ${(out.length / 88200).toFixed(3)}s)` };

  const n = out.length;
  let firstDiff = -1, diffCount = 0, maxDelta = 0;
  for (let i = 0; i < n; i++) {
    if (out[i] !== golden[i]) {
      if (firstDiff < 0) firstDiff = i;
      diffCount++;
      const dd = Math.abs(out[i] - golden[i]);
      if (dd > maxDelta) maxDelta = dd;
    }
  }
  return {
    ok: firstDiff < 0,
    jsLen: out.length, goldenLen: golden.length,
    firstDiff, diffCount, maxDelta,
    jsSample: firstDiff >= 0 ? [out[firstDiff], out[firstDiff + 1]] : null,
    goldSample: firstDiff >= 0 ? [golden[firstDiff], golden[firstDiff + 1]] : null,
  };
}

async function compareRendered(rendered, goldenPath, label) {
  const golden = readWav(goldenPath);
  // rendered.pcm is Float32 ±1; convert to Int16 with the shared rounding
  const out = new Int16Array(rendered.pcm.length);
  for (let i = 0; i < rendered.pcm.length; i++) {
    let x = rendered.pcm[i];
    if (Number.isNaN(x)) x = 0;
    if (x < -1) x = -1; else if (x > 0.999969482) x = 0.999969482;
    out[i] = Math.round(x * 32768);
  }
  if (golden.length === 0) return { ok: false, reason: 'golden is empty', label };
  if (golden.length !== out.length) return { ok: false, reason: `length mismatch (golden ${golden.length} != js ${out.length} samples; ${(golden.length / 88200).toFixed(3)}s vs ${(out.length / 88200).toFixed(3)}s)`, label };
  let firstDiff = -1, diffCount = 0, maxDelta = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== golden[i]) {
      if (firstDiff < 0) firstDiff = i;
      diffCount++;
      const dd = Math.abs(out[i] - golden[i]);
      if (dd > maxDelta) maxDelta = dd;
    }
  }
  return {
    ok: firstDiff < 0, label,
    jsLen: out.length, goldenLen: golden.length,
    firstDiff, diffCount, maxDelta,
  };
}

if (process.argv[2] === '--extra') {
  // session-7 goldens: full finite renders, loop-on streams, ambient bank
  const SND = process.env.KDT_SND_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '../../../../PoC/input/SND');
  const GOLD = process.env.KDT_GOLD_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '../harness/golden');
  const UP = process.env.KDT_UPLOAD_DIR || '/home/z/my-project/upload';
  // C14 guard: the ambient jobs must derive the reverb depth from the REAL
  // table the browser uses — a table regression (wrong task row / depth) must
  // fail HERE, loudly, not silently render at the right depth by coincidence.
  const mapDepth = (lookupAmbient('MAP302.VAB') || {}).depth;
  if (mapDepth !== 60) throw new Error(`lookupAmbient('MAP302.VAB').depth must be 60 (got ${mapDepth}) — AMBIENT_FILES table regression vs sd_dat.c g_Sd_ReverbDepths`);
  const jobs = [
    {
      label: 'B2_full (finite loop-off)',
      run: () => renderFullTrack({
        kdt: new Uint8Array(readFileSync(`${SND}/B2.KDT`)), vab: new Uint8Array(readFileSync(`${SND}/B2.VAB`)),
        layerConfig: new LayerConfig(3, 0x7F, false), mode: 'hw', loop: false,
      }),
      golden: `${GOLD}/B2_full.wav`,
    },
    {
      label: 'C_full (finite loop-off)',
      run: () => renderFullTrack({
        kdt: new Uint8Array(readFileSync(`${SND}/C.KDT`)), vab: new Uint8Array(readFileSync(`${SND}/C.VAB`)),
        layerConfig: new LayerConfig(4, 0x7F, false), mode: 'hw', loop: false,
      }),
      golden: `${GOLD}/C_full.wav`,
    },
    {
      label: 'T_full (finite loop-off)',
      run: () => renderFullTrack({
        kdt: new Uint8Array(readFileSync(`${SND}/T.KDT`)), vab: new Uint8Array(readFileSync(`${SND}/T.VAB`)),
        layerConfig: new LayerConfig(29, 0x7F, false), mode: 'hw', loop: false,
      }),
      golden: `${GOLD}/T_full.wav`,
    },
    {
      label: 'B2_full_authored (finite, raw authored volumes)',
      run: () => renderFullTrack({
        kdt: new Uint8Array(readFileSync(`${SND}/B2.KDT`)), vab: new Uint8Array(readFileSync(`${SND}/B2.VAB`)),
        layerConfig: new LayerConfig(3, 0x7F, true), mode: 'hw', loop: false,
      }),
      golden: `${GOLD}/B2_full_authored.wav`,
    },
    {
      label: 'B2_loopon (stream 170.05s)',
      run: () => renderFullTrack({
        kdt: new Uint8Array(readFileSync(`${SND}/B2.KDT`)), vab: new Uint8Array(readFileSync(`${SND}/B2.VAB`)),
        layerConfig: new LayerConfig(3, 0x7F, false), mode: 'hw', loop: true, maxSeconds: 170.05,
      }),
      golden: `${GOLD}/B2_loopon.wav`,
    },
    {
      label: 'MAP302_amb (ambient finite)',
      run: () => renderAmbient({ vab: new Uint8Array(readFileSync(`${UP}/MAP302.VAB`)), depth: (lookupAmbient('MAP302.VAB') || {}).depth ?? null, mode: 'hw', loop: false }),
      golden: `${GOLD}/MAP302_amb.wav`,
    },
    {
      label: 'MAP302_loopon (ambient stream 60.05s)',
      run: () => renderAmbient({ vab: new Uint8Array(readFileSync(`${UP}/MAP302.VAB`)), depth: mapDepth, mode: 'hw', loop: true, maxSeconds: 60.05 }),
      golden: `${GOLD}/MAP302_loopon.wav`,
    },
    {
      label: 'B2_capoff (loop-on cap 20s + key-off tail)',
      run: () => renderFullTrack({
        kdt: new Uint8Array(readFileSync(`${SND}/B2.KDT`)), vab: new Uint8Array(readFileSync(`${SND}/B2.VAB`)),
        layerConfig: new LayerConfig(3, 0x7F, false), mode: 'hw', loop: true, maxSeconds: 20, capKeyOff: true,
      }),
      golden: `${GOLD}/B2_capoff.wav`,
      expect: { beyondCapNonSilent: 20 },
    },
    {
      label: 'MAP302_capoff (ambient cap 15s + key-off tail)',
      run: () => renderAmbient({ vab: new Uint8Array(readFileSync(`${UP}/MAP302.VAB`)), depth: mapDepth, mode: 'hw', loop: true, maxSeconds: 15, capKeyOff: true }),
      golden: `${GOLD}/MAP302_capoff.wav`,
      expect: { beyondCapNonSilent: 15 },
    },
  ];
  let pass = 0;
  for (const job of jobs) {
    try {
      const rendered = await job.run();
      const r = await compareRendered(rendered, job.golden, job.label);
      // capoff jobs: the release tail must EXIST beyond the cap and be audible
      // somewhere (agent C7/C13: a decaying non-silent tail after the cap)
      if (r.ok && job.expect && job.expect.beyondCapNonSilent) {
        const cap = job.expect.beyondCapNonSilent * 44100 * 2; // samples (interleaved)
        if (rendered.pcm.length <= cap + 4410)
          r.ok = false, r.reason = `no release tail (length ${(rendered.pcm.length / 2 / 44100).toFixed(3)}s <= cap+0.05s)`;
        else {
          let maxTail = 0;
          for (let i = cap; i < rendered.pcm.length; i++) {
            const a = Math.abs(rendered.pcm[i]);
            if (a > maxTail) maxTail = a;
          }
          if (maxTail <= 1e-4) r.ok = false, r.reason = 'tail beyond the cap is entirely silent (key-off lost?)';
        }
      }
      if (r.ok) { console.log(`PASS ${job.label}: ${r.jsLen} samples identical (${(r.jsLen / 2 / 44100).toFixed(1)}s)`); pass++; }
      else {
        console.log(`FAIL ${job.label}: ${r.reason || `first diff @${r.firstDiff} (frame ${(r.firstDiff / 2 / 44100).toFixed(4)}s) diffs=${r.diffCount} maxDelta=${r.maxDelta}`}`);
      }
    } catch (e) {
      console.log(`FAIL ${job.label}: threw ${e && e.message}`);
    }
  }
  console.log(`${pass}/${jobs.length} passed`);
  process.exit(pass === jobs.length ? 0 : 1);
}

if (process.argv[2] === '--all') {
  const SND = process.env.KDT_SND_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '../../../../PoC/input/SND');
  const GOLD = process.env.KDT_GOLD_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '../harness/golden');
  const set = process.argv[3] === '--quick'
    ? ['UFO', 'D2', 'C', 'E2', 'T', 'Z4', 'H2']
    : ['A2','B','B2','C','C2','D','D2','E','E2','F','F2','G','G2','H','H2','I','J','J2','K','K2','L','M','N','O','P','Q','R','S','T','T2','U','UFO','V','W2','X','Y','Z','Z2','Z3','Z4'];
  let pass = 0;
  for (const name of set) {
    const r = compare(`${SND}/${name}.KDT`, `${SND}/${name}.VAB`, `${GOLD}/${name}.wav`, 6);
    if (r.ok) { console.log(`PASS ${name}: ${r.jsLen} samples identical`); pass++; }
    else {
      console.log(`FAIL ${name}: ${r.reason || `first diff @${r.firstDiff} (frame ${Math.floor(r.firstDiff / 2)} = ${(r.firstDiff / 2 / 44100).toFixed(3)}s) diffs=${r.diffCount} maxDelta=${r.maxDelta} js=${r.jsSample} gold=${r.goldSample}`}`);
    }
  }
  console.log(`${pass}/${set.length} passed`);
  process.exit(pass === set.length ? 0 : 1);
} else {
  const [kdt, vab, gold, secs] = process.argv.slice(2);
  const r = compare(kdt, vab, gold, parseFloat(secs || '10'));
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
