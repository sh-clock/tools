// sf2Export.js — Convert a PlayStation VAB sample bank to a SoundFont 2 (.sf2) file.
//
// Part of the KDT player (Task 2-b). Pure ES module, no dependencies, browser + Node.
//
// VERIFICATION BASIS (do not "fix" without re-verifying):
//  - VAB layout per tools/WORKLOG.md "FORMAT SPECS FOR EXPORT MODULES" (verified against
//    real SH1 files): VabHdr 32B, ProgAtr[128] @0x20 (16B each), VagAtr[ps*16] @0x820
//    (32B each, 16 tones per program; the commonly quoted "VagAtr[256]" is the ps == 16
//    case), vag size table u16[vs] @ (0x820 + ps*0x200), VB @ (0xA20 + ps*0x200).
//  - ADPCM decode + ADSR rate table: VERBATIM semantics of js/core/spu.js
//    (swanstation port; that engine is sample-for-sample verified against the C harness).
//  - SF2 structure: verified empirically against a real SoundFont
//    (VintageDreamsWaves-v2.sf2 from the FluidSynth repository, 314,640 bytes) and
//    cross-checked against three independent implementations: fluidsynth
//    (fluid_sffile.c / fluid_gen.c / fluid_voice.c), TinySoundFont (tsf.h) and
//    sf2utils. Key verified facts:
//      * pdta record sizes: phdr=38, pbag=4, pmod=10, pgen=4, inst=22, ibag=4, imod=10,
//        igen=4, shdr=46. pmod/imod records are 10 BYTES: five uint16 fields
//        (sfModulator, sfModDestOper, sfModAmount s16, sfModAmtSrcOper, sfModTransOper)
//        — the real file's pmod and imod chunks are exactly 10 bytes (one terminal
//        record each), which settles the 10-vs-12 byte question empirically.
//      * Terminal records (matching the real file and required by fluidsynth's
//        zone-count arithmetic): phdr 'EOP' with bagNdx == number of REAL pbag records
//        (fluidsynth derives the last preset's zone count from the terminal bag index
//        and requires pbagCount == zones + 1); pbag terminal (genNdx = number of real
//        pgen records, modNdx = 0); pmod/imod single all-zero record; pgen/igen
//        terminal (0, 0); inst 'EOI' with bagNdx = number of real ibag records; shdr
//        'EOS' all zeros.
//      * Generator operators (SF2 2.04 §8.1.3, per fluid_gen.c and tsf.h):
//        pan=17, attackVolEnv=34, holdVolEnv=35, decayVolEnv=36, sustainVolEnv=37,
//        releaseVolEnv=38, instrument=41, keyRange=43, velRange=44,
//        initialAttenuation=48, fineTune=52, sampleID=53, sampleModes=54,
//        overridingRootKey=58.
//        (NOTE: the task description's generator numbers contained typos —
//        "43 sampleID", "58 keyRange", "34 initialAttenuation", "33 releaseVolEnv",
//        "53 sampleModes", "51 overridingRootKey" are all wrong; the numbers above are
//        what every real SF2 file and every parser uses, confirmed by four sources.)
//      * shdr: dwEnd is ONE PAST the last sample (fluidsynth: `source_end = end - 1;
//        /* marks last sample, contrary to SF spec */`); dwStartLoop = first loop
//        sample; dwEndLoop = one past the last loop sample (tsf: `loop_end -= 1`,
//        `end += 1` when loading — both exclusive/inclusive conventions flipped).
//      * Every sample's data must be followed by >= 46 zero samples (SF2 spec §3,
//        EMU8000 interpolation guard); the guard zeros are NOT counted in dwEnd.
//      * Spec loop rules: startLoop >= start + 7, startLoop + 7 <= endLoop <= end - 7.
//        We enforce the stricter endLoop <= end - 8 (task spec).
//      * Pitch: overridingRootKey REPLACES the sample's root key, and the shdr
//        sPitchCorrection sign is applied inconsistently across players (fluidsynth
//        subtracts it from the root, tsf adds it to the fine tune). To stay
//        player-unambiguous we always write sPitchCorrection = 0 and express the VAG
//        fine-tune with the per-zone fineTune generator (positive = higher pitch in
//        every player).
//
// MAPPING (VAB -> SF2):
//  - One SF2 preset (bank 0, preset = program number) per VAB program that has at
//    least one usable tone; one SF2 instrument per such program (SF2 presets are
//    1:1 with instruments here); one instrument zone per tone.
//  - A tone is usable when vag != 0, 1 <= vag <= vs and its key range is
//    playable (min <= max after clamping both to 0..127). Tones referencing
//    EMPTY VAGs are ALIASED to the next non-empty VAG: on hardware the start
//    address is the cumulative sum of the size table, so an empty VAG n starts
//    exactly where VAG n+1 starts — the voice plays the following VAG's ADPCM
//    data (with ITS loop flags, which live in the data blocks). The alias
//    reproduces this exactly for size-0 VAGs: the zone points at the aliased
//    VAG's sample while keeping the tone's own center/shift/ADSR.
//    A VAG with size == 1 (8 bytes) is ALSO treated as empty (aliased): its
//    hardware start sits 8 bytes before the next VAG, permanently misaligning
//    the 16-byte ADPCM block grid — inexpressible in SF2 (documented
//    approximation; no such VAG exists in the SH1 corpus). If every VAG from
//    the referenced one to the last is empty, hardware plays past the VAB body
//    (other SPU RAM) — not expressible; the tone is skipped (documented).
//  - Multiple tones may reference the same VAG; each VAG is decoded once and all
//    zones share one shdr sample. The first referencing tone (program/tone order)
//    donates its center note as the sample's originalPitch; tones with a different
//    center emit overridingRootKey; every tone's fine tune (VagAtr.shift, 1/128
//    semitone units) is emitted as the fineTune generator.
//
// SAMPLE DECODING (SPU-exact):
//  - Blocks of 16 bytes: [shift_filter, flags, 14 data bytes] -> 28 samples.
//    shift = low nibble (values 13..15 clamped to 9), filter = (byte>>4)&7 clamped to
//    4, filter coefficients pos [0,60,115,98,122] / neg [0,0,-52,-55,-60], history
//    carried across blocks (zeroed at keyOn), sample = s16(nibble<<12)>>shift +
//    (h1*pos)>>6 + (h2*neg)>>6, clamped to int16.
//  - Flag scanning follows the hardware voice state machine (spu.js _sampleVoice):
//    the FIRST block with the loop_end flag (bit 0) ends playback of that VAG; if
//    that block also has the loop_repeat flag (bit 1) the voice jumps to the repeat
//    address (set by the MOST RECENT loop_start flag, bit 2, at or before that
//    block) and keeps playing, otherwise the voice is force-killed (silence) at the
//    end of that block. A loop_repeat flag on a block without loop_end has no
//    effect. Data after the first loop_end block is unreachable on hardware and is
//    NOT exported.
//  - Looping VAG -> sampleModes 1 (loop continuous), startLoop = loop start block's
//    sample index, endLoop = one past the loop end block. One-shot VAG (loop_end
//    without loop_repeat) -> sampleModes 0, sample end at the end of the loop_end
//    block. SF2 cannot express the SPU's "forceOff" (kill the envelope while the
//    key is held); SF2 turns the voice off when the playhead passes dwEnd, which is
//    the closest equivalent (documented approximation). A VAG with no loop_end flag
//    decodes for its full table size with no loop (on hardware the voice would run
//    into the next VAG's data — not expressible in SF2, documented).
//  - endLoop is clamped to end - 8 whenever it would violate the SF2 rule
//    endLoop <= end - 7 (per task spec). Because VAG loop_end blocks are always the
//    last block in the SH1 files, this trims up to 8 samples (~0.18 ms) from the
//    tail of every loop cycle. (The alternative — extending dwEnd 8 samples into
//    the zero padding — would preserve the loop exactly but breaks the
//    "smpl size == sum(len + 46) * 2" invariant, so the clamp was chosen.)
//    Non-looping samples get structurally valid, player-ignored loop points
//    (start + 8 .. end - 8) so that no player logs "invalid loop sanitized"
//    warnings (fluidsynth treats loopStart == 0 or < start as invalid).
//
// ENVELOPE CONVERSION (task-specified formulas; approximations documented inline):
//  - attack: linear approximation of the SPU attack ramp, rate = AR (raw 0..127,
//    NOT <<2): durSamples = ceil(32767 / step) * ticks; timecents =
//    round(1200 * log2(dur / 44100)). Exponential attacks (AExp) are approximated
//    by the linear ramp.
//  - decay: linear approximation, rate = (DR << 2), from 0x7FFF down to the sustain
//    level, level = min((SL + 1) * 0x800, 0x7FFF); durSamples =
//    ceil((32767 - level) / |step|) * ticks. (The SPU decay is exponential in
//    amplitude; the amplitude-linear formula is the task specification.)
//  - sustain: SF2 sustainVolEnv is the ATTENUATION at the sustain level, in
//    centibels: round(200 * log10(32767 / level)), clamped to [0, 1440].
//    If the SPU sustain direction is INCREASING (SDir = 0) the envelope rises during
//    sustain, which SF2 cannot express: sustainVolEnv = 0 (full level) and
//    decayVolEnv = -12000 (instant decay), i.e. the envelope jumps to full level
//    after the attack and holds (documented approximation). For SDir = 1 (decreasing
//    — the only direction in the SH1 files) SF2 holds the level statically while the
//    SPU keeps fading at the sustain rate SR (also documented).
//  - release: rate = (RR << 2); durSamples = ceil(32768 / |step|) * ticks using the
//    DECREASING side of the rate table; timecents = round(1200 * log2(dur / 44100)).
//    Exact for linear releases (RExp = 0); exponential releases (RExp = 1) are
//    approximated by the same linear ramp.
//  - All timecents are clamped to the SF2-legal range [-12000, 8000]; SPU releases
//    longer than SF2's maximum (e.g. RR = 31 -> ~27 h) are clamped to 8000 tc (~101 s).
//  - holdVolEnv is never emitted: the SF2 default (-12000 = zero hold) already means
//    "no hold", matching the SPU which has no hold phase. (Writing the literal
//    value 0 would mean a 1-second hold.)
//  - initialAttenuation from VagAtr.vol × ProgAtr.mvol × VabHdr.mvol (the driver
//    multiplies all three into every note's volume: smf_io.c volume_calc/key_on
//    l_vol = (vab mvol × seq vol × express × CC7) >> 14 × prog mvol × tone vol >> 14).
//    Each factor contributes volToAttenuation(v) = round(200*log10(127/v)) cB
//    (v <= 0 → 1440 cB silence, v >= 127 → 0 cB). mvol > 127 (e.g. 143, some
//    programs) would need negative attenuation, which SF2 players clamp to 0 —
//    clamped (documented ~1 dB loss). The sequence volume (SdSeqSetVol 39/127
//    steady state) is NOT baked: it belongs to the player/adapter, not the bank.
//    Known approximation vs the driver's exact integer math: for SMALL factors
//    (≲5) the driver's >>14 truncation can reach silence or diverge by up to
//    ~6 dB (e.g. mvol=3 × mvol=3 × vol=29 is −6.08 dB here); the smallest
//    factor in the SH1 corpus is prog mvol=47, so on shipped banks the worst
//    error is the +1.03 dB on the three mvol=143>127 zones noted above.
//  - pan: the driver computes pan = VabHdr.mpan + ProgAtr.mpan + VagAtr.pan +
//    CC10 − 0xC0 (clamped 0..0x7F; libsd volume_calc). The static part
//    (CC10 = 64) is baked into the SF2 pan generator: (static − 64) × 500/63,
//    clamped ±500. Runtime CC10 events still apply in the player. VagAtr key
//    panning (mp.key_pan_22, the "wide" mode) is not modeled.
//  - VagAtr.mode bit 2 (per-voice SPU reverb send) is not mapped; SF2
//    reverbEffectsSend is not emitted (documented limitation).

