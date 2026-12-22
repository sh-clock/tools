// bench_render.mjs — measure realtime factor of the offline render (both engines).
// Usage: node --experimental-vm-modules bench_render.mjs 2>/dev/null
// Run from tests/node; imports the real engine stack.
import { HwEngine, ModernEngine } from '../../js/core/engine.js';
import { LayerConfig } from '../../js/core/layers.js';
import { MASTER_CLOCK } from '../../js/core/constants.js';
import { readFileSync } from 'node:fs';

const SR = 44100;
function bench(kdtPath, vabPath, mode, seconds) {
  const kdt = new Uint8Array(readFileSync(kdtPath));
  const vab = new Uint8Array(readFileSync(vabPath));
  const engine = mode === 'modern' ? new ModernEngine() : new HwEngine();
  engine.layerConfig = new LayerConfig(0, 0x7F, false);
  engine.load(kdt, vab);
  engine.play();
  const t0 = performance.now();
  let rendered = 0; // frames
  const CHUNK = Math.floor(SR * 0.25); // 250ms of frames per advanceTo
  while (rendered < seconds * SR && engine.playing) {
    engine.advanceTo(((rendered + CHUNK) * 768) | 0);
    const out = engine.takeOutput();
    if (out.length) rendered += out.length >> 1;
  }
  const dt = (performance.now() - t0) / 1000;
  const audio = rendered / SR;
  return { mode, audioSec: +audio.toFixed(2), wallSec: +dt.toFixed(2), xRealtime: +(audio / dt).toFixed(2) };
}

const up = '/home/z/my-project/upload';
const snd = '/home/z/my-project/PoC/input/SND';
const cases = [
  ['B2', `${up}/B2.KDT`, `${up}/B2.VAB`, 20],
  ['C', `${up}/C.KDT`, `${up}/C.VAB`, 20],
  ['T', `${up}/T.KDT`, `${up}/T.VAB`, 30],
  ['Z4', `${snd}/Z4.KDT`, `${snd}/Z4.VAB`, 30],
  ['B', `${snd}/B.KDT`, `${snd}/B.VAB`, 30],
];
for (const [name, k, v, secs] of cases) {
  for (const mode of ['hw', 'modern']) {
    const r = bench(k, v, mode, secs);
    console.log(`${name.padEnd(3)} ${r.mode.padEnd(6)} audio=${String(r.audioSec).padStart(6)}s wall=${String(r.wallSec).padStart(6)}s  x${r.xRealtime} realtime`);
  }
}
