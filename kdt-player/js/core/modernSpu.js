// modernSpu.js — "Modern" synthesis backend for the KDT player.
//
// PURPOSE: the Modern engine plays the SAME tracks through the SAME game
// driver (libsd.js → libspu.js, verbatim ports) but replaces the PS1 SPU
// rendering path with a modern float32 path:
//   - whole-VAG ADPCM decode ONCE into a Float32 cache (same VERBATIM decode
//     math as spu.js — the samples ARE the instrument's data, not a "PS1 path")
//   - cubic Hermite interpolation (modern high-quality resampler) instead of
//     the SPU gauss table
//   - float32 mixing and volume application (no int16 product truncation,
//     no clamp16 saturation of the mix bus)
//   - NO PS1 reverb network, NO noise generator (dormant in BGM anyway),
//     no endx side effects beyond parity bookkeeping
// Everything that is TIMING or SEMANTICS is kept VERBATIM from spu.js (itself
// verbatim from swanstation): ADSR envelopes (shared classes), counter walk,
// block-boundary handling, loop/repeat-address rules, key status, register API.
// See the "VERBATIM" markers; each block names its spu.js counterpart.
//
// Output: Float32Array interleaved L/R at 44100 Hz (SPU emits Int16; takeOutput
// here returns Float32 — the players/exports convert).

import {
  Voice, VolumeSweep, KEYSTATUS, ADSRPhase,
  FILTER_TABLE_POS, FILTER_TABLE_NEG, clamp16,
  ADPCM_SAMPLES_PER_BLOCK as BLOCK_SAMPLES, // 28
} from './spu.js';

export const MODERN_SPU_RAM_SIZE = 0x80000;
const RAM_MASK = MODERN_SPU_RAM_SIZE - 1;
const NUM_VOICES = 24;

// ---------------------------------------------------------------------------
// VAG decode cache
// ---------------------------------------------------------------------------
// Decodes a whole VAG starting at `startUnits` (SPU address units of 8 bytes;
// blocks are 16 bytes = 2 units) into a contiguous Float32Array, walking the
// same ADPCM math as spu.js SPU._decodeBlock (which itself is verbatim
// swanstation DecodeBlock): filter table, shift>12→9, clamp16 history.
// Stops AFTER the first block whose header flags & 0x01 (loop/end marker) —
// that block is included, exactly like the SPU playing through it.
class VagEntry {
  constructor(start, samples, flags) {
    this.start = start;          // SPU address units (even)
    this.samples = samples;      // Float32Array(nBlocks * 28)
    this.flags = flags;          // Uint8Array(nBlocks)
    this.nBlocks = flags.length;
  }
  blockIndex(addrUnits) { return (addrUnits - this.start) >> 1; }
  sampleAt(i) { return i < 0 || i >= this.samples.length ? 0 : this.samples[i]; }
}

export class ModernSpu {
  constructor() {
    this.ram = new Uint8Array(MODERN_SPU_RAM_SIZE);
    // interface parity with SPU (reverb is NOT processed in the modern path —
    // these exist so Libspu/libsd can set them exactly as before)
    this.cnt_reverb_master_enable = 0;
    this.reverb_on_register = 0;
    this.reverb_regs = { vLOUT: 0, vROUT: 0, mBASE: 0, rev: new Uint16Array(32) };
    this.reverb_base_address = 0;
    this.reverb_current_address = 0;
    // main volume sweeps (VERBATIM spu.js semantics, shared class)
    this.main_volume_left_reg = 0; this.main_volume_right_reg = 0;
    this.main_volume_left = new VolumeSweep();
    this.main_volume_right = new VolumeSweep();
    // key/noise/pitch-mod registers (noise + PM are dormant: nothing in the
    // game BGM path enables them; kept for verbatim register parity)
    this.key_on_register = 0; this.key_off_register = 0;
    this.endx_register = 0;
    this.pitch_modulation_enable_register = 0;
    this.noise_mode_register = 0;
    this.noise_level = 1;
    this.keystat = 0;
    this.voices = Array.from({ length: NUM_VOICES }, () => new Voice());
    this.sim_time = 0;
    this.samples_emitted = 0;
    // output (Float32 interleaved L,R)
    this.out = null;
    this.out_len = 0;
    this._out_cap = 0;
    // VAG caches
    this._vagCache = new Map();      // startUnits -> VagEntry
    this._vag = new Array(NUM_VOICES).fill(null);      // active entry per voice
  }

  // ---- RAM (parity with SPU: writeRam clears the decode cache) ----
  writeRam(addr, data) {
    const n = data.length;
    for (let i = 0; i < n; i++) this.ram[(addr + i) & RAM_MASK] = data[i];
    this._vagCache.clear();
    for (let i = 0; i < NUM_VOICES; i++) this._vag[i] = null;
  }