const SPU_RATE = 44100;

// ---- ADPCM decode constants (VERBATIM from js/core/spu.js / swanstation) ----
const FILTER_TABLE_POS = [0, 60, 115, 98, 122];
const FILTER_TABLE_NEG = [0, 0, -52, -55, -60];

// ---- ADSR rate table (VERBATIM from js/core/spu.js adsrTable, swanstation
//      ComputeADSRTableEntries). ADSR_TABLE[d][rate] = { ticks, step } with d = 0
//      increasing / d = 1 decreasing. rate < 48: one step per sample;
//      rate >= 48: a step of magnitude (7|8 - (rate & 3)) every
//      1 << ((rate >> 2) - 11) samples. NOTE: rate 0 is the FASTEST rate and
//      rate 127 the slowest (verified against the byte-identical engine). ----
const ADSR_TABLE = (() => {
  const t = new Array(2);
  for (let d = 0; d < 2; d++) {
    t[d] = new Array(128);
    for (let rate = 0; rate < 128; rate++) {
      if (rate < 48) {
        t[d][rate] = { ticks: 1 };
        if (d !== 0)
          t[d][rate].step = ((-8 + (rate & 3)) << (11 - (rate >> 2))) | 0;
        else
          t[d][rate].step = (7 - (rate & 3)) << (11 - (rate >> 2));
      } else {
        t[d][rate] = { ticks: 1 << ((rate >> 2) - 11) };
        if (d !== 0)
          t[d][rate].step = -8 + (rate & 3);
        else
          t[d][rate].step = 7 - (rate & 3);
      }
    }
  }
  return t;
})();

