// vabEngine.test.mjs — the app's standalone-VAB path (vabplay.js plan +
// engine.loadVab + timeline) must match the C harness goldens (vab_main.c)
// SAMPLE-FOR-SAMPLE for both room and bank modes.
import { readFileSync } from 'node:fs';
import { HwEngine, ModernEngine } from '../../js/core/engine.js';
import { vabKeyOnPlan } from '../../js/core/vabplay.js';

const SAMPLE_RATE = 44100;
const SYSCLK_PER_SAMPLE = 768;
const STEP_FRAMES = Math.round(SAMPLE_RATE / 30);

function readWav(path) {
  const d = readFileSync(path);
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let off = 12;
  while (off < d.length) {
    const tag = String.fromCharCode(d[off], d[off+1], d[off+2], d[off+3]);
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

/** Drive a VAB engine for `seconds` in 1/30 s steps (fulltrack.js stepping). */
function renderVab(vabBytes, name, mode, seconds, engine) {
  const plan = vabKeyOnPlan(vabBytes, name, mode);
  engine.loadVab(vabBytes, plan);
  const chunks = [];
  let frames = 0;
  const endFrames = Math.round(seconds * SAMPLE_RATE);
  while (frames < endFrames) {
    frames += STEP_FRAMES;
    engine.advanceTo(Math.floor(frames * SYSCLK_PER_SAMPLE));
    const raw = engine.takeOutput();
    if (raw.length) chunks.push(raw);
  }
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Int16Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return { out, plan };
}

const GOLDEN = (n) => `/home/z/my-project/tools-repo/kdt-player/tests/harness/golden/${n}.wav`;
const SRC = {
  MAP302: '/home/z/my-project/upload/MAP302.VAB',
  MAP001: '/home/z/my-project/PoC/input/SND/MAP001.VAB',
  MAP501: '/home/z/my-project/PoC/input/SND/MAP501.VAB',
  FIRST: '/home/z/my-project/PoC/input/SND/FIRST.VAB',
  PISTOL: '/home/z/my-project/PoC/input/SND/PISTOL.VAB',
};

const cases = [
  // [goldenName, vabKey, mode, seconds]
  ['MAP302_room', 'MAP302', 'room', 12],
  ['MAP302_bank', 'MAP302', 'bank', 12],
  ['MAP001_room', 'MAP001', 'room', 8],
  ['MAP501_room', 'MAP501', 'room', 8],
  ['FIRST_room', 'FIRST', 'room', 8],
  ['PISTOL_bank', 'PISTOL', 'bank', 8],
];

let failures = 0, passes = 0;
for (const [gname, vkey, mode, seconds] of cases) {
  const vab = new Uint8Array(readFileSync(SRC[vkey]));
  const golden = readWav(GOLDEN(gname));

  const eng = new HwEngine();
  const { out, plan } = renderVab(vab, vkey + '.VAB', mode, seconds, eng);
  const name = `${gname} (keyed=${plan.keyOns.length},rev=${plan.reverbDepth})`;

  if (out.length !== golden.length) {
    console.log(`FAIL ${name}: length ${out.length} != ${golden.length}`); failures++;
    continue;
  }
  let first = -1, count = 0, maxd = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== golden[i]) {
      if (first < 0) first = i;
      count++;
      const d = Math.abs(out[i] - golden[i]);
      if (d > maxd) maxd = d;
    }
  }
  if (count === 0) { console.log(`PASS ${name}: ${out.length} samples identical`); passes++; }
  else {
    console.log(`FAIL ${name}: ${count} diffs, first@${first} (${(first/2/44100).toFixed(3)}s), maxΔ${maxd}`);
    failures++;
  }
}

// Modern engine: no golden (different synthesis) — smoke test that it runs and
// produces non-silent audio for MAP302 room.
{
  const vab = new Uint8Array(readFileSync(SRC.MAP302));
  const eng = new ModernEngine();
  const { out, plan } = renderVab(vab, 'MAP302.VAB', 'room', 4, eng);
  let peak = 0;
  for (let i = 0; i < out.length; i++) { const a = Math.abs(out[i]); if (a > peak) peak = a; }
  if (plan.keyOns.length === 2 && peak > 1000 && out.length === 4 * 44100 * 2) {
    console.log(`PASS MAP302 modern-room smoke (keyed=${plan.keyOns.length}, peak=${peak})`);
    passes++;
  } else {
    console.log(`FAIL MAP302 modern-room smoke (keyed=${plan.keyOns.length}, peak=${peak}, n=${out.length})`);
    failures++;
  }
}

console.log(`\n${failures === 0 ? 'ALL' : 'FAILURES:'} ${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