  _cacheFor(startUnits) {
    const key = startUnits & 0xFFFE;
    let e = this._vagCache.get(key);
    if (!e) { e = this._decodeVag(key); this._vagCache.set(key, e); }
    return e;
  }

  /** Decode one whole VAG. VERBATIM decode math (spu.js SPU._decodeBlock /
   *  swanstation DecodeBlock); block walk mirrors SPU voice playback: blocks
   *  are 16 bytes at `units*8`, history carries across blocks, stop after the
   *  first flags&0x01 block (end block included). */
  _decodeVag(startUnits) {
    const blocks = [];       // per-block Float32Array(28)
    const flags = [];
    let last0 = 0, last1 = 0;
    let addr = startUnits & 0xFFFE;
    for (;;) {
      const byteAddr = (addr * 8) & RAM_MASK;
      const sf = this.ram[byteAddr];
      const blockFlags = this.ram[(byteAddr + 1) & RAM_MASK];
      let shift = sf & 0x0F;
      if (shift > 12) shift = 9;                       // VERBATIM spu.js
      const fi = (sf >> 4) & 0x07;
      const filterIndex = fi > 4 ? 4 : fi;             // VERBATIM spu.js
      const filter_pos = FILTER_TABLE_POS[filterIndex];
      const filter_neg = FILTER_TABLE_NEG[filterIndex];
      const out = new Float32Array(BLOCK_SAMPLES);
      const dataBase = (byteAddr + 2) & RAM_MASK;
      for (let i = 0; i < BLOCK_SAMPLES; i++) {
        const dataByte = this.ram[(dataBase + ((i / 2) | 0)) & RAM_MASK];
        const nib = (dataByte >> ((i % 2) * 4)) & 0x0F;
        let sample = (((nib << 12) << 16) >> 16) >> shift;   // s16(nibble<<12) >> shift
        sample += (last0 * filter_pos) >> 6;
        sample += (last1 * filter_neg) >> 6;
        last1 = last0;
        last0 = clamp16(sample) | 0;
        out[i] = last0;
      }
      blocks.push(out);
      flags.push(blockFlags);
      if (blockFlags & 0x01) break;                    // end block (included)
      addr = (addr + 2) & 0xFFFF;
      if (blocks.length >= 0x8000) break;              // safety: RAM exhausted
    }
    const total = blocks.length * BLOCK_SAMPLES;
    const samples = new Float32Array(total);
    for (let b = 0; b < blocks.length; b++) samples.set(blocks[b], b * BLOCK_SAMPLES);
    return new VagEntry(startUnits & 0xFFFE, samples, Uint8Array.from(flags));
  }

  // ---- cubic Hermite interpolation at fractional position ----
  // Position P (samples from VAG start) = blockIndex*28 + sIdx + frac, where
  // sIdx = (counter_bits>>12)&0x1F and frac = ((counter_bits>>4)&0xFF)/256 —
  // the same counter_bits the SPU walks (VERBATIM step math below).
  // Taps: x[P-1], x[P], x[P+1], x[P+2] (zero-padded outside the VAG — for the
  // final end-block samples this differs from the SPU gauss window by design:
  // the modern path reads a contiguous decoded stream, not a per-block window).
  _cubicAt(entry, P) {
    const i = Math.floor(P);
    const t = P - i;
    const xm1 = entry.sampleAt(i - 1);
    const x0 = entry.sampleAt(i);
    const x1 = entry.sampleAt(i + 1);
    const x2 = entry.sampleAt(i + 2);
    const c1 = 0.5 * (x1 - xm1);
    const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
    const c3 = 1.5 * (x0 - x1) + 0.5 * (x2 - xm1);
    return ((c3 * t + c2) * t + c1) * t + x0;
  }