function clamp16(v) { return v < -0x8000 ? -0x8000 : (v > 0x7FFF ? 0x7FFF : v); }

// ---- SF2 generator operators (verified; see header comment) ----
const GEN = {
  PAN: 17,
  ATTACK_VOLENV: 34,
  DECAY_VOLENV: 36,
  SUSTAIN_VOLENV: 37,
  RELEASE_VOLENV: 38,
  INSTRUMENT: 41,
  KEY_RANGE: 43,
  VEL_RANGE: 44,
  INITIAL_ATTENUATION: 48,
  FINE_TUNE: 52,
  SAMPLE_ID: 53,
  SAMPLE_MODES: 54,
  OVERRIDING_ROOT_KEY: 58,
};

// SF2-legal generator ranges (fluid_gen.c / SF2 2.04 §8.1.3).
const TC_MIN = -12000, TC_MAX = 8000;       // attack/decay/release timecents
const SUSTAIN_MAX = 1440;                    // sustainVolEnv centibels
const ATTEN_MAX = 1440;                      // initialAttenuation centibels
const PAN_LIMIT = 500;
const FINE_TUNE_LIMIT = 99;                  // cents

const SF2_GUARD_ZEROS = 46;   // zero samples required after every sample's data
const LOOP_END_MARGIN = 8;    // endLoop <= end - 8 (spec rule is end - 7)

// =====================================================================
// VAB parsing
// =====================================================================

