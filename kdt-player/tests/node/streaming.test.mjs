// streaming.test.mjs — StreamingRenderer correctness:
//  1. straight run == renderFullTrack BIT-EXACT (kdt, both modes)
//  2. seek-ahead + hole backfill == straight run BIT-EXACT
//  3. kdt loop:true renders PAST the loop-back (seamless game loop)
//  4. vab room loop:true streams indefinitely; loop:false ends
import { readFileSync } from 'node:fs';
import { renderFullTrack } from '../../js/core/fulltrack.js';
import { StreamingRenderer, CHUNK_SECONDS } from '../../js/core/streaming.js';
import { LayerConfig, detectSongSet } from '../../js/core/layers.js';

const U = '/home/z/my-project/upload/';
const P = '/home/z/my-project/PoC/input/SND/';

let failures = 0, passes = 0;
function check(name, ok, detail = '') {
  if (ok) { console.log(`PASS ${name}${detail ? ' ' + detail : ''}`); passes++; }
  else { console.log(`FAIL ${name}${detail ? ' ' + detail : ''}`); failures++; }
}

function cmp(a, b) {
  if (a.length !== b.length) return { eq: false, why: `len ${a.length}!=${b.length}` };
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return { eq: false, why: `first diff @${i} (${(i/2/44100).toFixed(3)}s): ${a[i]} vs ${b[i]}` };
  return { eq: true };
}

// ---- 1. straight streaming == fulltrack (hw + modern) ----
for (const [name, kp, vp] of [['B2', U+'B2.KDT', U+'B2.VAB'], ['C', U+'C.KDT', U+'C.VAB'], ['E', P+'E.KDT', P+'E.VAB']]) {
  const kdt = new Uint8Array(readFileSync(kp));
  const vab = new Uint8Array(readFileSync(vp));
  const lc = new LayerConfig(detectSongSet(kp), 0x7F, false);
  for (const mode of ['hw', 'modern']) {
    const full = await renderFullTrack({ kdt, vab, layerConfig: lc, mode });
    const sr = new StreamingRenderer({ kdt, vab, layerConfig: lc, mode, kind: 'kdt', loop: false });
    sr.begin();
    while (!sr.ended) sr.renderToChunk(sr._at + 3);
    const fullPcm = full.pcm;
    const streamPcm = sr.fullPcm();
    const r = cmp(fullPcm, streamPcm);
    check(`${name}/${mode} straight == fulltrack`, r.eq, r.eq ? `(${(streamPcm.length/2/44100).toFixed(1)}s)` : r.why);
    check(`${name}/${mode} endSeconds match`, Math.abs(full.duration - sr.endSeconds) < 1e-6,
      `(full=${full.duration.toFixed(3)} stream=${sr.endSeconds === null ? 'null' : sr.endSeconds.toFixed(3)})`);
    // duration metadata
    sr.destroy();
  }
}

// ---- 2. seek-ahead + backfill == straight ----
{
  const kdt = new Uint8Array(readFileSync(U+'B2.KDT'));
  const vab = new Uint8Array(readFileSync(U+'B2.VAB'));
  const lc = new LayerConfig(detectSongSet(U+'B2.KDT'), 0x7F, false);
  const straight = new StreamingRenderer({ kdt, vab, layerConfig: lc, mode: 'hw', kind: 'kdt', loop: false });
  straight.begin();
  while (!straight.ended) straight.renderToChunk(straight._at + 3);
  const want = straight.fullPcm();
  straight.destroy();

  const sr = new StreamingRenderer({ kdt, vab, layerConfig: lc, mode: 'hw', kind: 'kdt', loop: false });
  sr.begin();
  sr.renderToChunk(2);                    // 0..6 s
  const jumped = sr.ensureChunk(20);      // jump to 40 s (restore + simulate through)
  check('seek-ahead produced chunk 20', !!jumped && jumped.length > 0);
  check('simulate-through kept region contiguous', sr.isContiguous());
  while (!sr.ended) sr.renderToChunk(sr._at + 3);   // finish the track from the jump point
  const got = sr.fullPcm();
  const r = cmp(want, got);
  check('seek-ahead == straight (bit-exact)', r.eq, r.eq ? `(${(got.length/2/44100).toFixed(1)}s)` : r.why);
  sr.destroy();
}

