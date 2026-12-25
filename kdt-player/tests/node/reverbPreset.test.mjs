// reverbPreset.test.mjs — guards the PsyQ Room reverb preset (mode 1) against
// regression. Session-10 root cause: indices 24-29 of the preset in OUR code
// were shifted two registers left (a local transcription slip — one zero word
// dropped while hand-copying the game's _spu_rev_param table into the harness
// back in session 6). MIX_DEST_B (mLAPF2) was 0, so the APF2 feedback read
// (mLAPF2-dAPF2 = 0-0x5B) folded negative and landed BELOW the reverb
// work-area base — inside VAB sample data whenever bank bytes (the loaded
// VAB's tail, e.g. Z, or residue from a previously loaded bank, e.g. B2 in a
// browser session) reached the read window — producing a ~225 ms periodic
// hiss (the reverb current-address sweep period from base 0x3ECA0 to the RAM
// top 0x3FFFF at 22050 Hz).
//
// Checks:
//  1. js/core/libspu.js REVERB_PRESET_ROOM == the canonical PsyQ Room preset
//     (identical in nocash psx-spx "Room (size=26C0h bytes)" and ipatix
//     lv2-psx-reverb "Room, SPU mem required: 0x26C0").
//  2. The C harness shim (tests/harness/libspu_shim.c sh_rev_mode1) == the
//     same 32 values (the C reference must stay in lockstep with the JS).
//  3. The APF feedback reads are never negative with this preset
//     (MIX_DEST_A - FB_SRC_A >= 0 and MIX_DEST_B - FB_SRC_B >= 0).
//  4. LIVE guard on the hiss files (Z + B2): every reverb RAM access during a
//     hw render lands inside [reverb_base, RAM top] — no below-base access.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { REVERB_PRESET_ROOM } from '../../js/core/libspu.js';
import { HwEngine } from '../../js/core/engine.js';
import { LayerConfig, detectSongSet } from '../../js/core/layers.js';

const HERE = resolve(import.meta.dirname);
const UP = process.env.KDT_UPLOAD_DIR ? resolve(process.env.KDT_UPLOAD_DIR) : resolve(HERE, '../../../../upload');

// Canonical PsyQ libspu mode 1 (ROOM) — register order 1F801DC0h..1F801DFEh:
// dAPF1, dAPF2, vIIR, vCOMB1-4, vWALL, vAPF1, vAPF2, mLSAME, mRSAME,
// mLCOMB1, mRCOMB1, mLCOMB2, mRCOMB2, dLSAME, dRSAME, mLDIFF, mRDIFF,
// mLCOMB3, mRCOMB3, mLCOMB4, mRCOMB4, dLDIFF, dRDIFF, mLAPF1, mRAPF1,
// mLAPF2, mRAPF2, vLIN, vRIN. Four independent sources agree exactly:
// nocash psx-spx "Room (size=26C0h bytes)", ipatix lv2-psx-reverb "Room",
// the FFT decomp's PsyQ struct, and the game's own _spu_rev_param mode-1
// entry (the LIVE libspu table — s_srmp.o relocates against it; 17-word
// [u32 mask][32 u16 registers] entries).
const CANONICAL = [
  0x007D, 0x005B, 0x6D80, 0x54B8, 0xBED0, 0x0000, 0x0000, 0xBA80,
  0x5800, 0x5300, 0x04D6, 0x0333, 0x03F0, 0x0227, 0x0374, 0x01EF,
  0x0334, 0x01B5, 0x0000, 0x0000, 0x0000, 0x0000, 0x0000, 0x0000,
  0x0000, 0x0000, 0x01B4, 0x0136, 0x00B8, 0x005C, 0x8000, 0x8000
];

// 1. JS preset == canonical
assert.deepEqual(Array.from(REVERB_PRESET_ROOM), CANONICAL,
  'REVERB_PRESET_ROOM must equal the canonical PsyQ Room preset');