function parseVab(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 0x20)
    throw new Error('exportSf2: input must be a Uint8Array holding a .VAB file');
  if (bytes.length < 0x20 + 128 * 16)
    throw new Error('exportSf2: VAB truncated (ProgAtr region)');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const form = dv.getUint32(0, true);
  if (form !== 0x56414270) // 'pBAV' little-endian
    throw new Error(`exportSf2: bad VAB form magic 0x${form.toString(16)}`);
  const ps = dv.getUint16(18, true);   // programs
  const vs = dv.getUint16(22, true);   // VAGs
  const mvol = dv.getUint8(0x18);      // VAB master volume (offset named mvol_18 in libsd)
  if (ps > 128) throw new Error(`exportSf2: ps=${ps} out of range`);
  if (vs > 256) throw new Error(`exportSf2: vs=${vs} out of range`);

  const progAtr = new Array(ps);
  for (let p = 0; p < ps; p++) {
    const o = 0x20 + p * 16;
    progAtr[p] = {
      tones: dv.getUint8(o),           // number of tones (0..16 usable)
      mvol: dv.getUint8(o + 1),
      mpan: dv.getUint8(o + 4),
    };
  }
  const vabMpan = dv.getUint8(0x19);   // VabHdr.pan (offset named mpan_1B in libsd)

  const numVagAtr = ps * 16;
  const vagTableOff = 0x820 + ps * 0x200;
  const vbOff = 0xA20 + ps * 0x200;
  if (bytes.length < vagTableOff + 2 * vs)
    throw new Error('exportSf2: VAB truncated (vag size table)');
  if (bytes.length < vbOff)
    throw new Error('exportSf2: VAB truncated (VB region)');

  const vagAtr = new Array(numVagAtr);
  for (let i = 0; i < numVagAtr; i++) {
    const o = 0x820 + i * 32;
    vagAtr[i] = {
      mode: dv.getUint8(o + 1),
      vol: dv.getUint8(o + 2),
      pan: dv.getUint8(o + 3),
      center: dv.getUint8(o + 4),
      shift: dv.getUint8(o + 5),
      min: dv.getUint8(o + 6),
      max: dv.getUint8(o + 7),
      adsr1: dv.getUint16(o + 16, true),
      adsr2: dv.getUint16(o + 18, true),
      vag: dv.getInt16(o + 22, true),
    };
  }

  const sizes = new Array(vs);            // sizes in 8-byte units
  const vagOffsets = new Array(vs + 1);   // byte offset of VAG n (1-based) in VB
  vagOffsets[0] = 0;
  for (let i = 0; i < vs; i++) {
    sizes[i] = dv.getUint16(vagTableOff + i * 2, true);
    vagOffsets[i + 1] = vagOffsets[i] + sizes[i] * 8;
  }

  return { ps, vs, mvol, mpan: vabMpan, progAtr, vagAtr, sizes, vagOffsets, vbOff, bytes };
}

// =====================================================================
// VAG ADPCM decoding (VERBATIM spu.js semantics + hardware loop state machine)
// =====================================================================

// Decode VAG n (1-based). Returns { pcm, loop } with loop = null for one-shot or
// no-loop samples and { start, end } (sample indices, end exclusive) for loops.
// Only the hardware-reachable region is decoded: playback of a VAG ends at the
// end of the first loop_end block (jump for loops, forceOff for one-shots), so
// any data after that block is unreachable and not exported.
function decodeVag(vab, n) {
  const offset = vab.vbOff + vab.vagOffsets[n - 1];
  const size = vab.sizes[n - 1] * 8;
  const totalBlocks = size >> 4; // 16 bytes per block
  if (totalBlocks <= 0) return null;

  const bytes = vab.bytes;
  const maxBlocks = Math.min(totalBlocks, (bytes.length - offset) >> 4);
  if (maxBlocks <= 0) return null;

  const pcm = new Int16Array(maxBlocks * 28);
  let last0 = 0, last1 = 0;   // adpcm history (zeroed at keyOn, like the SPU)
  let loopStartBlock = -1;    // most recent loop_start block (repeat address)
  let loopEndBlock = -1;      // first loop_end block
  let loopRepeat = false;     // loop_repeat flag ON that loop_end block
  let blocks = 0;             // blocks actually decoded (playable region)

  for (let b = 0; b < maxBlocks; b++) {
    const base = offset + b * 16;
    const shiftFilter = bytes[base];
    const flags = bytes[base + 1];
    if (flags & 0x04) loopStartBlock = b; // spu.js: reg_repeat_address = current_address
    if (flags & 0x01) { loopEndBlock = b; loopRepeat = (flags & 0x02) !== 0; }

    // --- decode one block (VERBATIM spu.js _decodeBlock) ---
    let shift = shiftFilter & 0x0F;
    if (shift > 12) shift = 9;
    let filterIndex = (shiftFilter >> 4) & 0x07;
    if (filterIndex > 4) filterIndex = 4;
    const filterPos = FILTER_TABLE_POS[filterIndex];
    const filterNeg = FILTER_TABLE_NEG[filterIndex];
    const out = b * 28;
    for (let i = 0; i < 28; i++) {
      const nib = (bytes[base + 2 + (i >> 1)] >> ((i & 1) * 4)) & 0x0F;
      let sample = (((nib << 12) << 16) >> 16) >> shift; // s16(nibble << 12) >> shift
      sample += (last0 * filterPos) >> 6;
      sample += (last1 * filterNeg) >> 6;
      last1 = last0;
      last0 = clamp16(sample) | 0;
      pcm[out + i] = last0;
    }
    blocks = b + 1;
    if (flags & 0x01) break; // playback ends at the end of this block
  }

  const length = blocks * 28;
  let loop = null;
  if (loopEndBlock >= 0 && loopRepeat) {
    // Infinite loop [loopStartBlock .. loopEndBlock]. If no loop_start flag was
    // ever seen the SPU jumps to SPU RAM address 0; the closest sane SF2 mapping
    // is looping from the sample start (does not occur in the SH1 files).
    const startBlock = loopStartBlock >= 0 ? loopStartBlock : 0;
    if (loopEndBlock >= startBlock)
      loop = { start: startBlock * 28, end: length };
  }
  return { pcm: length === pcm.length ? pcm : pcm.subarray(0, length), loop };
}