  // ---- per-sample voice path (float mirror of spu.js SPU._sampleVoice) ----
  _sampleVoice(vi, res) {
    const v = this.voices[vi];
    if (v.adsr_phase === ADSRPhase.Off) {              // VERBATIM gate
      v.last_volume = 0;
      res.left = 0; res.right = 0;
      return;
    }

    let entry = this._vag[vi];
    if (!v.has_samples) {                             // entering a block
      if (!entry || entry.blockIndex(v.current_address) < 0 ||
          entry.blockIndex(v.current_address) >= entry.nBlocks) {
        // defensive re-bind (repeat address outside the current VAG; not used
        // by real SH VABs, which loop within one VAG)
        entry = this._cacheFor(v.current_address & 0xFFFE);
        this._vag[vi] = entry;
      }
      const bi = entry.blockIndex(v.current_address);
      v.current_block_flags = entry.flags[bi];
      if ((v.current_block_flags & 0x04) && !v.ignore_loop_address)   // VERBATIM
        v.reg_repeat_address = v.current_address;
      v.has_samples = 1;
    }

    let volume = 0;
    if (v.reg_adsr_volume !== 0) {                    // VERBATIM gating
      let sample;
      if ((this.noise_mode_register >> vi) & 1) {     // dormant (never enabled)
        sample = (this.noise_level << 16) >> 16;
      } else {
        const entry2 = this._vag[vi];
        const bi = entry2.blockIndex(v.current_address);
        const sIdx = (v.counter_bits >> 12) & 0x1F;
        const frac = ((v.counter_bits >> 4) & 0xFF) / 256;
        sample = this._cubicAt(entry2, bi * BLOCK_SAMPLES + sIdx + frac);
      }
      volume = sample * (v.reg_adsr_volume / 32768);  // float applyVolume(>>15)
    }
    v.last_volume = volume;

    if (v.adsr_phase !== ADSRPhase.Off) v.tickADSR(); // VERBATIM (shared Voice)

    // ---- counter walk: VERBATIM spu.js (pitch-mod included, dormant) ----
    let step = v.reg_sample_rate;
    if (vi > 0 && ((this.pitch_modulation_enable_register >> vi) & 1)) {
      let factor = this.voices[vi - 1].last_volume;
      if (factor < -0x8000) factor = -0x8000;
      if (factor > 0x7FFF) factor = 0x7FFF;
      factor += 0x8000;
      step = (((step << 16) >> 16) * factor) >> 15;
      step &= 0xFFFF;
    }
    if (step > 0x3FFF) step = 0x3FFF;                 // VERBATIM register width
    v.counter_bits = (v.counter_bits + step) >>> 0;

    // ---- block boundary: VERBATIM spu.js (incl. 0xFFFE0FFF mask) ----
    if (((v.counter_bits >> 12) & 0x1F) >= BLOCK_SAMPLES) {
      let si = (v.counter_bits >> 12) & 0x1F;
      si = (si - BLOCK_SAMPLES) & 0x1F;
      v.counter_bits = (v.counter_bits & 0xFFFE0FFF) | ((si << 12) >>> 0);
      v.has_samples = 0;
      v.is_first_block = 0;
      v.current_address = (v.current_address + 2) & 0xFFFF;
      if (v.current_block_flags & 0x01) {             // loop_end
        this.endx_register |= (1 << vi);
        v.current_address = v.reg_repeat_address & 0xFFFE;
        if (!(v.current_block_flags & 0x02))          // loop_repeat absent
          v.forceOff();
      }
    }

    // ---- output volumes (float applyVolume(>>15)); sweeps tick after ----
    res.left = volume * (v.left_volume.current_level / 32768);
    res.right = volume * (v.right_volume.current_level / 32768);
    v.left_volume.tick();
    v.right_volume.tick();
  }

  // ---- one output frame: float sum, no reverb, no saturation ----
  _executeFrame(res) {
    let leftSum = 0, rightSum = 0;
    for (let vi = 0; vi < NUM_VOICES; vi++) {
      this._sampleVoice(vi, res);
      leftSum += res.left;
      rightSum += res.right;
    }
    // main volume (float; game sets 0x3F80 → 0.9961)
    res.left = leftSum * (this.main_volume_left.current_level / 32768);
    res.right = rightSum * (this.main_volume_right.current_level / 32768);
    this.main_volume_left.tick();
    this.main_volume_right.tick();
  }

  // ---- execute to a target time; KON/KOFF after 1st sample of the batch
  //     (VERBATIM spu.js SPU._execute, Float32 output) ----
  _execute(targetTime) {
    const want = Math.floor(targetTime / 768);
    let n = want - this.samples_emitted;
    let i = 0;
    const res = { left: 0, right: 0 };
    while (i < n) {
      this._executeFrame(res);
      const l = res.left, r = res.right;
      i++;

      if (i === 1 && (this.key_off_register !== 0 || this.key_on_register !== 0)) {
        let key_off = this.key_off_register; this.key_off_register = 0;
        let key_on = this.key_on_register; this.key_on_register = 0;
        for (let vi = 0; vi < NUM_VOICES; vi++) {
          if (key_off & 1) this.voices[vi].keyOff();
          if (key_on & 1) {
            this.endx_register &= ~(1 << vi);
            this.voices[vi].keyOn();
            // modern: bind the VAG cache entry at the same moment the SPU
            // would start decoding (reg_start_address snapshot)
            this._vag[vi] = this._cacheFor(this.voices[vi].reg_start_address & 0xFFFE);
          }
          key_off >>= 1; key_on >>= 1;
        }
      }

      if (this.out_len + 2 > this._out_cap) {
        this._out_cap = this._out_cap ? this._out_cap * 2 : 65536;
        const nb = new Float32Array(this._out_cap);
        if (this.out) nb.set(this.out.subarray(0, this.out_len));
        this.out = nb;
      }
      this.out[this.out_len++] = l;
      this.out[this.out_len++] = r;
      this.samples_emitted++;
    }
  }