// 2. C harness shim == canonical (parse the array out of libspu_shim.c)
const shimSrc = readFileSync(resolve(HERE, '../harness/libspu_shim.c'), 'utf8');
const m = shimSrc.match(/sh_rev_mode1\[32\]\s*=\s*\{([\s\S]*?)\}/);
assert.ok(m, 'sh_rev_mode1 array found in libspu_shim.c');
// Number() parses both 0x hex literals and decimal, unlike parseInt(x, 10)
const shimVals = m[1].split(',').map(s => Number(s.trim())).filter(Number.isFinite);
assert.equal(shimVals.length, 32, `sh_rev_mode1 has 32 values (got ${shimVals.length})`);
assert.deepEqual(shimVals, CANONICAL,
  'C harness sh_rev_mode1 must equal the canonical PsyQ Room preset');

// 3. APF feedback reads never negative (the exact arithmetic that hissed)
const [FB_SRC_A, FB_SRC_B, , , , , , , , , , , , , , , , , , , , , , , , , MIX_DEST_A0, MIX_DEST_A1, MIX_DEST_B0, MIX_DEST_B1] = CANONICAL;
assert.ok(MIX_DEST_A0 - FB_SRC_A >= 0 && MIX_DEST_A1 - FB_SRC_A >= 0,
  'APF1 feedback offsets must be non-negative');
assert.ok(MIX_DEST_B0 - FB_SRC_B >= 0 && MIX_DEST_B1 - FB_SRC_B >= 0,
  'APF2 feedback offsets must be non-negative (was 0-0x5B = negative before the fix)');

// 4. LIVE guard on the hiss files (Z + B2): reverb RAM reads below the
// work-area base are allowed ONLY for the (IIR_DEST_B=0, -1) pattern — the
// Mednafen/swanstation "read the halfword before the destination" quirk,
// which DuckStation hardware-confirmed lands below base with negative
// offsets. With the Room preset it is provably harmless: the contaminated
// IIR_B is written at offset 0, whose only readers are IIR_SRC_B (the same
// closed loop) and ACC_SRC_C/D with coefficients vCOMB3/vCOMB4 = 0 — the
// garbage can never reach the output. ANY other below-base read (e.g. the
// pre-fix FB_B at 0xFFA5, whose value fed the APF2 output directly) is the
// hiss mechanism and must fail here.
const MASK = (524288 - 1) / 2;   // 0x3FFFF halfwords
const checkNoBelowBase = (name) => {
  const kdt = new Uint8Array(readFileSync(resolve(UP, `${name}.KDT`)));
  const vab = new Uint8Array(readFileSync(resolve(UP, `${name}.VAB`)));
  const eng = new HwEngine();
  eng.layerConfig = new LayerConfig(detectSongSet(`${name}.KDT`), 0x7F, false);
  eng.load(kdt, vab);
  const spu = eng.spu;
  assert.ok(spu.reverb_base_address > 0, 'reverb base set after load');
  let bad = 0, total = 0, benign = 0;
  const origRead = spu._reverbRead.bind(spu);
  spu._reverbRead = (address, offset = 0) => {
    const v = origRead(address, offset);
    const real = spu._reverbMemoryAddress((address << 2) + offset);  // byte address
    total++;
    if ((real >> 1) < spu.reverb_base_address) {
      if (address === 0 && offset === -1) benign++;   // the harmless IIR_DEST_B-1 quirk
      else bad++;
    }
    return v;
  };
  eng.play();
  eng.renderSeconds(3);
  assert.equal(bad, 0,
    `${name}: ${bad}/${total} output-relevant reverb reads landed below the work-area base (the hiss mechanism)`);
  assert.ok(benign > 0, `${name}: the benign IIR_DEST_B-1 quirk read is present (algorithm shape sanity)`);
  assert.ok(total > 1000, `${name}: reverb actually ran (${total} reads)`);
  console.log(`PASS ${name}: 0/${total} output-relevant reads below base (${benign} benign IIR_DEST_B-1 quirk reads)`);
};

for (const name of ['Z', 'B2']) checkNoBelowBase(name);

console.log('ALL reverbPreset tests PASSED');