// =====================================================================
// SPU ADSR -> SF2 envelope conversion (task formulas; see header)
// =====================================================================

function adsrFields(adsr1, adsr2) {
  return {
    SL: adsr1 & 0xF, DR: (adsr1 >> 4) & 0xF, AR: (adsr1 >> 8) & 0x7F,
    RR: adsr2 & 0x1F, SDir: (adsr2 >> 14) & 1,
  };
}

// Duration in samples for a linear envelope phase covering `range` units at `rate`.
function linearPhaseSamples(range, decreasing, rate) {
  const { step, ticks } = ADSR_TABLE[decreasing][rate];
  const mag = Math.abs(step);
  if (mag === 0) return Infinity; // unreachable for the table's rates
  return Math.ceil(range / mag) * ticks;
}

function samplesToTimecents(samples) {
  if (!(samples > 0)) return TC_MIN;
  return Math.round(1200 * Math.log2(samples / SPU_RATE));
}

function clampTc(tc) { return tc < TC_MIN ? TC_MIN : (tc > TC_MAX ? TC_MAX : tc); }

// Convert one VagAtr's raw ADSR registers into SF2 volume envelope generators.
// Exported for tests.
export function adsrToVolumeEnv(adsr1, adsr2) {
  const f = adsrFields(adsr1, adsr2);

  // Attack: linear ramp 0 -> 32767 at rate AR (raw; increasing table).
  const attack = clampTc(samplesToTimecents(linearPhaseSamples(32767, 0, f.AR)));

  // Sustain level; the SF2 sustain generator is attenuation in centibels.
  let level = (f.SL + 1) * 0x800;
  if (level > 0x7FFF) level = 0x7FFF;
  const sustain = Math.min(SUSTAIN_MAX, Math.max(0,
    Math.round(200 * Math.log10(32767 / level))));

  let decay;
  if (f.SDir === 0) {
    // Increasing sustain (envelope rises during sustain): SF2 cannot express it.
    // Hold the FULL level (sustainVolEnv = 0) with an instant decay.
    decay = TC_MIN;
  } else {
    // Linear approx of the (exponential) decay from 0x7FFF to the sustain level
    // at rate (DR << 2) (the rate the SPU uses for the decay phase).
    decay = clampTc(samplesToTimecents(linearPhaseSamples(32767 - level, 1, f.DR << 2)));
  }

  // Release: linear ramp 0x7FFF -> 0 at rate (RR << 2) (the SPU release rate).
  const release = clampTc(samplesToTimecents(linearPhaseSamples(32768, 1, f.RR << 2)));

  return { attack, decay, sustain, release };
}

function volToAttenuation(vol) {
  if (vol <= 0) return ATTEN_MAX; // silence
  if (vol >= 127) return 0;
  const cb = Math.round(200 * Math.log10(127 / vol));
  return cb > ATTEN_MAX ? ATTEN_MAX : cb;
}

// Per-zone attenuation = tone volume × program volume × VAB master volume
// (the driver multiplies all three: l_vol = mvol_18 × master_538 × express ×
// mvol_3) × pvol_10; then × tvol_11 >> 14 — smf_io.c volume_calc/key_on).
// volToAttenuation handles all edge cases uniformly: 0 (or less) = silence
// (1440 cB, matching the hardware: a muted program/volume multiplies to 0),
// >= 127 = unity. mvol > 127 would need negative attenuation — clamped to 0.
function zoneAttenuation(vabMvol, progMvol, toneVol) {
  const a = volToAttenuation(toneVol)
    + volToAttenuation(progMvol)
    + volToAttenuation(vabMvol);
  return Math.max(0, Math.min(ATTEN_MAX, a));
}

// Static pan (CC10 = 64) per the driver: vab_mpan + prog_mpan + vag_pan − 0x80,
// clamped to the driver's 0..0x7F pan range (libsd volume_calc).
function zonePanCents(vabMpan, progMpan, vagPan) {
  let pan = vabMpan + progMpan + vagPan - 0x80;
  if (pan < 0) pan = 0;
  if (pan > 0x7F) pan = 0x7F;
  return panToSf2(pan);
}

function panToSf2(pan) {
  const v = Math.round((pan - 64) * 500 / 63);
  return v < -PAN_LIMIT ? -PAN_LIMIT : (v > PAN_LIMIT ? PAN_LIMIT : v);
}