  advanceTo(time) {
    if (time > this.sim_time) this.sim_time = time;
    this._execute(this.sim_time);
  }

  releaseOutput() {
    const p = this.out ? this.out.subarray(0, this.out_len) : new Float32Array(0);
    this.out = null; this.out_len = 0; this._out_cap = 0;
    return p;
  }

  takeOutput() {
    const p = this.out ? this.out.subarray(0, this.out_len) : new Float32Array(0);
    this.out = null; this.out_len = 0; this._out_cap = 0;
    return p;
  }

  // ---- register API (VERBATIM spu.js semantics) ----
  writeVoiceReg(voice, regOfs, value) {
    const v = this.voices[voice];
    this._execute(this.sim_time);
    switch (regOfs) {
      case 0x00: v.reg_volume_left = value; v.left_volume.reset(value); break;
      case 0x02: v.reg_volume_right = value; v.right_volume.reset(value); break;
      case 0x04: v.reg_sample_rate = value; break;
      case 0x06: v.reg_start_address = value; break;
      case 0x08: v.reg_adsr_lo = value;
        if (v.adsr_phase !== ADSRPhase.Off) v.updateAdsrdEnvelope();
        break;
      case 0x0A: v.reg_adsr_hi = value;
        if (v.adsr_phase !== ADSRPhase.Off) v.updateAdsrdEnvelope();
        break;
      case 0x0C: v.reg_adsr_volume = value; break;
      case 0x0E: {
        const ignore = (v.adsr_phase !== ADSRPhase.Off && !v.is_first_block) ? 1 : 0;
        v.reg_repeat_address = value;
        v.ignore_loop_address |= ignore;
        break;
      }
    }
  }

  readVoiceReg(voice, regOfs) {
    const v = this.voices[voice];
    if (regOfs >= 0x0C && (v.adsr_phase !== ADSRPhase.Off || ((this.key_on_register >> voice) & 1)))
      this._execute(this.sim_time);
    switch (regOfs) {
      case 0x00: return v.reg_volume_left;
      case 0x02: return v.reg_volume_right;
      case 0x04: return v.reg_sample_rate;
      case 0x06: return v.reg_start_address;
      case 0x08: return v.reg_adsr_lo;
      case 0x0A: return v.reg_adsr_hi;
      case 0x0C: return v.reg_adsr_volume;
      case 0x0E: return v.reg_repeat_address;
    }
    return 0xFFFF;
  }

  setKeyOn(voice_bits) {
    this._execute(this.sim_time);
    this.key_on_register |= voice_bits & 0xFFFFFF;
    this.keystat |= voice_bits & 0xFFFFFF;
  }

  setKeyOff(voice_bits) {
    this._execute(this.sim_time);
    this.key_off_register |= voice_bits & 0xFFFFFF;
    this.keystat &= ~(voice_bits & 0xFFFFFF);
  }

  writeMainVolume(ch, value) {
    this._execute(this.sim_time);
    if (ch === 0) { this.main_volume_left_reg = value; this.main_volume_left.reset(value); }
    else { this.main_volume_right_reg = value; this.main_volume_right.reset(value); }
  }

  writeReverbReg(reg, value) {
    this._execute(this.sim_time);
    this.reverb_regs.rev[reg] = value;   // stored for parity; NOT processed
  }

  setReverbWorkAreaBase(mbase) {
    this._execute(this.sim_time);
    this.reverb_regs.mBASE = mbase;
    this.reverb_base_address = ((mbase << 2) & 0x3FFFF) >>> 0;
    this.reverb_current_address = this.reverb_base_address;
  }

  // PsyQ SpuGetKeyStatus semantics (VERBATIM spu.js)
  getKeyStatus(voice_bit) {
    for (let voice = 0; voice < NUM_VOICES; voice++) {
      if (voice_bit & (1 << voice)) {
        const volumex = this.readVoiceReg(voice, 0x0C);
        if ((this.keystat >> voice) & 1)
          return volumex > 0 ? KEYSTATUS.SPU_ON : KEYSTATUS.SPU_ON_ENV_OFF;
        return volumex > 0 ? KEYSTATUS.SPU_OFF_ENV_ON : KEYSTATUS.SPU_OFF;
      }
    }
    return -1;
  }
}
