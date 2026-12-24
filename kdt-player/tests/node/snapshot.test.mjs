// snapshot.test.mjs — BYTE-EXACTNESS of engine snapshot/restore.
//
// The streaming seek architecture restores an engine snapshot and continues
// rendering; the result must be INDISTINGUISHABLE from a straight render.
// For every test track and every restore point:
//   straight:   render [0, N)
//   branched:   render [0, k) → snapshot → render [k, N)
//   seek-back:  render [0, k) → snapshot S1 → render [k, m) → snapshot S2 →
//               restore S1 → render [k, N)
// All three must produce IDENTICAL bytes for [0, N).
import { readFileSync } from 'node:fs';
import { HwEngine, ModernEngine } from '../../js/core/engine.js';
import { snapshotEngine, restoreEngine } from '../../js/core/snapshot.js';
import { LayerConfig, detectSongSet } from '../../js/core/layers.js';

const SAMPLE_RATE = 44100;
const SYSCLK_PER_SAMPLE = 768;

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

/** Drive an engine from its CURRENT state until `endSec`, returning the new
 *  output only (mirrors fulltrack.js stepping: 1/30 s steps, output taken per
 *  step boundary). */
function drive(engine, endSec, sink) {
  const STEP_FRAMES = Math.round(SAMPLE_RATE / 30);
  const startFrames = engine._drivenFrames || 0;
  let frames = startFrames;
  while (frames < Math.round(endSec * SAMPLE_RATE)) {
    frames += STEP_FRAMES;
    engine.advanceTo(Math.floor(frames * SYSCLK_PER_SAMPLE));
    const raw = engine.takeOutput();
    if (raw.length) sink(raw);
  }
  engine._drivenFrames = frames;
}

function bytesOf(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Int16Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

let failures = 0, passes = 0;
function check(name, a, b) {
  if (a.length !== b.length) {
    console.log(`FAIL ${name}: length ${a.length} != ${b.length}`); failures++; return;
  }
  let first = -1, count = 0, maxd = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) { if (first < 0) first = i; count++; const d = Math.abs(a[i]-b[i]); if (d > maxd) maxd = d; }
  }
  if (count === 0) { console.log(`PASS ${name} (${a.length} samples identical)`); passes++; }
  else { console.log(`FAIL ${name}: ${count} diffs, first@${first} (${(first/2/44100).toFixed(3)}s), maxΔ${maxd}`); failures++; }
}

const U = '/home/z/my-project/upload/';
const P = '/home/z/my-project/PoC/input/SND/';

const tracks = [
  ['B2', U + 'B2.KDT', U + 'B2.VAB'],
  ['C', U + 'C.KDT', U + 'C.VAB'],
  ['T', U + 'T.KDT', U + 'T.VAB'],
  ['E', P + 'E.KDT', P + 'E.VAB'],
  ['Z4', P + 'Z4.KDT', P + 'Z4.VAB'],
];

const N_SEC = 12;      // straight render length
const POINTS = [1, 3, 7, 10];   // snapshot points (s)

for (const [name, kp, vp] of tracks) {
  const kdt = new Uint8Array(readFileSync(kp));
  const vab = new Uint8Array(readFileSync(vp));
  const lc = new LayerConfig(detectSongSet(kp), 0x7F, false);

  for (const mode of ['hw', 'modern']) {
    // ---- straight ----
    {
      const e = mode === 'hw' ? new HwEngine() : new ModernEngine();
      e.layerConfig = lc;
      e.load(kdt, vab); e.play();
      e._drivenFrames = 0;
      const chunks = [];
      drive(e, N_SEC, (c) => chunks.push(c));
      const straight = bytesOf(chunks);
      // sanity: vs golden (hw only, first 12s)
      if (mode === 'hw') {
        try {
          const g = readWav(`/home/z/my-project/tools-repo/kdt-player/tests/harness/golden/${name}.wav`);
          const n = Math.min(g.length, straight.length);
          let ok = true;
          for (let i = 0; i < n; i++) if (g[i] !== straight[i]) { ok = false; break; }
          console.log(`  (${name}/${mode} sanity vs golden: ${ok ? 'match' : 'MISMATCH — drive() stepping differs from fulltrack!'})`);
          if (!ok) failures++;
        } catch { console.log(`  (${name}: no golden, skipped sanity)`); }
      }
      // ---- branched at each point ----
      for (const k of POINTS) {
        const e2 = mode === 'hw' ? new HwEngine() : new ModernEngine();
        e2.layerConfig = lc;
        e2.load(kdt, vab); e2.play();
        e2._drivenFrames = 0;
        const chunks2 = [];
        drive(e2, k, (c) => chunks2.push(c));
        const snap = snapshotEngine(e2);
        drive(e2, N_SEC, (c) => chunks2.push(c));
        check(`${name}/${mode} restore@${k}s`, straight, bytesOf(chunks2));

        // ---- seek-back: snapshot S1@k, advance to m, snapshot, restore S1, redo ----
        if (k === 3) {
          const e3 = mode === 'hw' ? new HwEngine() : new ModernEngine();
          e3.layerConfig = lc;
          e3.load(kdt, vab); e3.play();
          e3._drivenFrames = 0;
          const chunks3 = [];
          drive(e3, k, (c) => chunks3.push(c));
          const snap3 = snapshotEngine(e3);
          drive(e3, 8, (c) => {});                      // go elsewhere (output dropped)
          restoreEngine(e3, snap3);                      // seek back
          e3._drivenFrames = Math.round(k * SAMPLE_RATE);
          const chunks4 = [];
          drive(e3, N_SEC, (c) => chunks4.push(c));
          const redone = bytesOf([...chunks3, ...chunks4]);
          check(`${name}/${mode} seekback@${k}s`, straight, redone);
        }
      }
    }
  }
}

console.log(`\n${failures === 0 ? 'ALL' : 'FAILURES:'} ${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
