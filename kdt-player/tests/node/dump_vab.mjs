// dump_vab.mjs — dump a VAB using the GAME's layout (decomp smf_snd.c SdVoKeyOn):
//   0x000: VabHdr(0x20) | 0x020: ProgAtr[128](0x800)
//   0x820: VagAtr[ps*16] (ps = used programs; tone t of prog p at (p*16+t)*32)
//   0x820+(ps<<9): u16 vagSizes[vs] (unit = 8 bytes ADPCM)
//   vhSize = 0xA20 + ps*0x200: VAG data
// VAG k SPU offset = sum(sizes[<k]) * 8 (from vb_start_addr).
import { readFileSync } from 'node:fs';

const path = process.argv[2];
const d = new Uint8Array(readFileSync(path));
const dv = new DataView(d.buffer, d.byteOffset);
const ps = dv.getUint16(18, true), ts = dv.getUint16(20, true), vs = dv.getUint16(22, true);
const vhSize = 0xA20 + ps * 0x200;
const sizeBase = 0x820 + (ps << 9);
console.log(`file=${path} size=${d.length} ps=${ps} ts=${ts} vs=${vs} vhSize=0x${vhSize.toString(16)} body=${d.length - vhSize}B sizeTable=0x${sizeBase.toString(16)}`);

const tonesOf = (p) => dv.getUint8(0x20 + p * 16);
const vagSizes = Array.from({ length: vs }, (_, i) => dv.getUint16(sizeBase + i * 2, true));
let acc = 0; const vagOff = vagSizes.map(s => { const a = acc; acc += s; return a; }); // 8-byte units

function tone(p, t) {
  const o = 0x820 + (p * 16 + t) * 32;
  return {
    prog: p, tone: t,
    prior: dv.getUint8(o), mode: dv.getUint8(o + 1), vol: dv.getUint8(o + 2), pan: dv.getUint8(o + 3),
    center: dv.getUint8(o + 4), shift: dv.getUint8(o + 5), min: dv.getUint8(o + 6), max: dv.getUint8(o + 7),
    vibW: dv.getUint8(o + 8), porW: dv.getUint8(o + 10), pbmin: dv.getUint8(o + 12), pbmax: dv.getUint8(o + 13),
    adsr1: dv.getUint16(o + 16, true), adsr2: dv.getUint16(o + 18, true),
    vag: dv.getInt16(o + 22, true),
  };
}

console.log('\n== tones (game layout: prog -> tones) ==');
const allTones = [];
for (let p = 0; p < ps; p++) {
  const n = tonesOf(p);
  console.log(`prog ${p}: ${n} tones`);
  for (let t = 0; t < 16; t++) {
    if (t >= n) break;
    const x = tone(p, t);
    allTones.push(x);
    console.log(`  t${t}: center=${String(x.center).padStart(3)} shift=${x.shift} range=${x.min}-${x.max} vol=${String(x.vol).padStart(3)} pan=${String(x.pan).padStart(3)} mode=${x.mode} prior=${x.prior} adsr=${x.adsr1.toString(16).padStart(4, '0')}/${x.adsr2.toString(16).padStart(4, '0')} vag=${x.vag} vib=${x.vibW}/${dv.getUint8(0x820 + (p * 16 + t) * 32 + 9)} por=${x.porW}/${dv.getUint8(0x820 + (p * 16 + t) * 32 + 11)}`);
  }
}

console.log('\n== VAGs ==');
for (let k = 0; k < vs; k++) {
  const start = vhSize + vagOff[k] * 8;
  const bytes = vagSizes[k] * 8;
  const nBlocks = Math.floor(bytes / 16);
  let loopStart = -1, endIdx = -1, endFlags = 0;
  for (let b = 0; b < nBlocks; b++) {
    const f = d[start + b * 16 + 1];
    if (f & 0x04 && loopStart < 0) loopStart = b;
    if (f & 0x01) { endIdx = b; endFlags = f; break; }
  }
  if (endIdx < 0) endIdx = nBlocks - 1;
  const dur = ((endIdx + 1) * 28) / 44100;
  const loops = (endFlags & 0x02) !== 0 && endFlags !== 0;
  const loopTo = loopStart >= 0 ? `#${loopStart}(${((loopStart + 1) * 28 / 44100).toFixed(3)}s)` : 'start';
  console.log(`vag[${String(k).padStart(2)}] spuOff=0x${(vagOff[k] * 8).toString(16).padStart(6, '0')} bytes=${String(bytes).padStart(7)} end=#${endIdx}/${nBlocks} dur=${dur.toFixed(3)}s ${loops ? `LOOP→${loopTo} (loops from ${(loopStart >= 0 ? ((endIdx + 1) * 28 / 44100).toFixed(3) : 0)}s, cycles ${(((endIdx + 1) * 28 / 44100) - ((loopStart + 1) * 28 / 44100)).toFixed(3)}s)` : 'one-shot'}`);
}
