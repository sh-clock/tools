// sf2Export.test.mjs — Node tests for js/export/sf2Export.js (VAB -> SF2).
//
// Usage: node tests/node/sf2Export.test.mjs
//   KDT_SND_DIR=<dir>   override the VAB directory (default: ../../..//PoC/input/SND)
//   KEEP=1              keep the temporary SF2 directory for inspection
//
// All reference implementations in this file are written INDEPENDENTLY from the
// module under test, from the format specs in tools/WORKLOG.md ("FORMAT SPECS FOR
// EXPORT MODULES") and the SF2 2.04 structure as verified against a real
// SoundFont + fluidsynth/tsf/sf2utils. Nothing is imported from js/core/ — this
// catches spurious coupling and transcription errors alike.
//
// Tests:
//   1. Export all 90 VABs and deeply validate the SF2 structure against an
//      independently computed expected model (both default and
//      includeUnusedPrograms modes).
//   2. Decode round-trip: the smpl PCM of every exported sample must equal an
//      independent ADPCM decode of its VAG (required for >= 3 named VABs; done
//      for all 90), including loop points and root keys.
//   3. ADSR conversion sanity: for every distinct (adsr1, adsr2) pair found in
//      the VABs plus synthetic edge cases, check envelope values are within the
//      SF2-legal ranges and exactly match an independent reference computation.
//      A subset is round-tripped through synthetic VABs and re-parsed from the
//      exported SF2.
//   4. Third-party player check: TinySoundFont (built by the C checker; the C compiler is REQUIRED),
//      otherwise/also TinySoundFont (vendored, MIT): load every exported SF2,
//      play one note per preset, verify a voice sounds.

import { readFileSync, writeFileSync, readdirSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { exportSf2, adsrToVolumeEnv } from '../../js/export/sf2Export.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SND_DIR = process.env.KDT_SND_DIR
  ? resolve(process.env.KDT_SND_DIR)
  : resolve(HERE, '../../../../PoC/input/SND');

// =====================================================================
// Independent reference: VAB parsing (per WORKLOG)
// =====================================================================

function refParseVab(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint32(0, true), 0x56414270, 'form pBAV');
  const ps = dv.getUint16(18, true);
  const vs = dv.getUint16(22, true);
  const mvol = dv.getUint8(0x18);
  const mpan = dv.getUint8(0x19);
  const progAtr = [];
  for (let p = 0; p < ps; p++) {
    const o = 0x20 + p * 16;
    progAtr.push({ tones: dv.getUint8(o), mvol: dv.getUint8(o + 1), mpan: dv.getUint8(o + 4) });
  }
  const vagAtr = [];
  for (let i = 0; i < ps * 16; i++) {
    const o = 0x820 + i * 32;
    vagAtr.push({
      vol: dv.getUint8(o + 2), pan: dv.getUint8(o + 3),
      center: dv.getUint8(o + 4), shift: dv.getUint8(o + 5),
      min: dv.getUint8(o + 6), max: dv.getUint8(o + 7),
      adsr1: dv.getUint16(o + 16, true), adsr2: dv.getUint16(o + 18, true),
      vag: dv.getInt16(o + 22, true),
    });
  }
  const vagTableOff = 0x820 + ps * 0x200;
  const vbOff = 0xA20 + ps * 0x200;
  const sizes = [];
  for (let i = 0; i < vs; i++) sizes.push(dv.getUint16(vagTableOff + i * 2, true));
  return { ps, vs, mvol, mpan, progAtr, vagAtr, sizes, vbOff, bytes };
}

// Independent reference: SPU ADPCM decode (per WORKLOG "VAB format" section):
// blocks of 16 bytes = [shift_filter, flags, 14 data bytes]; shift = low nibble
// (13-15 -> 9), filter = (byte>>4)&7 clamped to 4; decode
// s16(nibble<<12)>>shift; history: h1 = h1*filter_pos[f]>>6, h2 = h2*filter_neg[f]>>6
// (pos [0,60,115,98,122], neg [0,0,-52,-55,-60]); 28 samples per block; flags
// bit0=loop_end, bit1=loop_repeat, bit2=loop_start. Playback of a VAG ends at the
// end of the first loop_end block (SPU jump/forceOff); loop_repeat only matters on
// the loop_end block itself.
function refDecodeVag(vab, n) {
  let off = vab.vbOff;
  for (let i = 0; i < n - 1; i++) off += vab.sizes[i] * 8;
  const size = vab.sizes[n - 1] * 8;
  const blocks = size >> 4;
  if (blocks <= 0) return null;
  const POS = [0, 60, 115, 98, 122], NEG = [0, 0, -52, -55, -60];
  const pcm = [];
  let h1 = 0, h2 = 0;
  let lsBlock = -1, leBlock = -1, leRepeat = false, played = 0;
  for (let b = 0; b < blocks; b++) {
    const base = off + b * 16;
    const sf = vab.bytes[base], fl = vab.bytes[base + 1];
    if (fl & 4) lsBlock = b;
    if (fl & 1) { leBlock = b; leRepeat = (fl & 2) !== 0; }
    let shift = sf & 0x0F;
    if (shift > 12) shift = 9;
    let fi = (sf >> 4) & 7;
    if (fi > 4) fi = 4;
    for (let i = 0; i < 28; i++) {
      const nib = (vab.bytes[base + 2 + (i >> 1)] >> ((i & 1) * 4)) & 0x0F;
      let s = (nib < 8 ? nib << 12 : (nib << 12) - 65536) >> shift;
      s += (h1 * POS[fi]) >> 6;
      s += (h2 * NEG[fi]) >> 6;
      h2 = h1;
      h1 = s < -0x8000 ? -0x8000 : (s > 0x7FFF ? 0x7FFF : s);
      pcm.push(h1);
    }
    played = b + 1;
    if (fl & 1) break;
  }
  const length = played * 28;
  let loop = null;
  if (leBlock >= 0 && leRepeat && leBlock >= (lsBlock >= 0 ? lsBlock : 0))
    loop = { start: (lsBlock >= 0 ? lsBlock : 0) * 28, end: length };
  return { pcm: pcm.slice(0, length), loop };
}

