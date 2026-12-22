// stress_corpus.test.mjs — full-corpus stress: every game KDT+VAB pair through
// renderFullTrack in BOTH modes. Per song:
//   - finite, NaN-free, non-silent output in both modes
//   - duration sane (5..480) and NOT the 480 s pathological cap (loop-back
//     detection must fire for every game song)
//   - event-stream parity HW vs modern (exact)
//   - durations agree within 12 s (release/reverb tails differ by design)
// Exit code 0 = all pass; prints one line per song.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { renderFullTrack } from '../../js/core/fulltrack.js';
import { LayerConfig, detectSongSet } from '../../js/core/layers.js';

// Corpus location: env override, else the first existing candidate.
// (tests/node → ^4 = /home/z/my-project, ^5 = /home/z)
import { existsSync } from 'node:fs';
const CANDIDATES = [
  process.env.KDT_CORPUS_DIR,
  resolve(import.meta.dirname, '../../../../PoC/input/SND'),               // my-project/PoC
  resolve(import.meta.dirname, '../../../../../work/ref/PoC/input/SND')    // /home/z/work/ref/PoC
].filter(Boolean);
const SND = CANDIDATES.find(existsSync);
if (!SND) { console.error('no corpus found; tried: ' + CANDIDATES.join(' , ')); process.exit(1); }
const files = readdirSync(SND);
const kdts = files.filter(f => f.toUpperCase().endsWith('.KDT')).sort();
const from = (process.env.KDT_CORPUS_FROM || '').toUpperCase();
const vabs = new Set(files.filter(f => f.toUpperCase().endsWith('.VAB')).map(f => f.replace(/\.[^.]+$/, '').toUpperCase()));
if (from) {
  // chunked execution (sandbox tool calls cap at 10 min): skip songs before `from`
  while (kdts.length && kdts[0].replace(/\.[^.]+$/, '').toUpperCase() <= from) kdts.shift();
}

let pass = 0, fail = 0;
const failures = [];
for (const kdtName of kdts) {
  const stem = kdtName.replace(/\.[^.]+$/, '');
  const vabName = vabs.has(stem.toUpperCase()) ? stem.toUpperCase() + '.VAB' : null;
  if (!vabName) { console.log(`SKIP ${stem}: no same-stem VAB`); continue; }
  const kdt = new Uint8Array(readFileSync(resolve(SND, kdtName)));
  const vab = new Uint8Array(readFileSync(resolve(SND, vabName)));
  const lc = new LayerConfig(detectSongSet(stem), 0x7F, false);
  try {
    const hw = await renderFullTrack({ kdt, vab, layerConfig: lc, mode: 'hw' });
    const mod = await renderFullTrack({ kdt, vab, layerConfig: lc, mode: 'modern' });
    assert.ok(hw.duration > 5 && hw.duration < 480, `hw duration ${hw.duration}`);
    assert.ok(mod.duration > 5 && mod.duration < 480, `mod duration ${mod.duration}`);
    assert.ok(hw.duration < 479.5, `hw hit the 480 cap (loop-back missed)`);
    assert.ok(mod.duration < 479.5, `modern hit the 480 cap (loop-back missed)`);
    assert.ok(Math.abs(hw.duration - mod.duration) <= 12, `durations differ ${hw.duration} vs ${mod.duration}`);
    for (const r of [hw, mod]) {
      for (let i = 0; i < r.pcm.length; i += 97) {   // sparse NaN sweep (prime stride)
        assert.ok(Number.isFinite(r.pcm[i]), `NaN at ${i}`);
      }
      // C11: NON-SILENT — the render must actually contain audio (an
      // all-zeros PCM passed every previous check)
      let peak = 0;
      for (let i = 0; i < r.pcm.length; i += 97) {
        const a = Math.abs(r.pcm[i]);
        if (a > peak) peak = a;
      }
      assert.ok(peak > 0.01, `output is silent (peak ${peak})`);
    }
    const strip = (evs) => evs.filter(e => e.t === 'on' || e.t === 'off')
      .map(e => e.t === 'on' ? `on ${e.vo} ${e.chan} ${e.note} ${e.volL},${e.volR} ${e.time.toFixed(6)}` : `off ${e.chan} ${e.note} ${e.time.toFixed(6)}`)
      .join(';');
    assert.equal(strip(hw.events), strip(mod.events), 'event streams differ');
    assert.ok(hw.events.length > 0, 'no events');
    console.log(`PASS ${stem}: hw ${hw.duration.toFixed(1)}s modern ${mod.duration.toFixed(1)}s events ${hw.events.length}`);
    pass++;
  } catch (e) {
    console.log(`FAIL ${stem}: ${e.message}`);
    failures.push(`${stem}: ${e.message}`);
    fail++;
  }
}
console.log(`\ncorpus: ${pass} pass, ${fail} fail (of ${kdts.length} KDTs)`);
if (fail) {
  console.log(failures.join('\n'));
  process.exit(1);
}
