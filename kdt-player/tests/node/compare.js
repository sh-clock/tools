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

  // Golden must cover the full JS render — a zero-length or truncated golden
  // would otherwise compare nothing and silently PASS (audit agent D finding 2).
  if (golden.length === 0)
    return { ok: false, reason: 'golden is empty (0 samples)' };
  if (golden.length < out.length)
    return { ok: false, reason: `golden truncated (${golden.length} < ${out.length} samples)` };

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