// Independent reference: SPU ADSR -> SF2 (task formulas; rate table semantics per
// WORKLOG: rate<48: step = (7-(rate&3))<<(11-(rate>>2)) [increasing] /
// (-8+(rate&3))<<(11-(rate>>2)) [decreasing], one step per sample; rate>=48:
// step = 7-(rate&3) / -8+(rate&3), one step per 1<<((rate>>2)-11) samples).
function refAdsrEnv(adsr1, adsr2) {
  const SL = adsr1 & 0xF, DR = (adsr1 >> 4) & 0xF, AR = (adsr1 >> 8) & 0x7F;
  const RR = adsr2 & 0x1F, SDir = (adsr2 >> 14) & 1;
  const rate = (dec, r) => {
    const step = r < 48
      ? (dec ? ((-8 + (r & 3)) << (11 - (r >> 2))) : ((7 - (r & 3)) << (11 - (r >> 2))))
      : (dec ? (-8 + (r & 3)) : (7 - (r & 3)));
    const ticks = r < 48 ? 1 : (1 << ((r >> 2) - 11));
    return { step, ticks };
  };
  const phase = (range, dec, r) => {
    const { step, ticks } = rate(dec, r);
    return Math.ceil(range / Math.abs(step)) * ticks;
  };
  const tc = (samples) => samples > 0
    ? Math.round(1200 * Math.log2(samples / 44100)) : -12000;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  const attack = clamp(tc(phase(32767, 0, AR)), -12000, 8000);
  let level = Math.min((SL + 1) * 0x800, 0x7FFF);
  const sustain = clamp(Math.round(200 * Math.log10(32767 / level)), 0, 1440);
  const decay = SDir === 0 ? -12000
    : clamp(tc(phase(32767 - level, 1, DR << 2)), -12000, 8000);
  const release = clamp(tc(phase(32768, 1, RR << 2)), -12000, 8000);
  return { attack, decay, sustain, release };
}

// =====================================================================
// Independent reference: expected export model
// =====================================================================

// Mirrors the documented mapping (independently of the module's code).
function refExpectedModel(vabBytes, { includeUnusedPrograms = false } = {}) {
  const vab = refParseVab(vabBytes);
  const sampleByVag = new Map();
  const samples = [];
  const programs = [];
  for (let p = 0; p < vab.ps; p++) {
    const tones = Math.min(vab.progAtr[p].tones, 16);
    const zones = [];
    let referencesVag = false;
    for (let t = 0; t < tones; t++) {
      const attr = vab.vagAtr[p * 16 + t];
      if (attr.vag === 0) continue;
      referencesVag = true;
      if (attr.vag < 1 || attr.vag > vab.vs) continue;
      if (Math.min(127, attr.min) > Math.min(127, attr.max)) continue;
      // Empty-VAG aliasing: hardware start address of an empty VAG equals the
      // next VAG's start address (cumulative size table) — alias forward.
      let vag = attr.vag;
      while (vag <= vab.vs && vab.sizes[vag - 1] < 2) vag++;
      if (vag > vab.vs) continue;
      let idx = sampleByVag.get(vag);
      if (idx === undefined) {
        const dec = refDecodeVag(vab, vag);
        if (!dec || dec.pcm.length === 0) continue;
        idx = samples.length;
        sampleByVag.set(vag, idx);
        samples.push({ vag, pcm: dec.pcm, loop: dec.loop });
      }
      zones.push({ attr, sampleIndex: idx });
    }
    programs.push({ p, zones, referencesVag });
  }
  const selected = programs.filter(pr =>
    pr.zones.length > 0 || (includeUnusedPrograms && pr.referencesVag));
  const sampleRoot = new Array(samples.length).fill(-1);
  for (const pr of selected)
    for (const z of pr.zones)
      if (sampleRoot[z.sampleIndex] < 0)
        sampleRoot[z.sampleIndex] = Math.min(127, z.attr.center);
  const progMvol = selected.map(pr => vab.progAtr[pr.p].mvol);
  const progMpan2 = selected.map(pr => vab.progAtr[pr.p].mpan);
  return { programs: selected, samples, sampleRoot, vabMvol: vab.mvol, vabMpan: vab.mpan, progMvol, progMpan2 };
}

// =====================================================================
// Independent reference: SF2 parsing
// =====================================================================

const REC = { phdr: 38, pbag: 4, pmod: 10, pgen: 4, inst: 22, ibag: 4, imod: 10, igen: 4, shdr: 46 };

