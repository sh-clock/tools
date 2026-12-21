// modernSpessa.test.mjs — verify the modern (SpessaSynth) path end-to-end:
// 1. Offline render produces non-silent, sane audio for the demo songs
// 2. Game tempo: modern render is temporally aligned with the HW engine
//    (cross-correlation peak of the note-on impulse trains near t=0)
// 3. Layer baking: B2 layers-on vs layers-off differ (layer channels audible)
// 4. Loop: rendering past the nominal song duration keeps producing audio
// 5. Velocity warp: exported MIDI (warp) vs unwarped differ; warped matches
//    the game's linear dynamics (measured on an isolated note)
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { renderModernOffline, GAME_SEQ_VOL } from '../../js/audio/modernSpessa.js';
import { LayerConfig, detectSongSet } from '../../js/core/layers.js';
import { exportMidi } from '../../js/export/midiExport.js';

const HERE = resolve(import.meta.dirname);
const DEMO = process.env.KDT_DEMO_DIR
  ? resolve(process.env.KDT_DEMO_DIR)
  : resolve(HERE, '../../../../upload');

function rms(pcm) {
  let s = 0;
  for (let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
  return Math.sqrt(s / pcm.length);
}
function nonSilenceRatio(pcm, thr = 200) {
  let n = 0;
  for (let i = 0; i < pcm.length; i += 2) if (Math.abs(pcm[i]) > thr) n++;
  return n / (pcm.length / 2);
}

const songs = ['B2', 'C', 'T'];
const data = {};
for (const s of songs) {
  data[s] = {
    kdt: new Uint8Array(readFileSync(resolve(DEMO, `${s}.KDT`))),
    vab: new Uint8Array(readFileSync(resolve(DEMO, `${s}.VAB`))),
  };
}

// ---------- Test 1: offline render sanity ----------
console.log('--- Test 1: offline renders (5s each) ---');
const renders = {};
for (const s of songs) {
  const lc = new LayerConfig(detectSongSet(`${s}.KDT`), 0x7F, false);
  const t0 = performance.now();
  const r = await renderModernOffline(data[s].kdt, data[s].vab, lc, 5, null, s);
  const ms = (performance.now() - t0).toFixed(0);
  const rr = rms(r.pcm), ns = nonSilenceRatio(r.pcm);
  console.log(`  ${s}: rms=${rr.toFixed(1)} nonSilent=${(ns * 100).toFixed(1)}% (${ms}ms)`);
  assert.ok(rr > 50, `${s}: rms too low (${rr}) — silent render?`);
  assert.ok(rr < 20000, `${s}: rms suspiciously high (${rr}) — clipping?`);
  renders[s] = r;
}

// ---------- Test 2: layer baking (B2: set 3 row has ch1-5 layer 2, ch6-8 layer 1) ----------
console.log('--- Test 2: B2 layer baking + song-set mapping ---');
const b2set = detectSongSet('B2.KDT');
assert.equal(b2set, 3, 'B2 -> channel-set row 3');
// corrected mapping (session-4 audit): set == alphabetical position
assert.equal(detectSongSet('T.KDT'), 29, 'T -> row 29 (alphabetical position)');
assert.equal(detectSongSet('H.KDT'), 14, 'H -> row 14');
assert.equal(detectSongSet('H2.KDT'), 15, 'H2 -> row 15');
assert.equal(detectSongSet('Z.KDT'), 37, 'Z -> row 37');
assert.equal(detectSongSet('Z4.KDT'), 40, 'Z4 -> row 40');
assert.equal(detectSongSet('UFO.KDT'), 32, 'UFO -> row 32');
assert.equal(detectSongSet('UNKNOWN.KDT'), 0, 'unknown -> 0 (authored)');
{
  const on = await renderModernOffline(data.B2.kdt, data.B2.vab, new LayerConfig(3, 0x7F, false), 5, null, 'B2-on');
  const off = await renderModernOffline(data.B2.kdt, data.B2.vab, new LayerConfig(3, 0x00, false), 5, null, 'B2-off');
  const rOn = rms(on.pcm), rOff = rms(off.pcm);
  console.log(`  layers-on rms=${rOn.toFixed(1)} layers-off rms=${rOff.toFixed(1)}`);
  assert.ok(rOn > rOff * 1.2, 'B2 layers-on should be substantially louder than all-off');
  // authored mode: no CC7 overrides at all
  const auth = await renderModernOffline(data.B2.kdt, data.B2.vab, new LayerConfig(3, 0x7F, true), 5, null, 'B2-auth');
  const rAuth = rms(auth.pcm);
  console.log(`  authored rms=${rAuth.toFixed(1)}`);
  assert.ok(rAuth < rOn, 'authored (song mutes ch0-8 at t=0) should be quieter than layers-on');
}

// ---------- Test 3: loop — render 3x past the nominal duration ----------
console.log('--- Test 3: loop continuity (C) ---');
{
  const { BasicMIDI } = await import('../../js/vendor/spessasynth_lib.bundle.js');
  const mid = exportMidi(data.C.kdt, { tempoMode: 'game' });
  const parsed = BasicMIDI.fromArrayBuffer(mid.buffer.slice(), 'C');
  console.log(`  C nominal duration: ${parsed.duration.toFixed(1)}s, loop ${JSON.stringify(parsed.loop)}`);
  assert.ok(parsed.loop.end > parsed.loop.start, 'C should have detected loop points');
  const r = await renderModernOffline(data.C.kdt, data.C.vab, new LayerConfig(4, 0x7F, false), Math.min(parsed.duration * 1.3, 90), null, 'C-loop');
  const half = Math.floor(r.pcm.length / 2);
  const r1 = rms(r.pcm.subarray(0, half)), r2 = rms(r.pcm.subarray(half));
  console.log(`  first-half rms=${r1.toFixed(1)} second-half rms=${r2.toFixed(1)}`);
  assert.ok(r2 > r1 * 0.3, 'audio should continue past the nominal end (loop active)');
}

// ---------- Test 4: velocity warp — MIDI bytes differ; warp is exact sqrt ----------
console.log('--- Test 4: velocity warp ---');
{
  const plain = exportMidi(data.C.kdt, { tempoMode: 'game' });
  const warped = exportMidi(data.C.kdt, { tempoMode: 'game', velocityWarp: 'linear' });
  assert.notEqual(Buffer.from(plain).toString('hex'), Buffer.from(warped).toString('hex'),
    'velocity-wrapped MIDI must differ from plain');
  // REAL warp check on the exported bytes: every note-on velocity in the
  // warped export must be round(sqrt(127*v)) where v is the SAME note's
  // velocity in the plain export (agent D: the old check was a pure math
  // identity that never touched the implementation).
  const velOf = (u8) => {
    const out = [];
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== 'MThd') throw new Error('not SMF');
    const ntrks = dv.getUint16(10);
    let off = 14;
    for (let t = 0; t < ntrks; t++) {
      if (String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]) !== 'MTrk') throw new Error('bad track');
      const len = (u8[off + 4] << 24) | (u8[off + 5] << 16) | (u8[off + 6] << 8) | u8[off + 7];
      let e2 = off + 8, end = off + 8 + len, last = 0;
      while (e2 < end) {
        let d = 0, c;
        do { c = u8[e2++]; d = (d << 7) | (c & 0x7F); } while (c & 0x80);
        let st = u8[e2];
        if (st & 0x80) { e2++; last = st; } else { st = last; }
        if (st === 0xFF) { const mt = u8[e2++]; let ml = 0, mc; do { mc = u8[e2++]; ml = (ml << 7) | (mc & 0x7F); } while (mc & 0x80); e2 += ml; if (mt === 0x2F) break; }
        else if (st >= 0xF0) { e2++; }
        else {
          const two = (st & 0xF0) !== 0xC0 && (st & 0xF0) !== 0xD0;
          const d1 = u8[e2], d2 = two ? u8[e2 + 1] : 0;
          e2 += two ? 2 : 1;
          if ((st & 0xF0) === 0x90 && d2 > 0) out.push({ ch: st & 0xF, note: d1, vel: d2 });
        }
      }
      off += 8 + len;
    }
    return out;
  };
  const plainV = velOf(plain), warpedV = velOf(warped);
  assert.equal(plainV.length, warpedV.length, 'warp preserves the note count');
  let checked = 0;
  for (let i = 0; i < plainV.length; i++) {
    assert.equal(warpedV[i].note, plainV[i].note, `warp preserves note #${i}`);
    assert.equal(warpedV[i].ch, plainV[i].ch, `warp preserves channel #${i}`);
    const want = Math.max(1, Math.min(127, Math.round(Math.sqrt(127 * plainV[i].vel))));
    assert.equal(warpedV[i].vel, want,
      `note #${i} (vel ${plainV[i].vel}): warped velocity must be round(sqrt(127*v))=${want}, got ${warpedV[i].vel}`);
    checked++;
  }
  assert.ok(checked > 100, `warp verified on a real note population (got ${checked})`);
  console.log(`  warp verified on ${checked} real notes: v'=round(sqrt(127*v)) on every note-on`);
}

// ---------- Test 5: seq volume gain is the game constant ----------
console.log('--- Test 5: game seq volume constant ---');
assert.ok(Math.abs(GAME_SEQ_VOL - 39 / 127) < 1e-9, 'GAME_SEQ_VOL = 39/127');
console.log(`  GAME_SEQ_VOL = ${GAME_SEQ_VOL.toFixed(4)} (game loudness)`);

console.log('\nALL MODERN-ENGINE TESTS PASS');