function shiftToFineTuneCents(shift) {
  // VagAtr.shift: root fine-tune in 1/128-semitone units (0.78125 cents each).
  const c = Math.round(shift * 100 / 128);
  return c < -FINE_TUNE_LIMIT ? -FINE_TUNE_LIMIT : (c > FINE_TUNE_LIMIT ? FINE_TUNE_LIMIT : c);
}

// =====================================================================
// SF2 building
// =====================================================================

// Fixed 20-byte name field: printable ASCII, NUL-padded (truncated to 19 chars).
function nameBytes(name, len) {
  const out = new Uint8Array(len);
  const s = String(name);
  const n = Math.min(len - 1, s.length);
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    out[i] = (c >= 32 && c < 127) ? c : 0x5F;
  }
  return out;
}

// Growable byte buffer with little-endian helpers.
class Writer {
  constructor() {
    this.buf = new Uint8Array(4096);
    this.view = new DataView(this.buf.buffer);
    this.len = 0;
  }
  _ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
    this.view = new DataView(nb.buffer);
  }
  u8(v) { this._ensure(1); this.buf[this.len++] = v & 0xFF; return this; }
  u16(v) { this._ensure(2); this.view.setUint16(this.len, v & 0xFFFF, true); this.len += 2; return this; }
  i16(v) { this._ensure(2); this.view.setInt16(this.len, v | 0, true); this.len += 2; return this; }
  u32(v) { this._ensure(4); this.view.setUint32(this.len, v >>> 0, true); this.len += 4; return this; }
  fourcc(s) { this._ensure(4); for (let i = 0; i < 4; i++) this.buf[this.len + i] = s.charCodeAt(i); this.len += 4; return this; }
  bytes(b) { this._ensure(b.length); this.buf.set(b, this.len); this.len += b.length; return this; }
  zeros(n) { this._ensure(n); this.buf.fill(0, this.len, this.len + n); this.len += n; return this; }
  pcm16(samples) { // 16-bit signed PCM, little-endian
    this._ensure(samples.length * 2);
    for (let i = 0; i < samples.length; i++)
      this.view.setInt16(this.len + i * 2, samples[i], true);
    this.len += samples.length * 2;
    return this;
  }
  finish() { return this.buf.subarray(0, this.len); }
}

// RIFF sub-chunk: fourcc id + u32 size + payload (payload size must stay even).
function writeChunk(w, id, payloadFn) {
  w.fourcc(id);
  const sizePos = w.len;
  w.u32(0);
  const start = w.len;
  payloadFn(w);
  w.view.setUint32(sizePos, w.len - start, true);
}

// ASCII payload for INFO chunks: NUL-terminated, padded to an even byte count.
function zstr(name) {
  const s = String(name);
  const out = [];
  for (let i = 0; i < s.length && out.length < 1022; i++) {
    const c = s.charCodeAt(i);
    out.push((c >= 32 && c < 127) ? c : 0x5F);
  }
  out.push(0);
  if (out.length & 1) out.push(0);
  return new Uint8Array(out);
}

/**
 * Convert a PlayStation VAB sample bank to a SoundFont 2 file.
 *
 * @param {Uint8Array} vabBytes raw contents of a .VAB file
 * @param {object} [options]
 * @param {string}  [options.name='VAB'] bank name for the INAM info chunk
 * @param {boolean} [options.includeUnusedPrograms=false]
 *   false (default): emit a preset only for programs with at least one USABLE tone
 *   (a tone whose VAG exists and has data). true: also emit (silent, zero-zone)
 *   presets for programs that reference VAGs (vag != 0) but have no usable sample.
 * @returns {Uint8Array} .sf2 file contents
 */