// ---- 3. kdt loop:true renders past the loop-back ----
{
  const kdt = new Uint8Array(readFileSync(U+'B2.KDT'));
  const vab = new Uint8Array(readFileSync(U+'B2.VAB'));
  const lc = new LayerConfig(detectSongSet(U+'B2.KDT'), 0x7F, false);
  const sr = new StreamingRenderer({ kdt, vab, layerConfig: lc, mode: 'hw', kind: 'kdt', loop: true });
  sr.begin();
  sr.renderToChunk(50);                   // past the ~41 s loop-back
  check('loop:true not ended past loop-back', !sr.ended, `(loopSeconds=${sr.loopSeconds && sr.loopSeconds.toFixed(2)})`);
  const c41 = sr.chunks[41], c45 = sr.chunks[45];
  let peak41 = 0, peak45 = 0;
  for (let i = 0; i < c41.length; i++) { const a = Math.abs(c41[i]); if (a > peak41) peak41 = a; }
  for (let i = 0; i < c45.length; i++) { const a = Math.abs(c45[i]); if (a > peak45) peak45 = a; }
  check('loop:true audio continues (non-silent past loop)', peak41 > 0.001 && peak45 > 0.001, `(peaks ${peak41.toFixed(3)}/${peak45.toFixed(3)})`);
  // seam continuity: the loop-ON straight render must equal a CONTINUOUS render
  // (no seeks) — render fresh to 46 chunks and compare [40..46]
  const sr2 = new StreamingRenderer({ kdt, vab, layerConfig: lc, mode: 'hw', kind: 'kdt', loop: true });
  sr2.begin();
  sr2.renderToChunk(46);
  let same = c41.length === sr2.chunks[41].length;
  if (same) for (let i = 0; i < c41.length; i++) if (c41[i] !== sr2.chunks[41][i]) { same = false; break; }
  check('loop:true chunk 41 deterministic', same);
  sr.destroy(); sr2.destroy();
}

// ---- 4. vab room: loop policies ----
{
  const vab = new Uint8Array(readFileSync(U+'MAP302.VAB'));
  // loop:on — the game's single-key-on ADSR: the drones decay in ~1.2 s
  // (C-harness golden proven), so the stream ends too; only genuinely
  // sustaining tones (rain-type ADSRs) stream forever under loop:on.
  const sr = new StreamingRenderer({ vab, mode: 'hw', kind: 'vab', vabMode: 'room', loop: true, name: 'MAP302.VAB' });
  sr.begin();
  let g1 = 0;
  while (!sr.ended && g1++ < 400) sr.renderToChunk(sr._at + 3);
  check('vab room loop:on ends when ADSR decays', sr.ended && sr.endSeconds > 1.0 && sr.endSeconds < 30,
    `(end=${sr.endSeconds && sr.endSeconds.toFixed(2)}s, guard=${g1})`);
  check('vab room keyed 2 drones', sr.vabPlan.keyOns.length === 2, `(${sr.vabPlan.keyOns.map(k=>`p${k.prog}/t${k.tone}/v${k.vag}`).join(',')})`);
  sr.destroy();

  const sr2 = new StreamingRenderer({ vab, mode: 'hw', kind: 'vab', vabMode: 'room', loop: false, name: 'MAP302.VAB' });
  sr2.begin();
  let guard = 0;
  while (!sr2.ended && guard++ < 400) sr2.renderToChunk(sr2._at + 3);
  check('vab room loop:false ends', sr2.ended, `(end=${sr2.endSeconds && sr2.endSeconds.toFixed(2)}s, guard=${guard})`);
  // the drones loop ~0.6 s / ~1.7 s; end must be well past one pass + release
  check('vab loop:false end reasonable', sr2.endSeconds > 1 && sr2.endSeconds < 60, `(${sr2.endSeconds && sr2.endSeconds.toFixed(2)}s)`);
  sr2.destroy();
}

console.log(`\n${failures === 0 ? 'ALL' : 'FAILURES:'} ${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