function parseSf2(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  assert.equal(buf.length >= 12, true, 'file too small');
  const four = (o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  assert.equal(four(0), 'RIFF'); assert.equal(four(8), 'sfbk');
  assert.equal(dv.getUint32(4, true), buf.length - 8, 'RIFF size');

  const lists = [];
  let off = 12;
  while (off < buf.length) {
    assert.ok(off + 8 <= buf.length, 'chunk header fits');
    const id = four(off), size = dv.getUint32(off + 4, true);
    assert.equal(id, 'LIST', `top-level chunk ${id} must be LIST`);
    const type = four(off + 8);
    const subs = [];
    let p = off + 12;
    const end = off + 8 + size;
    while (p < end) {
      assert.ok(p + 8 <= end, 'sub-chunk header fits');
      const sid = four(p), ssize = dv.getUint32(p + 4, true);
      assert.ok(ssize % 2 === 0, `sub-chunk ${sid} size even`);
      assert.ok(p + 8 + ssize <= end, `sub-chunk ${sid} fits in LIST`);
      subs.push({ id: sid, off: p + 8, size: ssize });
      p += 8 + ssize + (ssize & 1);
    }
    assert.equal(p, end, 'LIST size exact');
    lists.push({ type, subs });
    off = end;
  }
  assert.equal(off, buf.length, 'file consumed exactly');
  assert.deepEqual(lists.map(l => l.type), ['INFO', 'sdta', 'pdta'], 'LIST order');

  // INFO
  const info = {};
  for (const s of lists[0].subs) {
    const raw = buf.subarray(s.off, s.off + s.size);
    if (s.id === 'ifil') {
      info.ifil = [dv.getUint16(s.off, true), dv.getUint16(s.off + 2, true)];
    } else {
      let nul = raw.indexOf(0);
      info[s.id] = new TextDecoder('latin1').decode(raw.subarray(0, nul < 0 ? raw.length : nul));
    }
  }
  // sdta
  assert.equal(lists[1].subs.length, 1, 'single smpl chunk');
  assert.equal(lists[1].subs[0].id, 'smpl');
  const smpl = lists[1].subs[0];
  // pdta
  const pdtaNames = ['phdr', 'pbag', 'pmod', 'pgen', 'inst', 'ibag', 'imod', 'igen', 'shdr'];
  assert.deepEqual(lists[2].subs.map(s => s.id), pdtaNames, 'pdta chunk order');
  const pdta = {};
  for (const s of lists[2].subs) {
    assert.ok(s.size > 0, `${s.id} non-empty`);
    assert.equal(s.size % REC[s.id], 0, `${s.id} size multiple of ${REC[s.id]}`);
    pdta[s.id] = { off: s.off, size: s.size, count: s.size / REC[s.id] };
  }

  const u16 = (o) => dv.getUint16(o, true);
  const i16 = (o) => dv.getInt16(o, true);
  const u32 = (o) => dv.getUint32(o, true);
  const name = (o) => {
    let s = '';
    for (let i = 0; i < 20 && buf[o + i] !== 0; i++) s += String.fromCharCode(buf[o + i]);
    return s;
  };
  const phdr = [], pbag = [], pmod = [], pgen = [], inst = [], ibag = [], imod = [], igen = [], shdr = [];
  for (let i = 0; i < pdta.phdr.count; i++) {
    const o = pdta.phdr.off + i * 38;
    phdr.push({ name: name(o), preset: u16(o + 20), bank: u16(o + 22), bag: u16(o + 24),
      library: u32(o + 26), genre: u32(o + 30), morph: u32(o + 34) });
  }
  for (let i = 0; i < pdta.pbag.count; i++) {
    const o = pdta.pbag.off + i * 4;
    pbag.push({ gen: u16(o), mod: u16(o + 2) });
  }
  for (let i = 0; i < pdta.pmod.count; i++) {
    const o = pdta.pmod.off + i * 10;
    pmod.push([u16(o), u16(o + 2), i16(o + 4), u16(o + 6), u16(o + 8)]);
  }
  for (let i = 0; i < pdta.pgen.count; i++) {
    const o = pdta.pgen.off + i * 4;
    pgen.push({ oper: u16(o), amount: i16(o + 2) });
  }
  for (let i = 0; i < pdta.inst.count; i++) {
    const o = pdta.inst.off + i * 22;
    inst.push({ name: name(o), bag: u16(o + 20) });
  }
  for (let i = 0; i < pdta.ibag.count; i++) {
    const o = pdta.ibag.off + i * 4;
    ibag.push({ gen: u16(o), mod: u16(o + 2) });
  }
  for (let i = 0; i < pdta.imod.count; i++) {
    const o = pdta.imod.off + i * 10;
    imod.push([u16(o), u16(o + 2), i16(o + 4), u16(o + 6), u16(o + 8)]);
  }
  for (let i = 0; i < pdta.igen.count; i++) {
    const o = pdta.igen.off + i * 4;
    igen.push({ oper: u16(o), amount: i16(o + 2) });
  }
  for (let i = 0; i < pdta.shdr.count; i++) {
    const o = pdta.shdr.off + i * 46;
    shdr.push({ name: name(o), start: u32(o + 20), end: u32(o + 24),
      startLoop: u32(o + 28), endLoop: u32(o + 32), sampleRate: u32(o + 36),
      originalPitch: buf[o + 40], pitchCorrection: i16(o + 41),
      sampleLink: u16(o + 42), sampleType: u16(o + 44) });
  }
  return { info, smpl, dv, phdr, pbag, pmod, pgen, inst, ibag, imod, igen, shdr };
}

// =====================================================================
// Model vs exported SF2 comparison
// =====================================================================

const GEN_NAMES = { 17: 'pan', 34: 'attackVolEnv', 36: 'decayVolEnv', 37: 'sustainVolEnv',
  38: 'releaseVolEnv', 41: 'instrument', 43: 'keyRange', 44: 'velRange', 48: 'initialAttenuation',
  52: 'fineTune', 53: 'sampleID', 54: 'sampleModes', 58: 'overridingRootKey' };

function validateExportedModel(sf2, model, label, expectName) {
  const { info, smpl, dv, phdr, pbag, pmod, pgen, inst, ibag, imod, igen, shdr } = sf2;
  const nPresets = model.programs.length;

  // --- INFO ---
  assert.deepEqual(info.ifil, [2, 0], `${label}: ifil 2.0`);
  assert.equal(info.isng, 'EMU8000', `${label}: isng`);
  assert.equal(info.INAM, expectName, `${label}: INAM`);

  // --- terminals (verified conventions) ---
  const termPhdr = phdr[phdr.length - 1];
  assert.equal(termPhdr.name, 'EOP', `${label}: phdr terminal name`);
  assert.equal(phdr.length, nPresets + 1, `${label}: phdr count`);
  // bag index of EOP == number of REAL pbag records
  const realPbag = pbag.length - 1;
  assert.equal(termPhdr.bag, realPbag, `${label}: EOP bag == real pbag count`);
  assert.equal(pbag[pbag.length - 1].gen, pgen.length - 1, `${label}: pbag terminal genNdx == real pgen count`);
  assert.equal(pbag[pbag.length - 1].mod, 0, `${label}: pbag terminal modNdx == 0`);
  assert.equal(pmod.length, 1, `${label}: single pmod terminal record`);
  assert.deepEqual(pmod[0], [0, 0, 0, 0, 0], `${label}: pmod terminal all zero (10 bytes)`);
  assert.deepEqual(pgen[pgen.length - 1], { oper: 0, amount: 0 }, `${label}: pgen terminal (0,0)`);
  const termInst = inst[inst.length - 1];
  assert.equal(termInst.name, 'EOI', `${label}: inst terminal name`);
  assert.equal(inst.length, nPresets + 1, `${label}: inst count`);
  assert.equal(termInst.bag, ibag.length - 1, `${label}: EOI bag == real ibag count`);
  assert.equal(ibag[ibag.length - 1].gen, igen.length - 1, `${label}: ibag terminal genNdx == real igen count`);
  assert.equal(ibag[ibag.length - 1].mod, 0, `${label}: ibag terminal modNdx == 0`);
  assert.equal(imod.length, 1, `${label}: single imod terminal record`);
  assert.deepEqual(imod[0], [0, 0, 0, 0, 0], `${label}: imod terminal all zero`);
  assert.deepEqual(igen[igen.length - 1], { oper: 0, amount: 0 }, `${label}: igen terminal (0,0)`);
  const termShdr = shdr[shdr.length - 1];
  assert.equal(termShdr.name, 'EOS', `${label}: shdr terminal name`);
  assert.equal(shdr.length, model.samples.length + 1, `${label}: shdr count == samples + 1`);

  // --- samples (shdr + smpl packing) ---
  let expectStart = 0;
  for (let i = 0; i < model.samples.length; i++) {
    const s = shdr[i], m = model.samples[i];
    const len = m.pcm.length;
    assert.equal(s.name, `VAG ${m.vag}`, `${label}: sample ${i} name`);
    assert.equal(s.start, expectStart, `${label}: sample ${i} start`);
    assert.equal(s.end, expectStart + len, `${label}: sample ${i} end (excl. 46 guard zeros)`);
    assert.equal(s.sampleRate, 44100, `${label}: sample ${i} rate`);
    assert.equal(s.sampleType, 1, `${label}: sample ${i} mono`);
    assert.equal(s.pitchCorrection, 0, `${label}: sample ${i} pitchCorrection 0`);
    assert.equal(s.originalPitch, model.sampleRoot[i], `${label}: sample ${i} root key`);
    if (m.loop) {
      const wantEnd = Math.min(expectStart + m.loop.end, s.end - 8);
      assert.equal(s.startLoop, expectStart + m.loop.start, `${label}: sample ${i} startLoop`);
      assert.equal(s.endLoop, Math.max(wantEnd, Math.min(s.end - 8, s.startLoop + 8)),
        `${label}: sample ${i} endLoop (clamped to end-8)`);
      assert.ok(s.endLoop <= s.end - 8, `${label}: sample ${i} endLoop <= end-8`);
      assert.ok(s.endLoop - s.startLoop >= 8, `${label}: sample ${i} loop length >= 8`);
    } else {
      assert.equal(s.startLoop, s.start + 8, `${label}: sample ${i} inert startLoop`);
      assert.equal(s.endLoop, s.end - 8, `${label}: sample ${i} inert endLoop`);
    }
    // 46 guard zeros after each sample's data
    for (let k = 0; k < 46; k++)
      assert.equal(dv.getInt16(smpl.off + (s.end + k) * 2, true), 0,
        `${label}: sample ${i} guard zero ${k}`);
    expectStart += len + 46;
  }
  assert.equal(smpl.size, expectStart * 2, `${label}: smpl size == sum((len+46))*2`);

  // --- presets / zones ---
  for (let pi = 0; pi < nPresets; pi++) {
    const pr = model.programs[pi];
    assert.equal(phdr[pi].name, `Prog ${pr.p}`, `${label}: preset ${pi} name`);
    assert.equal(phdr[pi].preset, pr.p, `${label}: preset ${pi} number == program`);
    assert.equal(phdr[pi].bank, 0, `${label}: preset ${pi} bank 0`);
    // preset zone: exactly one pgen [instrument]
    const pb = pbag[phdr[pi].bag];
    const pbNext = pbag[pi + 1 < nPresets ? phdr[pi + 1].bag : realPbag];
    assert.equal(pb.mod, 0, `${label}: preset ${pi} zone modNdx 0`);
    const gens = pgen.slice(pb.gen, pbNext.gen);
    assert.equal(gens.length, 1, `${label}: preset ${pi} has exactly 1 pgen`);
    assert.equal(gens[0].oper, 41, `${label}: preset ${pi} pgen instrument oper`);
    assert.equal(gens[0].amount, pi, `${label}: preset ${pi} pgen instrument index`);

    // instrument zones
    const ins = inst[pi];
    const nextBag = inst[pi + 1].bag;
    const zcount = nextBag - ins.bag;
    assert.equal(zcount, pr.zones.length, `${label}: preset ${pi} zone count`);
    for (let z = 0; z < zcount; z++) {
      const bag = ibag[ins.bag + z];
      const bagNext = ibag[ins.bag + z + 1 < ibag.length ? ins.bag + z + 1 : ibag.length - 1];
      const zoneGens = igen.slice(bag.gen, ibag[ins.bag + z + 1] ? ibag[ins.bag + z + 1].gen : igen.length - 1);
      const exp = pr.zones[z];
      const a = exp.attr;
      const env = refAdsrEnv(a.adsr1, a.adsr2);
      const g = {};
      for (const rec of zoneGens) {
        assert.ok(GEN_NAMES[rec.oper], `${label}: known oper ${rec.oper}`);
        assert.ok(!(rec.oper in g), `${label}: no duplicate oper ${rec.oper}`);
        g[rec.oper] = rec.amount;
      }
      assert.equal(g[43], Math.min(127, a.min) | (Math.min(127, a.max) << 8), `${label}: keyRange`);
      assert.equal(g[44], 0 | (127 << 8), `${label}: velRange 0..127`);
      const cents = Math.max(-99, Math.min(99, Math.round(a.shift * 100 / 128)));
      assert.equal(g[52] ?? 0, cents, `${label}: fineTune from shift`);
      const center = Math.min(127, a.center);
      const root = model.sampleRoot[exp.sampleIndex];
      assert.equal(g[58] ?? root, center, `${label}: root key (override or shdr)`);
      const pan = Math.max(-500, Math.min(500, Math.round(((Math.max(0, Math.min(127, model.vabMpan + model.progMpan2[pi] + a.pan - 128))) - 64) * 500 / 63)));
      assert.equal(g[17], pan, `${label}: pan (vab+prog+vag mpan)`);
      // attenuation = tone vol × program mvol × VAB mvol (driver multiplies all 3)
      const attenOf = (v) => v <= 0 ? 1440 : (v >= 127 ? 0 : Math.min(1440, Math.round(200 * Math.log10(127 / v))));
      const atten = Math.max(0, Math.min(1440, attenOf(a.vol) + attenOf(model.progMvol[pi]) + attenOf(model.vabMvol)));
      assert.equal(g[48], atten, `${label}: initialAttenuation (tone+prog+vab mvol)`);
      assert.equal(g[34], env.attack, `${label}: attackVolEnv`);
      assert.equal(g[36], env.decay, `${label}: decayVolEnv`);
      assert.equal(g[37], env.sustain, `${label}: sustainVolEnv`);
      assert.equal(g[38], env.release, `${label}: releaseVolEnv`);
      assert.equal(g[54] ?? 0, model.samples[exp.sampleIndex].loop ? 1 : 0, `${label}: sampleModes`);
      assert.equal(g[53], exp.sampleIndex, `${label}: sampleID last & correct`);
      // legal ranges
      for (const rec of zoneGens) {
        if ([34, 36, 38].includes(rec.oper))
          assert.ok(rec.amount >= -12000 && rec.amount <= 8000, `${label}: tc range ${rec.oper}`);
        if (rec.oper === 37 || rec.oper === 48)
          assert.ok(rec.amount >= 0 && rec.amount <= 1440, `${label}: cB range ${rec.oper}`);
        if (rec.oper === 17)
          assert.ok(rec.amount >= -500 && rec.amount <= 500, `${label}: pan range`);
      }
      // generator ordering: keyRange first, velRange next, sampleID last
      const opers = zoneGens.map(r => r.oper);
      if (opers.length) {
        assert.equal(opers[0], 43, `${label}: keyRange first`);
        assert.equal(opers[1], 44, `${label}: velRange second`);
        assert.equal(opers[opers.length - 1], 53, `${label}: sampleID last`);
      }
    }
  }
  // all real records accounted for (no orphans)
  const totalZones = model.programs.reduce((n, pr) => n + pr.zones.length, 0);
  assert.equal(ibag.length - 1, totalZones, `${label}: ibag == total zones + terminal`);
}

// =====================================================================
// Synthetic VAB builder (for ADSR + edge-case tests)
// =====================================================================

function buildSyntheticVab({ programs, vags, mvol = 127 }) {
  // programs: [{ tones: [{ vag, vol, pan, center, shift, min, max, adsr1, adsr2, mode }] }]
  // vags: array of Uint8Array (raw VB data, 16 bytes per block); VAG n = vags[n-1]
  const ps = programs.length;
  const vs = vags.length;
  const vagAtrCount = ps * 16;
  const vagTableOff = 0x820 + ps * 0x200;
  const vbOff = 0xA20 + ps * 0x200;
  let vbSize = 0;
  for (const v of vags) vbSize += v.length;
  const total = vbOff + vbSize;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x56414270, true);  // 'pBAV'
  dv.setUint32(4, 7, true);           // ver (matches the SH1 files)
  dv.setUint16(18, ps, true);
  let ts = 0;
  for (const p of programs) ts += p.tones.length;
  dv.setUint16(20, ts, true);
  dv.setUint16(22, vs, true);
  buf[24] = mvol;
  for (let p = 0; p < ps; p++) {
    buf[0x20 + p * 16] = programs[p].tones.length; // tones
    buf[0x20 + p * 16 + 1] = 127;                  // mvol
  }
  let ai = 0;
  for (const p of programs) {
    for (const t of p.tones) {
      const o = 0x820 + ai * 32;
      buf[o + 1] = t.mode ?? 0;
      buf[o + 2] = t.vol; buf[o + 3] = t.pan;
      buf[o + 4] = t.center; buf[o + 5] = t.shift;
      buf[o + 6] = t.min; buf[o + 7] = t.max;
      dv.setUint16(o + 16, t.adsr1, true);
      dv.setUint16(o + 18, t.adsr2, true);
      dv.setInt16(o + 22, t.vag, true);
      ai++;
    }
  }
  for (let i = 0; i < vs; i++) dv.setUint16(vagTableOff + i * 2, vags[i].length / 8, true);
  let off = vbOff;
  for (const v of vags) { buf.set(v, off); off += v.length; }
  return buf;
}