export function exportSf2(vabBytes, options = {}) {
  const bankName = options.name != null ? String(options.name) : 'VAB';
  const includeUnused = !!options.includeUnusedPrograms;
  const vab = parseVab(vabBytes);

  // ---- Pass 1: collect zones per program; decode each referenced VAG once ----
  const sampleByVag = new Map();  // vag number -> sample index
  const samples = [];             // { name, pcm, loop }
  // programs[p] = { zones: [{ tone, attr, sampleIndex }], referencesVag: boolean }
  const programs = new Array(vab.ps);

  for (let p = 0; p < vab.ps; p++) {
    const tones = Math.min(vab.progAtr[p].tones, 16); // 16 VagAtr slots per program
    const zones = [];
    let referencesVag = false;
    for (let t = 0; t < tones; t++) {
      const attr = vab.vagAtr[p * 16 + t];
      if (attr.vag === 0) continue;
      referencesVag = true;
      if (attr.vag < 1 || attr.vag > vab.vs) continue;  // dangling VAG number
      const lo = Math.min(127, attr.min), hi = Math.min(127, attr.max);
      if (lo > hi) continue;                             // unplayable on hardware

      // Empty-VAG aliasing (hardware semantics, see header comment): the start
      // address of an empty VAG equals the next VAG's start address.
      let vag = attr.vag;
      while (vag <= vab.vs && vab.sizes[vag - 1] < 2) vag++;
      if (vag > vab.vs) continue;    // empty through the end: post-VAB RAM (skip)

      let sIdx = sampleByVag.get(vag);
      if (sIdx === undefined) {
        const dec = decodeVag(vab, vag);
        if (!dec || dec.pcm.length === 0) continue;      // unusable data
        sIdx = samples.length;
        sampleByVag.set(vag, sIdx);
        samples.push({ name: `VAG ${vag}`, pcm: dec.pcm, loop: dec.loop });
      }
      zones.push({ attr, sampleIndex: sIdx });
    }
    programs[p] = { zones, referencesVag };
  }

  // Preset/instrument list. With includeUnusedPrograms, programs that merely
  // reference VAGs but have no usable sample still get a (silent, zero-zone)
  // instrument so the program stays selectable.
  const selected = [];
  for (let p = 0; p < vab.ps; p++) {
    const pr = programs[p];
    if (pr.zones.length > 0 || (includeUnused && pr.referencesVag))
      selected.push(p);
  }

  // Root key donor per sample: the first zone (program/tone order) referencing it.
  const sampleRoot = new Array(samples.length).fill(-1);
  for (const p of selected) {
    for (const z of programs[p].zones) {
      if (sampleRoot[z.sampleIndex] < 0)
        sampleRoot[z.sampleIndex] = Math.min(127, z.attr.center);
    }
  }

  // ---- Pass 2: build the pdta record tables ----
  const phdr = new Writer();   // 38-byte records
  const pbag = new Writer();   // 4-byte records
  const pmod = new Writer();   // 10-byte records (single terminal only)
  const pgen = new Writer();   // 4-byte records
  const inst = new Writer();   // 22-byte records
  const ibag = new Writer();   // 4-byte records
  const imod = new Writer();   // 10-byte records (single terminal only)
  const igen = new Writer();   // 4-byte records
  const shdr = new Writer();   // 46-byte records

  let pbagCount = 0, pgenCount = 0; // real (non-terminal) record counts
  let ibagCount = 0, igenCount = 0; // real (non-terminal) record counts

  // shdr sample records. Packing: data + 46 guard zeros per sample, contiguous.
  // dwEnd excludes the guard zeros; loop points are absolute sample indices.
  let smplWords = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const start = smplWords;
    const end = start + s.pcm.length;
    let startLoop, endLoop;
    if (s.loop) {
      startLoop = start + s.loop.start;
      endLoop = start + s.loop.end;
      // Spec rule endLoop <= end - 7 (enforced as end - 8): trims up to 8 samples
      // from the loop tail when the loop reaches the sample end (the common case:
      // VAG loop_end blocks are always the final block). Documented tradeoff.
      if (endLoop > end - LOOP_END_MARGIN) endLoop = end - LOOP_END_MARGIN;
      if (endLoop < startLoop + LOOP_END_MARGIN)
        endLoop = Math.min(end - LOOP_END_MARGIN, startLoop + LOOP_END_MARGIN);
    } else {
      // No loop: loop points are ignored by players; keep them structurally valid
      // (inside [start+8, end-8]) so players log no "invalid loop" warnings.
      startLoop = start + LOOP_END_MARGIN;
      endLoop = end - LOOP_END_MARGIN;
    }
    shdr.bytes(nameBytes(s.name, 20));
    shdr.u32(start); shdr.u32(end); shdr.u32(startLoop); shdr.u32(endLoop);
    shdr.u32(SPU_RATE);
    shdr.u8(sampleRoot[i]); // originalPitch (0..127)
    shdr.u8(0);             // pitchCorrection: always 0 (see header: sign is
                            // player-dependent; fine tune goes to the fineTune gen)
    shdr.u16(0);            // sample link
    shdr.u16(1);            // sample type: mono
    smplWords += s.pcm.length + SF2_GUARD_ZEROS;
  }
  // shdr terminal record 'EOS' (all zeros, matching real files).
  shdr.bytes(nameBytes('EOS', 20));
  shdr.u32(0); shdr.u32(0); shdr.u32(0); shdr.u32(0); shdr.u32(0);
  shdr.u8(0); shdr.u8(0); shdr.u16(0); shdr.u16(0);

  // Presets + instruments (1:1 with programs).
  for (const p of selected) {
    const pr = programs[p];
    const presetName = `Prog ${p}`;
    const instIndex = inst.len / 22;

    // phdr record
    phdr.bytes(nameBytes(presetName, 20));
    phdr.u16(p);       // preset number = VAB program number
    phdr.u16(0);       // bank 0
    phdr.u16(pbagCount);
    phdr.u32(0); phdr.u32(0); phdr.u32(0); // library / genre / morphology

    // One preset zone: pgen [instrument -> instIndex].
    pbag.u16(pgenCount); pbag.u16(0); pbagCount++;
    pgen.u16(GEN.INSTRUMENT); pgen.i16(instIndex); pgenCount++;

    // inst record
    inst.bytes(nameBytes(presetName, 20));
    inst.u16(ibagCount);

    // One instrument zone per tone.
    for (const z of pr.zones) {
      const attr = z.attr;
      const s = samples[z.sampleIndex];
      const env = adsrToVolumeEnv(attr.adsr1, attr.adsr2);
      const lo = Math.min(127, attr.min), hi = Math.min(127, attr.max);
      const cents = shiftToFineTuneCents(attr.shift);
      const center = Math.min(127, attr.center);

      ibag.u16(igenCount); ibag.u16(0); ibagCount++;
      // Generator order per SF2 2.04 §8.1.2: keyRange first, velRange next,
      // sampleID last.
      igen.u16(GEN.KEY_RANGE); igen.i16(lo | (hi << 8)); igenCount++;
      igen.u16(GEN.VEL_RANGE); igen.i16(0 | (127 << 8)); igenCount++;
      if (cents !== 0) { igen.u16(GEN.FINE_TUNE); igen.i16(cents); igenCount++; }
      if (center !== sampleRoot[z.sampleIndex]) {
        igen.u16(GEN.OVERRIDING_ROOT_KEY); igen.i16(center); igenCount++;
      }
      igen.u16(GEN.PAN); igen.i16(zonePanCents(vab.mpan, vab.progAtr[p].mpan, attr.pan)); igenCount++;
      igen.u16(GEN.INITIAL_ATTENUATION);
      igen.i16(zoneAttenuation(vab.mvol, vab.progAtr[p].mvol, attr.vol)); igenCount++;
      igen.u16(GEN.ATTACK_VOLENV); igen.i16(env.attack); igenCount++;
      igen.u16(GEN.DECAY_VOLENV); igen.i16(env.decay); igenCount++;
      igen.u16(GEN.SUSTAIN_VOLENV); igen.i16(env.sustain); igenCount++;
      igen.u16(GEN.RELEASE_VOLENV); igen.i16(env.release); igenCount++;
      if (s.loop) { igen.u16(GEN.SAMPLE_MODES); igen.i16(1); igenCount++; }
      igen.u16(GEN.SAMPLE_ID); igen.i16(z.sampleIndex); igenCount++;
    }
  }

  // ---- Terminal records (conventions verified against a real SF2 + fluidsynth) ----
  // phdr 'EOP': bag index = number of REAL pbag records (fluidsynth derives the
  // last preset's zone count from this value; pbag must hold exactly that + 1).
  phdr.bytes(nameBytes('EOP', 20));
  phdr.u16(0); phdr.u16(0); phdr.u16(pbagCount);
  phdr.u32(0); phdr.u32(0); phdr.u32(0);

  // pbag terminal: genNdx = number of real pgen records, modNdx = 0.
  pbag.u16(pgenCount); pbag.u16(0);

  // pmod: single all-zero 10-byte terminal record (no preset modulators).
  pmod.u16(0); pmod.u16(0); pmod.u16(0); pmod.u16(0); pmod.u16(0);

  // pgen terminal: (0, 0).
  pgen.u16(0); pgen.u16(0);

  // inst 'EOI': bag index = number of real ibag records.
  inst.bytes(nameBytes('EOI', 20));
  inst.u16(ibagCount);

  // ibag terminal: genNdx = number of real igen records, modNdx = 0.
  ibag.u16(igenCount); ibag.u16(0);

  // imod: single all-zero terminal record.
  imod.u16(0); imod.u16(0); imod.u16(0); imod.u16(0); imod.u16(0);

  // igen terminal: (0, 0).
  igen.u16(0); igen.u16(0);

  // ---- Assemble the RIFF file: RIFF..sfbk { LIST INFO, LIST sdta, LIST pdta } ----
  const listW = (type, payloadFn) => {
    const w = new Writer();
    writeChunk(w, 'LIST', (x) => { x.fourcc(type); payloadFn(x); });
    return w.finish();
  };

  const infoB = listW('INFO', (x) => {
    writeChunk(x, 'ifil', (y) => { y.u16(2); y.u16(0); });   // version 2.0
    writeChunk(x, 'isng', (y) => y.bytes(nameBytes('EMU8000', 8)));
    writeChunk(x, 'INAM', (y) => y.bytes(zstr(bankName)));
  });

  const sdtaB = listW('sdta', (x) => {
    writeChunk(x, 'smpl', (y) => {
      for (const s of samples) { y.pcm16(s.pcm); y.zeros(SF2_GUARD_ZEROS * 2); }
    });
  });

  const pdtaB = listW('pdta', (x) => {
    writeChunk(x, 'phdr', (y) => y.bytes(phdr.finish()));
    writeChunk(x, 'pbag', (y) => y.bytes(pbag.finish()));
    writeChunk(x, 'pmod', (y) => y.bytes(pmod.finish()));
    writeChunk(x, 'pgen', (y) => y.bytes(pgen.finish()));
    writeChunk(x, 'inst', (y) => y.bytes(inst.finish()));
    writeChunk(x, 'ibag', (y) => y.bytes(ibag.finish()));
    writeChunk(x, 'imod', (y) => y.bytes(imod.finish()));
    writeChunk(x, 'igen', (y) => y.bytes(igen.finish()));
    writeChunk(x, 'shdr', (y) => y.bytes(shdr.finish()));
  });

  const w = new Writer();
  w.fourcc('RIFF');
  const riffSizePos = w.len;
  w.u32(0);
  w.fourcc('sfbk');
  w.bytes(infoB);
  w.bytes(sdtaB);
  w.bytes(pdtaB);
  w.view.setUint32(riffSizePos, w.len - 8, true);

  return w.finish().slice(); // compact copy (Writer buffers may be over-allocated)
}