function adpcmBlock(nibbles, flags, shift = 0, filter = 0) {
  const b = new Uint8Array(16);
  b[0] = (shift & 0xF) | ((filter & 7) << 4);
  b[1] = flags;
  for (let i = 0; i < 14; i++) b[2 + i] = 0;
  for (let i = 0; i < 28; i++) {
    const nib = nibbles[i] & 0xF;
    if (i & 1) b[2 + (i >> 1)] |= nib << 4;
    else b[2 + (i >> 1)] |= nib;
  }
  return b;
}

function concatBlocks(blocks) {
  const out = new Uint8Array(blocks.length * 16);
  blocks.forEach((b, i) => out.set(b, i * 16));
  return out;
}

// =====================================================================
// Tests
// =====================================================================

function main() {
  const t0 = performance.now();
  const files = readdirSync(SND_DIR).filter(f => f.toUpperCase().endsWith('.VAB')).sort();
  assert.ok(files.length >= 90, `expected ~90 VABs in ${SND_DIR}, found ${files.length}`);
  console.log(`VAB directory: ${SND_DIR} (${files.length} files)`);

  const tmp = join(tmpdir(), `sf2test-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });

  // ---------- Test 1: export all + structural validation ----------
  console.log('\n--- Test 1: export all VABs + deep structural validation ---');
  const exported = [];
  for (const f of files) {
    const vab = new Uint8Array(readFileSync(join(SND_DIR, f)));
    const name = f.replace(/\.VAB$/i, '');
    const sf2 = exportSf2(vab, { name });
    const model = refExpectedModel(vab);
    validateExportedModel(parseSf2(sf2), model, f, name);

    const modelUnused = refExpectedModel(vab, { includeUnusedPrograms: true });
    const sf2Unused = exportSf2(vab, { name, includeUnusedPrograms: true });
    validateExportedModel(parseSf2(sf2Unused), modelUnused, `${f} [unused]`, name);
    // unused-programs export must be a superset of the default export
    // (unconditional — the old `if (a > b) assert(a >= b)` could never fail)
    assert.ok(modelUnused.programs.length >= model.programs.length,
      `${f}: unused-programs model must be a superset of the default model`);

    const out = join(tmp, f.replace(/\.VAB$/i, '') + '.sf2');
    writeFileSync(out, sf2);
    exported.push({ file: f, vab, sf2, model, path: out });
  }
  console.log(`Test 1 PASS: ${files.length} VABs exported and validated (default + includeUnusedPrograms)`);

  // ---------- Test 2: PCM decode round-trip ----------
  console.log('\n--- Test 2: decode round-trip (independent reference decoder) ---');
  const required = ['A2.VAB', 'C.VAB', 'UFO.VAB'];
  for (const r of required)
    assert.ok(files.includes(r), `required test file ${r} present`);
  let totalSamples = 0, totalWords = 0;
  for (const e of exported) {
    const sf2 = parseSf2(e.sf2);
    const dv = sf2.dv;
    for (let i = 0; i < e.model.samples.length; i++) {
      const s = sf2.shdr[i], m = e.model.samples[i];
      const len = s.end - s.start;
      assert.equal(len, m.pcm.length, `${e.file} sample ${i}: length`);
      for (let k = 0; k < len; k++)
        assert.equal(dv.getInt16(sf2.smpl.off + (s.start + k) * 2, true), m.pcm[k],
          `${e.file} sample ${i} (VAG ${m.vag}) PCM[${k}]`);
      totalSamples++;
      totalWords += len;
    }
  }
  console.log(`Test 2 PASS: ${totalSamples} samples (${totalWords} PCM words) bit-exact ` +
    `across all ${files.length} VABs, incl. required ${required.join(', ')}`);

  // ---------- Test 3: ADSR conversion sanity ----------
  console.log('\n--- Test 3: ADSR conversion sanity ---');
  const pairs = new Set();
  for (const e of exported) {
    const vab = refParseVab(e.vab);
    for (let i = 0; i < vab.ps * 16; i++) {
      if (vab.vagAtr[i].vag !== 0)
        pairs.add(`${vab.vagAtr[i].adsr1},${vab.vagAtr[i].adsr2}`);
    }
  }
  // synthetic edge cases
  const edges = [
    [0x0000, 0x0000], [0xFFFF, 0xFFFF], [0x7F00, 0x001F], [0xFF00, 0x03FF],
    [0x80FF, 0xDFFF], [0x80FF, 0xDFF0], [0x000F, 0x4000], [0x00F0, 0x7C00],
    [0x0F0F, 0x0010], [0x8000, 0x8000], [0x7F0F, 0x03E0], [0x0F00, 0x001F],
  ];
  for (const [a1, a2] of edges) pairs.add(`${a1},${a2}`);
  let checked = 0;
  for (const p of pairs) {
    const [a1, a2] = p.split(',').map(Number);
    const got = adsrToVolumeEnv(a1, a2);
    const want = refAdsrEnv(a1, a2);
    assert.deepEqual(got, want, `adsrToVolumeEnv(0x${a1.toString(16)}, 0x${a2.toString(16)})`);
    assert.ok(got.attack >= -12000 && got.attack <= 12000, 'attack plausible');
    assert.ok(got.decay >= -12000 && got.decay <= 12000, 'decay plausible');
    assert.ok(got.release >= -12000 && got.release <= 12000, 'release plausible');
    assert.ok(got.sustain >= 0 && got.sustain <= 1440, 'sustain plausible');
    checked++;
  }
  // round-trip a subset through synthetic VABs -> SF2 igen
  const roundTrip = [
    [0x80FF, 0xDFF0], [0x93FF, 0xDFF5], [0x0000, 0x0000], [0xFFFF, 0xFFFF],
    [0x000F, 0x4000], [0x7F00, 0x001F],
  ];
  const loopVag = concatBlocks([
    adpcmBlock(new Array(28).fill(1), 0x04),       // loop start
    adpcmBlock(new Array(28).fill(2), 0x02),
    adpcmBlock(new Array(28).fill(3), 0x03),       // loop end + repeat
  ]);
  const oneShotVag = concatBlocks([
    adpcmBlock(new Array(28).fill(4), 0x00),
    adpcmBlock(new Array(28).fill(5), 0x01),       // loop end, no repeat
    adpcmBlock(new Array(28).fill(6), 0x07),       // unreachable tail
  ]);
  for (const [a1, a2] of roundTrip) {
    const vab = buildSyntheticVab({
      programs: [{ tones: [
        { vag: 1, vol: 100, pan: 64, center: 60, shift: 0, min: 0, max: 127, adsr1: a1, adsr2: a2 },
        { vag: 2, vol: 127, pan: 0, center: 72, shift: 64, min: 40, max: 90, adsr1: a1, adsr2: a2 },
      ] }],
      vags: [loopVag, oneShotVag],
    });
    const sf2 = parseSf2(exportSf2(vab, { name: 'adstest' }));
    const env = refAdsrEnv(a1, a2);
    // zone 0 (looping VAG) gens
    const g0 = {};
    for (const rec of sf2.igen.slice(0, sf2.ibag[1].gen)) g0[rec.oper] = rec.amount;
    assert.equal(g0[34], env.attack, 'synthetic attack');
    assert.equal(g0[36], env.decay, 'synthetic decay');
    assert.equal(g0[37], env.sustain, 'synthetic sustain');
    assert.equal(g0[38], env.release, 'synthetic release');
    assert.equal(g0[54], 1, 'synthetic loop sampleModes 1');
    assert.equal(g0[53], 0, 'synthetic sampleID');
    // zone 1 (one-shot VAG): starts at ibag[1].gen
    const g1 = {};
    for (const rec of sf2.igen.slice(sf2.ibag[1].gen, sf2.ibag[2].gen)) g1[rec.oper] = rec.amount;
    assert.equal(g1[34], env.attack, 'synthetic 1shot attack');
    assert.ok(!(54 in g1), 'synthetic 1shot has no sampleModes (default 0)');
    assert.equal(g1[52], 50, 'synthetic 1shot fineTune round(64*100/128)=50');
    // vag 2 is referenced only by this tone, so it donates shdr.originalPitch=72
    // and NO overridingRootKey gen is emitted (see sf2Export.js pitch mapping).
    assert.ok(!(58 in g1), 'synthetic 1shot has no overridingRootKey (donates root)');
    assert.equal(sf2.shdr[1].originalPitch, 72, 'synthetic 1shot shdr originalPitch 72');
    assert.equal(g1[43], 40 | (90 << 8), 'synthetic 1shot keyRange 40..90');
    // loop geometry of the looping VAG: blocks [0..2], loop start block 0, end block 2
    const s0 = sf2.shdr[0];
    assert.equal(s0.end - s0.start, 84, 'looping synthetic sample length 3 blocks');
    assert.equal(s0.startLoop, 0, 'synthetic loop start block 0');
    assert.equal(s0.endLoop, 76, 'synthetic loop end clamped end-8');
    // one-shot: only the first 2 blocks are reachable (loop_end on block 1)
    const s1 = sf2.shdr[1];
    assert.equal(s1.end - s1.start, 56, 'one-shot synthetic sample length 2 blocks');
  }
  console.log(`Test 3 PASS: ${checked} (adsr1,adsr2) pairs match the independent reference ` +
    `within SF2-legal ranges; ${roundTrip.length} round-tripped through synthetic VABs`);

  // ---------- Test 3b: empty / size-1 VAG aliasing (synthetic) ----------
  console.log('\n--- Test 3b: empty/size-1 VAG aliasing (synthetic) ---');
  {
    // Hardware: VAG start = cumulative size table x 8 bytes. sizes [0, 1, N/8]:
    // VAG1@0 (== VAG2 start), VAG2@0 (8 bytes before VAG3 — a misaligned
    // half-block, inexpressible in SF2), VAG3@8 (aligned). Export policy:
    // sizes < 2 (0 or 1) alias forward to the next non-empty VAG.
    const real = concatBlocks([
      adpcmBlock(new Array(28).fill(7), 0x04),
      adpcmBlock(new Array(28).fill(8), 0x02),
      adpcmBlock(new Array(28).fill(9), 0x03),
    ]);
    const vab = buildSyntheticVab({
      programs: [{ tones: [
        // tone A -> VAG1 (size 0, empty): must alias to VAG3
        { vag: 1, vol: 90, pan: 64, center: 50, shift: 0, min: 0, max: 127, adsr1: 0x80FF, adsr2: 0xDFF0 },
        // tone B -> VAG2 (size 1 = 8 bytes, misaligned on hardware): must alias to VAG3
        { vag: 2, vol: 110, pan: 80, center: 62, shift: 10, min: 30, max: 100, adsr1: 0x0032, adsr2: 0x05FC },
        // tone C -> VAG3 (the real one)
        { vag: 3, vol: 127, pan: 64, center: 70, shift: 0, min: 0, max: 127, adsr1: 0x80FF, adsr2: 0xDFF0 },
      ] }],
      vags: [new Uint8Array(0), new Uint8Array(8), real],
    });
    const sf2 = parseSf2(exportSf2(vab, { name: 'alias' }));
    const model = refExpectedModel(vab);
    validateExportedModel(sf2, model, 'aliasing', 'alias');
    // all three tones resolve to the SAME sample (VAG3's decoded PCM)
    assert.equal(sf2.shdr.length - 1, 1, 'aliasing: exactly one sample (VAG3)');
    const ids = [];
    for (const rec of sf2.igen) if (rec.oper === 53) ids.push(rec.amount);
    assert.equal(ids.length, 3, 'aliasing: 3 zones');
    assert.ok(ids.every((id) => id === 0), `aliasing: all zones point at sample 0 (got ${ids})`);
    // aliased zones keep their OWN center/shift/ADSR (verified by the model
    // above); the sample's loop geometry comes from VAG3's blocks
    assert.equal(sf2.shdr[0].end - sf2.shdr[0].start, 84, 'aliasing: sample = 3 blocks of VAG3');
    console.log('Test 3b PASS: size-0 and size-1 VAGs alias to the next non-empty VAG');
  }

  // ---------- Test 4: third-party player ----------
  console.log('\n--- Test 4: third-party SF2 player validation ---');
  // TinySoundFont (vendored tsf.h, built by the C checker) is the reference
  // player for this suite — like the flac CLI it must be PRESENT; a missing
  // C compiler is a loud failure, not a silent skip.
  let cc = null;
  for (const c of ['cc', 'gcc', 'clang']) {
    try { cc = execFileSync('which', [c], { encoding: 'utf8' }).trim(); break; } catch { }
  }
  assert.ok(cc, 'Test 4 requires a C compiler (cc/gcc/clang) to build the TinySoundFont checker — not found');
  const bin = join(tmp, 'sf2_tsf_check');
  execFileSync(cc, ['-O2', '-o', bin, join(HERE, 'sf2_tsf_check.c'), '-lm']);
  const manifest = join(tmp, 'manifest.txt');
  const lines = [];
  for (const e of exported) {
    const sf2 = parseSf2(e.sf2);
    for (let pi = 0; pi < e.model.programs.length; pi++) {
      const pr = e.model.programs[pi];
      if (pr.zones.length === 0) continue;
      const a = pr.zones[0].attr;
      const key = Math.max(Math.min(127, a.min), Math.min(Math.min(127, a.max), Math.min(127, a.center)));
      lines.push(`${e.path}\t${pi}\t${key}\t1.0\t${a.vol > 0 ? 1 : 0}`);
    }
  }
  writeFileSync(manifest, lines.map(l => {
    const [p, pi, k, v] = l.split('\t');
    return `${p}\t${pi}\t${k}\t${v}`;
  }).join('\n') + '\n');
  const out = execFileSync(bin, [manifest], { encoding: 'utf8' });
  const res = [];
  for (const line of out.trim().split('\n')) {
    const m = line.match(/^RES (\S+) (\d+) (\d+) (-?\d+) (\d+) (\S+)$/);
    if (m) res.push({ path: m[1], preset: +m[2], key: +m[3], noteon: +m[4], voices: +m[5], peak: +m[6] });
  }
  assert.equal(res.length, lines.length, 'tsf produced a result line per manifest entry');
  let audible = 0, expectedAudible = 0;
  const expect = new Map(lines.map(l => {
    const [p, pi, , , aud] = l.split('\t');
    return [`${p}:${pi}`, aud === '1'];
  }));
  for (const r of res) {
    assert.equal(r.noteon, 1, `tsf note_on ok: ${r.path} preset ${r.preset}`);
    assert.ok(r.voices >= 1, `tsf voice active: ${r.path} preset ${r.preset}`);
    const wantAudible = expect.get(`${r.path}:${r.preset}`);
    assert.notEqual(wantAudible, undefined, `tsf result matches a manifest entry: ${r.path} preset ${r.preset}`);
    if (wantAudible) {
      expectedAudible++;
      assert.ok(r.peak > 0, `tsf audible render: ${r.path} preset ${r.preset} (peak=${r.peak})`);
      audible++;
    }
  }
  console.log(`Test 4 PASS: TinySoundFont loaded ${exported.length} SF2s, played ` +
    `${res.length} notes, ${audible}/${expectedAudible} expected-audible presets all produced sound`);
  assert.equal(audible, expectedAudible, 'every expected-audible preset produced sound');

  // ---------- wrap up ----------
  const dt = (performance.now() - t0) / 1000;
  if (!process.env.KEEP) rmSync(tmp, { recursive: true, force: true });
  else console.log(`\n(KEEP=1 — exported SF2s kept in ${tmp})`);
  console.log(`\nALL TESTS PASS (${dt.toFixed(1)}s)`);
}

main();
