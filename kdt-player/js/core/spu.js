// spu.js — PlayStation SPU emulation.
// Per-sample math ported VERBATIM from libretro/swanstation src/core/spu.cpp + spu.h
// (GPL-3.0, Copyright 2019-2021 Connor McLaughlin <stenzek@gmail.com>), via the
// C reference harness (sh_spu.c) in this repo's test suite.
//
// Timeline model (matches DuckStation SPU::Execute semantics, verified vs harness):
//  - sim_time is in sysclk ticks (33.8688 MHz); one output sample per 768 ticks.
//  - Sample s occupies [s*768, (s+1)*768). At time T, samples 0..floor(T/768)-1 exist.
//  - Register writes take effect for sample floor(T/768) onward.
//  - KON/KOFF take effect one sample LATER (DuckStation applies them after the first
//    sample of the next Execute batch).
//
// Integer semantics: all C int32 arithmetic is emulated exactly. Multiplications use
// Math.imul where products can exceed 2^31 (none do in the verified paths, but we keep
// |0 truncation at every C truncation point). Shifts on negative values use >> (arithmetic),
// matching C signed right shift.

import { gaussTable } from './tables.js';

export const SPU_RAM_SIZE = 0x80000;
export const NUM_VOICES = 24;
const RAM_MASK = SPU_RAM_SIZE - 1;
const ENVELOPE_MIN_VOLUME = 0;
const ENVELOPE_MAX_VOLUME = 0x7FFF;
const NUM_SAMPLES_PER_ADPCM_BLOCK = 28;
const NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK = 3;

const FILTER_TABLE_POS = [0, 60, 115, 98, 122];
const FILTER_TABLE_NEG = [0, 0, -52, -55, -60];

// ADSR phases
export const ADSRPhase = { Off: 0, Attack: 1, Decay: 2, Sustain: 3, Release: 4 };

// PsyQ key statuses
export const KEYSTATUS = { SPU_OFF: 0, SPU_ON: 1, SPU_OFF_ENV_ON: 2, SPU_ON_ENV_OFF: 3 };

function clamp16(v) { return v < -0x8000 ? -0x8000 : (v > 0x7FFF ? 0x7FFF : v); }
function applyVolume(sample, volume) { return (sample * volume) >> 15; }

// Exported for js/core/modernSpu.js (the modern float-path engine reuses the
// VERBATIM ADSR/decode machinery — additive exports only, zero behavior change).
export { clamp16 };
export const ADPCM_SAMPLES_PER_BLOCK = NUM_SAMPLES_PER_ADPCM_BLOCK;
export const ADPCM_GUARD_SAMPLES = NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK;
export { FILTER_TABLE_POS, FILTER_TABLE_NEG };

// ---- ADSR table (VERBATIM from swanstation ComputeADSRTableEntries) ----
const adsrTable = (() => {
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

class VolumeEnvelope {
  constructor() { this.counter = 0; this.rate = 0; this.decreasing = 0; this.exponential = 0; }
  reset(rate, decreasing, exponential) {
    this.rate = rate; this.decreasing = decreasing; this.exponential = exponential;
    this.counter = adsrTable[decreasing][rate].ticks;
  }
  tick(currentLevel) {
    this.counter--;
    if (this.counter > 0) return currentLevel;

    let thisStep = adsrTable[this.decreasing][this.rate].step;
    this.counter = adsrTable[this.decreasing][this.rate].ticks;

    if (this.exponential) {
      if (this.decreasing) {
        thisStep = (thisStep * currentLevel) >> 15;
      } else {
        if (currentLevel >= 0x6000) {
          if (this.rate < 40) thisStep >>= 2;
          else if (this.rate >= 44) this.counter >>= 2;
          else { thisStep >>= 1; this.counter >>= 1; }
        }
      }
    }

    let v = (currentLevel + thisStep) | 0;
    if (v < ENVELOPE_MIN_VOLUME) v = ENVELOPE_MIN_VOLUME;
    if (v > ENVELOPE_MAX_VOLUME) v = ENVELOPE_MAX_VOLUME;
    return v;
  }
}

class VolumeSweep {
  constructor() { this.env = new VolumeEnvelope(); this.envelope_active = 0; this.current_level = 0; }
  reset(regBits) {
    if (!((regBits >> 15) & 1)) {
      // fixed volume: BitField<int16_t, 0, 15> — SIGNED 15-bit, doubled
      this.current_level = (((regBits << 17) >> 17) * 2) | 0;
      this.envelope_active = 0;
      return;
    }
    this.env.reset(regBits & 0x7F, (regBits >> 13) & 1, (regBits >> 14) & 1);
    this.envelope_active = 1;
  }
  tick() {
    if (!this.envelope_active) return;
    this.current_level = this.env.tick(this.current_level);
    this.envelope_active = this.env.decreasing
      ? (this.current_level > ENVELOPE_MIN_VOLUME)
      : (this.current_level < ENVELOPE_MAX_VOLUME);
  }
}

class Voice {
  constructor() {
    // registers (hardware view)
    this.reg_volume_left = 0; this.reg_volume_right = 0;
    this.reg_sample_rate = 0;
    this.reg_start_address = 0;
    this.reg_adsr_lo = 0; this.reg_adsr_hi = 0;
    this.reg_adsr_volume = 0;
    this.reg_repeat_address = 0;
    // state
    this.current_address = 0;
    this.counter_bits = 0;
    this.current_block_flags = 0;
    this.is_first_block = 0;
    this.current_block_samples = new Int16Array(3 + 28);
    this.adpcm_last_samples = new Int16Array(2);
    this.last_volume = 0;
    this.left_volume = new VolumeSweep();
    this.right_volume = new VolumeSweep();
    this.adsr_envelope = new VolumeEnvelope();
    this.adsr_phase = ADSRPhase.Off;
    this.adsr_target = 0;
    this.has_samples = 0;
    this.ignore_loop_address = 0;
  }
  adsrBits() { return (this.reg_adsr_hi << 16) | this.reg_adsr_lo; }

  updateAdsrdEnvelope() {
    const adsr = this.adsrBits();
    switch (this.adsr_phase) {
      case ADSRPhase.Off:
        this.adsr_target = 0;
        this.adsr_envelope.reset(0, 0, 0);
        return;
      case ADSRPhase.Attack:
        this.adsr_target = 32767;
        this.adsr_envelope.reset((adsr >> 8) & 0x7F, 0, (adsr >> 15) & 1);
        break;
      case ADSRPhase.Decay: {
        let sl = ((adsr & 0xF) + 1) * 0x800;
        if (sl > ENVELOPE_MAX_VOLUME) sl = ENVELOPE_MAX_VOLUME;
        this.adsr_target = sl;
        this.adsr_envelope.reset(((adsr >> 4) & 0xF) << 2, 1, 1);
        break;
      }
      case ADSRPhase.Sustain:
        this.adsr_target = 0;
        this.adsr_envelope.reset((adsr >> 22) & 0x7F, (adsr >> 30) & 1, (adsr >>> 31) & 1);
        break;
      case ADSRPhase.Release:
        this.adsr_target = 0;
        this.adsr_envelope.reset(((adsr >> 16) & 0x1F) << 2, 1, (adsr >> 21) & 1);
        break;
    }
  }
  keyOn() {
    this.current_address = this.reg_start_address & 0xFFFE;
    this.counter_bits = 0;
    this.reg_adsr_volume = 0;
    this.adpcm_last_samples[0] = 0; this.adpcm_last_samples[1] = 0;
    for (let i = 0; i < NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK; i++)
      this.current_block_samples[NUM_SAMPLES_PER_ADPCM_BLOCK + i] = 0;
    this.has_samples = 0;
    this.is_first_block = 1;
    this.ignore_loop_address = 0;
    this.adsr_phase = ADSRPhase.Attack;
    this.updateAdsrdEnvelope();
  }
  keyOff() {
    if (this.adsr_phase === ADSRPhase.Off || this.adsr_phase === ADSRPhase.Release) return;
    this.adsr_phase = ADSRPhase.Release;
    this.updateAdsrdEnvelope();
  }
  forceOff() {
    if (this.adsr_phase === ADSRPhase.Off) return;
    this.reg_adsr_volume = 0;
    this.adsr_phase = ADSRPhase.Off;
  }
  tickADSR() {
    // regs.adsr_volume is int16_t in swanstation — sign-extend for exact
    // semantics (only reachable ≥0x8000 via a direct register write).
    this.reg_adsr_volume = this.adsr_envelope.tick(this.reg_adsr_volume << 16 >> 16) & 0xFFFF;
    if (this.adsr_phase !== ADSRPhase.Sustain) {
      const reached = this.adsr_envelope.decreasing
        ? ((this.reg_adsr_volume << 16 >> 16) <= this.adsr_target)
        : ((this.reg_adsr_volume << 16 >> 16) >= this.adsr_target);
      if (reached) {
        this.adsr_phase = getNextADSRPhase(this.adsr_phase);
        this.updateAdsrdEnvelope();
      }
    }
  }
}
export { Voice }; // VERBATIM reuse by js/core/modernSpu.js (modern float-path engine)

function getNextADSRPhase(phase) {
  switch (phase) {
    case ADSRPhase.Attack: return ADSRPhase.Decay;
    case ADSRPhase.Decay: return ADSRPhase.Sustain;
    case ADSRPhase.Sustain: return ADSRPhase.Sustain;
    default: break;
  }
  return ADSRPhase.Off;
}
export { getNextADSRPhase, VolumeEnvelope, VolumeSweep };

// ---- Noise (VERBATIM from swanstation UpdateNoise, Dr Hell waveform via pcsx-r) ----
const NOISE_WAVE_ADD = new Uint8Array([
  1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0,
  0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1]);
const NOISE_FREQ_ADD = [0, 84, 140, 180, 210];

// ---- Reverb resample coefficients (VERBATIM) ----
const REVERB_RESAMPLE_COEFFICIENTS = [-1, 2, -10, 35, -103, 266, -616, 1332, -2960, 10246, 10246, -2960, 1332, -616, 266, -103, 35, -10, 2, -1];
const REV = {
  FB_SRC_A: 0, FB_SRC_B: 1, IIR_ALPHA: 2, ACC_COEF_A: 3, ACC_COEF_B: 4, ACC_COEF_C: 5, ACC_COEF_D: 6,
  IIR_COEF: 7, FB_ALPHA: 8, FB_X: 9,
  IIR_DEST_A0: 10, IIR_DEST_A1: 11, ACC_SRC_A0: 12, ACC_SRC_A1: 13, ACC_SRC_B0: 14, ACC_SRC_B1: 15,
  IIR_SRC_A0: 16, IIR_SRC_A1: 17, IIR_DEST_B0: 18, IIR_DEST_B1: 19, ACC_SRC_C0: 20, ACC_SRC_C1: 21,
  ACC_SRC_D0: 22, ACC_SRC_D1: 23, IIR_SRC_B0: 24, IIR_SRC_B1: 25, MIX_DEST_A0: 26, MIX_DEST_A1: 27,
  MIX_DEST_B0: 28, MIX_DEST_B1: 29, IN_COEF_L: 30, IN_COEF_R: 31
};

function reverbSat(v) { return v < -0x8000 ? -0x8000 : (v > 0x7FFF ? 0x7FFF : v); }
function reverbNeg(samp) { return samp === -32768 ? 0x7FFF : -samp; }
function iiasm(IIR_ALPHA, insamp) {
  if (IIR_ALPHA === -32768) {
    if (insamp === -32768) return 0;
    return insamp * -65536;
  }
  return insamp * (32768 - IIR_ALPHA);
}
function reverb4422(src, base) {
  let out = 0;
  for (let i = 0; i < 20; i++)
    out += REVERB_RESAMPLE_COEFFICIENTS[i] * src[(base + i * 2) & 127];
  out += 0x4000 * src[(base + 19) & 127]; // middle term at src[19] (halfword offset), NOT src[38]
  out >>= 15;
  return out < -32768 ? -32768 : (out > 32767 ? 32767 : out);
}
function reverb2244(src, base, phase) {
  if (phase) return src[(base + 9) & 63];
  let out = 0;
  for (let i = 0; i < 20; i++)
    out += REVERB_RESAMPLE_COEFFICIENTS[i] * src[(base + i) & 63];
  out >>= 14;
  return out < -32768 ? -32768 : (out > 32767 ? 32767 : out);
}

export class SPU {
  constructor() {
    this.ram = new Uint8Array(SPU_RAM_SIZE);
    this.cnt_enable = 1;
    this.cnt_mute_n = 1;
    this.cnt_noise_clock = 0;
    this.cnt_reverb_master_enable = 0;
    this.cnt_irq9_enable = 0;
    this.main_volume_left_reg = 0; this.main_volume_right_reg = 0;
    this.main_volume_left = new VolumeSweep();
    this.main_volume_right = new VolumeSweep();
    this.cd_audio_volume_left = 0; this.cd_audio_volume_right = 0;
    this.key_on_register = 0; this.key_off_register = 0;
    this.endx_register = 0;
    this.pitch_modulation_enable_register = 0;
    this.noise_mode_register = 0;
    this.reverb_on_register = 0;
    this.noise_count = 0;
    this.noise_level = 1;
    this.reverb_regs = { vLOUT: 0, vROUT: 0, mBASE: 0, rev: new Uint16Array(32) };
    this.reverb_base_address = 0;
    this.reverb_current_address = 0;
    this.reverb_downsample_buffer = [new Int16Array(128), new Int16Array(128)];
    this.reverb_upsample_buffer = [new Int16Array(64), new Int16Array(64)];
    this.reverb_resample_buffer_position = 0;
    this.keystat = 0;
    this.voices = Array.from({ length: NUM_VOICES }, () => new Voice());
    this.sim_time = 0;
    this.samples_emitted = 0;
    // output
    this.out = null;   // Int16Array interleaved L,R, grown as needed
    this.out_len = 0;
    this._out_cap = 0;
  }

  // ---- RAM halfword helpers (little endian) ----
  _readS16(addr) {
    const v = this.ram[addr & RAM_MASK] | (this.ram[(addr + 1) & RAM_MASK] << 8);
    return (v << 16) >> 16;
  }
  _writeS16(addr, val) {
    this.ram[addr & RAM_MASK] = val & 0xFF;
    this.ram[(addr + 1) & RAM_MASK] = (val >> 8) & 0xFF;
  }

  // ---- ADPCM block decode (VERBATIM) ----
  _readAdpcmBlock(address, block /* {shift_filter, flags, data:Uint8Array(14)} */) {
    let ram_address = (address * 8) & RAM_MASK;
    if (ram_address + 16 <= SPU_RAM_SIZE) {
      block.shift_filter = this.ram[ram_address];
      block.flags = this.ram[ram_address + 1];
      for (let i = 0; i < 14; i++) block.data[i] = this.ram[ram_address + 2 + i];
      return;
    }
    block.shift_filter = this.ram[ram_address]; ram_address = (ram_address + 1) & RAM_MASK;
    block.flags = this.ram[ram_address]; ram_address = (ram_address + 1) & RAM_MASK;
    for (let i = 0; i < 14; i++) { block.data[i] = this.ram[ram_address]; ram_address = (ram_address + 1) & RAM_MASK; }
  }

  _decodeBlock(v, block) {
    v.current_block_samples[2] = v.current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + NUM_SAMPLES_PER_ADPCM_BLOCK - 1];
    v.current_block_samples[1] = v.current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + NUM_SAMPLES_PER_ADPCM_BLOCK - 2];
    v.current_block_samples[0] = v.current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + NUM_SAMPLES_PER_ADPCM_BLOCK - 3];

    let shift = block.shift_filter & 0x0F;
    if (shift > 12) shift = 9;
    let filterIndex = (block.shift_filter >> 4) & 0x07;
    if (filterIndex > 4) filterIndex = 4;
    const filter_pos = FILTER_TABLE_POS[filterIndex];
    const filter_neg = FILTER_TABLE_NEG[filterIndex];
    let last0 = v.adpcm_last_samples[0], last1 = v.adpcm_last_samples[1];

    for (let i = 0; i < NUM_SAMPLES_PER_ADPCM_BLOCK; i++) {
      const nib = (block.data[(i / 2) | 0] >> ((i % 2) * 4)) & 0x0F;
      let sample = (((nib << 12) << 16) >> 16) >> shift;  // s16(nibble<<12) >> shift
      sample += (last0 * filter_pos) >> 6;
      sample += (last1 * filter_neg) >> 6;
      last1 = last0;
      last0 = clamp16(sample) | 0;
      v.current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + i] = last0;
    }
    v.adpcm_last_samples[0] = last0;
    v.adpcm_last_samples[1] = last1;
    v.current_block_flags = block.flags;
  }

  _interpolate(v) {
    const i = (v.counter_bits >> 4) & 0xFF;
    const s = NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + ((v.counter_bits >> 12) & 0x1F);
    const cb = v.current_block_samples;
    let out = gaussTable[0x0FF - i] * cb[s - 3];
    out += gaussTable[0x1FF - i] * cb[s - 2];
    out += gaussTable[0x100 + i] * cb[s - 1];
    out += gaussTable[0x000 + i] * cb[s - 0];
    return out >> 15;
  }

  _updateNoise() {
    const noise_clock = this.cnt_noise_clock;
    const level = (0x8000 >>> (noise_clock >> 2)) * 0x10000;
    this.noise_count = (this.noise_count + 0x10000 + NOISE_FREQ_ADD[noise_clock & 3]) >>> 0;
    if ((this.noise_count & 0xFFFF) >= NOISE_FREQ_ADD[4]) {
      this.noise_count = (this.noise_count + 0x10000 - NOISE_FREQ_ADD[noise_clock & 3]) >>> 0;
    }
    if (this.noise_count < level) return;
    this.noise_count = this.noise_count % level;
    this.noise_level = ((this.noise_level << 1) | NOISE_WAVE_ADD[(this.noise_level >> 10) & 63]) & 0xFFFF;
  }

  // ---- Reverb (VERBATIM Mednafen-PSX algorithm via swanstation) ----
  _reverbMemoryAddress(address) {
    const MASK = (SPU_RAM_SIZE - 1) / 2; // 0x3FFFF
    let offset = (this.reverb_current_address + (address & MASK)) >>> 0;
    // offset += base & ((int32)(offset << 13) >> 31)
    offset = (offset + (this.reverb_base_address & ((offset << 13) >> 31))) >>> 0;
    return (offset & MASK) * 2;
  }
  _reverbRead(address, offset = 0) {
    const real = this._reverbMemoryAddress((address << 2) + offset);
    return this._readS16(real);
  }
  _reverbWrite(address, data) {
    const real = this._reverbMemoryAddress(address << 2);
    this._writeS16(real, data);
  }

  _processReverb(left_in, right_in, res) {
    const pos = this.reverb_resample_buffer_position;
    this.reverb_downsample_buffer[0][pos | 0x00] = left_in;
    this.reverb_downsample_buffer[0][pos | 0x40] = left_in;
    this.reverb_downsample_buffer[1][pos | 0x00] = right_in;
    this.reverb_downsample_buffer[1][pos | 0x40] = right_in;
    const R = this.reverb_regs.rev;
    const out = [0, 0];

    if (pos & 1) {
      const downsampled = [0, 0];
      for (let lr = 0; lr < 2; lr++)
        downsampled[lr] = reverb4422(this.reverb_downsample_buffer[lr], (pos - 38) & 0x3F);

      for (let lr = 0; lr < 2; lr++) {
        if (this.cnt_reverb_master_enable) {
          // VERBATIM swanstation ProcessReverb: the *register VALUES* are the
          // reverb-RAM offsets (ReverbRead does address<<2); the coefficient
          // for the IIR inputs is IIR_COEF (not IIR_ALPHA). IIR_SRC_B is
          // CROSSED: left reads IIR_SRC_B1, right reads IIR_SRC_B0.
          const inCoef = this._s16(lr === 0 ? R[REV.IN_COEF_L] : R[REV.IN_COEF_R]);
          const iirCoef = this._s16(R[REV.IIR_COEF]);
          const iirAlpha = this._s16(R[REV.IIR_ALPHA]);
          const IIR_SRC_A = this._s16(lr === 0 ? R[REV.IIR_SRC_A0] : R[REV.IIR_SRC_A1]);
          const IIR_SRC_B = this._s16(lr === 0 ? R[REV.IIR_SRC_B1] : R[REV.IIR_SRC_B0]);
          const IIR_DEST_A = this._s16(lr === 0 ? R[REV.IIR_DEST_A0] : R[REV.IIR_DEST_A1]);
          const IIR_DEST_B = this._s16(lr === 0 ? R[REV.IIR_DEST_B0] : R[REV.IIR_DEST_B1]);
          const IIR_INPUT_A = reverbSat(
            ((((this._reverbRead(IIR_SRC_A) * iirCoef) >> 14) +
              ((downsampled[lr] * inCoef) >> 14)) >> 1));
          const IIR_INPUT_B = reverbSat(
            ((((this._reverbRead(IIR_SRC_B) * iirCoef) >> 14) +
              ((downsampled[lr] * inCoef) >> 14)) >> 1));
          const IIR_A = reverbSat(
            ((((IIR_INPUT_A * iirAlpha) >> 14) +
              (iiasm(iirAlpha, this._reverbRead(IIR_DEST_A, -1)) >> 14)) >> 1));
          const IIR_B = reverbSat(
            ((((IIR_INPUT_B * iirAlpha) >> 14) +
              (iiasm(iirAlpha, this._reverbRead(IIR_DEST_B, -1)) >> 14)) >> 1));
          this._reverbWrite(IIR_DEST_A, IIR_A);
          this._reverbWrite(IIR_DEST_B, IIR_B);
        }

        const ACC_SRC_A = this._s16(lr === 0 ? R[REV.ACC_SRC_A0] : R[REV.ACC_SRC_A1]);
        const ACC_SRC_B = this._s16(lr === 0 ? R[REV.ACC_SRC_B0] : R[REV.ACC_SRC_B1]);
        const ACC_SRC_C = this._s16(lr === 0 ? R[REV.ACC_SRC_C0] : R[REV.ACC_SRC_C1]);
        const ACC_SRC_D = this._s16(lr === 0 ? R[REV.ACC_SRC_D0] : R[REV.ACC_SRC_D1]);
        const MIX_DEST_A = this._s16(lr === 0 ? R[REV.MIX_DEST_A0] : R[REV.MIX_DEST_A1]);
        const MIX_DEST_B = this._s16(lr === 0 ? R[REV.MIX_DEST_B0] : R[REV.MIX_DEST_B1]);

        const ACC =
          ((this._reverbRead(ACC_SRC_A) * this._s16(R[REV.ACC_COEF_A])) >> 14) +
          ((this._reverbRead(ACC_SRC_B) * this._s16(R[REV.ACC_COEF_B])) >> 14) +
          ((this._reverbRead(ACC_SRC_C) * this._s16(R[REV.ACC_COEF_C])) >> 14) +
          ((this._reverbRead(ACC_SRC_D) * this._s16(R[REV.ACC_COEF_D])) >> 14);

        const FB_A = this._reverbRead((MIX_DEST_A - this._s16(R[REV.FB_SRC_A])) & 0xFFFF);
        const FB_B = this._reverbRead((MIX_DEST_B - this._s16(R[REV.FB_SRC_B])) & 0xFFFF);
        const MDA = reverbSat((ACC + ((FB_A * reverbNeg(this._s16(R[REV.FB_ALPHA]))) >> 14)) >> 1);
        const MDB = reverbSat(
          FB_A + ((((MDA * this._s16(R[REV.FB_ALPHA])) >> 14) + ((FB_B * reverbNeg(this._s16(R[REV.FB_X]))) >> 14)) >> 1));
        const IVB = reverbSat(FB_B + ((MDB * this._s16(R[REV.FB_X])) >> 15));

        if (this.cnt_reverb_master_enable) {
          this._reverbWrite(MIX_DEST_A, MDA);
          this._reverbWrite(MIX_DEST_B, MDB);
        }

        this.reverb_upsample_buffer[lr][(pos >> 1) | 0x20] = IVB;
        this.reverb_upsample_buffer[lr][pos >> 1] = IVB;
      }

      this.reverb_current_address = (this.reverb_current_address + 1) & 0x3FFFF;
      if (this.reverb_current_address === 0)
        this.reverb_current_address = this.reverb_base_address;

      for (let lr = 0; lr < 2; lr++)
        out[lr] = reverb2244(this.reverb_upsample_buffer[lr], ((pos >> 1) - 19) & 0x1F, 0);
    } else {
      for (let lr = 0; lr < 2; lr++)
        out[lr] = reverb2244(this.reverb_upsample_buffer[lr], ((pos >> 1) - 19) & 0x1F, 1);
    }

    this.reverb_resample_buffer_position = (pos + 1) & 0x3F;

    res.left = applyVolume(out[0], this._s16(this.reverb_regs.vLOUT));
    res.right = applyVolume(out[1], this._s16(this.reverb_regs.vROUT));
  }
  _s16(v) { return (v << 16) >> 16; }

  // ---- SampleVoice (VERBATIM) ----
  _sampleVoice(voice_index, res) {
    const voice = this.voices[voice_index];
    if (voice.adsr_phase === ADSRPhase.Off && !this.cnt_irq9_enable) {
      voice.last_volume = 0;
      res.left = 0; res.right = 0;
      return;
    }

    if (!voice.has_samples) {
      this._readAdpcmBlock(voice.current_address, this._block);
      this._decodeBlock(voice, this._block);
      voice.has_samples = 1;

      if ((voice.current_block_flags & 0x04) && !voice.ignore_loop_address)
        voice.reg_repeat_address = voice.current_address;
    }

    let volume;
    if (voice.reg_adsr_volume !== 0) {
      let sample;
      if ((this.noise_mode_register >> voice_index) & 1)
        sample = this._s16(this.noise_level);
      else
        sample = voice._interp ? voice._interp() : this._interpolate(voice);
      volume = applyVolume(sample, this._s16(voice.reg_adsr_volume));
    } else {
      volume = 0;
    }

    voice.last_volume = volume;

    if (voice.adsr_phase !== ADSRPhase.Off)
      voice.tickADSR();

    let step = voice.reg_sample_rate;
    if (voice_index > 0 && ((this.pitch_modulation_enable_register >> voice_index) & 1)) {
      let factor = this.voices[voice_index - 1].last_volume;
      if (factor < -0x8000) factor = -0x8000;
      if (factor > 0x7FFF) factor = 0x7FFF;
      factor += 0x8000;
      step = (((step << 16) >> 16) * factor) >> 15;
      step &= 0xFFFF;
    }
    if (step > 0x3FFF) step = 0x3FFF;

    voice.counter_bits = (voice.counter_bits + step) >>> 0;

    if (((voice.counter_bits >> 12) & 0x1F) >= NUM_SAMPLES_PER_ADPCM_BLOCK) {
      let si = (voice.counter_bits >> 12) & 0x1F;
      si = (si - NUM_SAMPLES_PER_ADPCM_BLOCK) & 0x1F;
      // sample_index is BitField<u32, u8, 12, 5> (bits 12..16): the store mask is
      // ~(0x1F << 12) = 0xFFFE0FFF (VERBATIM swanstation bitfield semantics).
      voice.counter_bits = (voice.counter_bits & 0xFFFE0FFF) | ((si << 12) >>> 0);
      voice.has_samples = 0;
      voice.is_first_block = 0;
      voice.current_address = (voice.current_address + 2) & 0xFFFF;

      if (voice.current_block_flags & 0x01) {  // loop_end
        this.endx_register |= (1 << voice_index);
        voice.current_address = voice.reg_repeat_address & 0xFFFE;
        if (!(voice.current_block_flags & 0x02))  // loop_repeat
          voice.forceOff();
      }
    }

    const left = applyVolume(volume, voice.left_volume.current_level);
    const right = applyVolume(volume, voice.right_volume.current_level);
    voice.left_volume.tick();
    voice.right_volume.tick();
    res.left = left; res.right = right;
  }

  // ---- Execute: one output frame (VERBATIM order) ----
  _executeFrame(res) {
    let left_sum = 0, right_sum = 0;
    let reverb_in_left = 0, reverb_in_right = 0;
    let reverb_on_register = this.reverb_on_register;

    for (let voice = 0; voice < NUM_VOICES; voice++) {
      this._sampleVoice(voice, this._vr);
      left_sum += this._vr.left;
      right_sum += this._vr.right;
      if (reverb_on_register & 1) {
        reverb_in_left += this._vr.left;
        reverb_in_right += this._vr.right;
      }
      reverb_on_register >>= 1;
    }

    if (!this.cnt_mute_n) { left_sum = 0; right_sum = 0; }

    this._updateNoise();

    this._processReverb(clamp16(reverb_in_left), clamp16(reverb_in_right), this._rr);
    left_sum += this._rr.left;
    right_sum += this._rr.right;

    const l16 = applyVolume(clamp16(left_sum), this.main_volume_left.current_level);
    const r16 = applyVolume(clamp16(right_sum), this.main_volume_right.current_level);
    this.main_volume_left.tick();
    this.main_volume_right.tick();
    res.left = (l16 << 16) >> 16;
    res.right = (r16 << 16) >> 16;
  }

  _execute(targetTime) {
    const want = Math.floor(targetTime / 768);
    let n = want - this.samples_emitted;
    let i = 0;
    while (i < n) {
      this._executeFrame(this._fr);
      const l = this._fr.left, r = this._fr.right;
      i++;

      if (i === 1 && (this.key_off_register !== 0 || this.key_on_register !== 0)) {
        let key_off = this.key_off_register; this.key_off_register = 0;
        let key_on = this.key_on_register; this.key_on_register = 0;
        for (let voice = 0; voice < NUM_VOICES; voice++) {
          if (key_off & 1) this.voices[voice].keyOff();
          if (key_on & 1) {
            this.endx_register &= ~(1 << voice);
            this.voices[voice].keyOn();
          }
          key_off >>= 1; key_on >>= 1;
        }
      }

      if (this.out_len + 2 > this._out_cap) {
        this._out_cap = this._out_cap ? this._out_cap * 2 : 65536;
        const nb = new Int16Array(this._out_cap);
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
    const p = this.out ? this.out.subarray(0, this.out_len) : new Int16Array(0);
    this.out = null; this.out_len = 0; this._out_cap = 0;
    return p;
  }

  /** Streaming mode: return the samples rendered since the last take, clearing
   * the buffer but keeping samples_emitted (used by the realtime player). */
  takeOutput() {
    const p = this.out ? this.out.subarray(0, this.out_len) : new Int16Array(0);
    this.out = null; this.out_len = 0; this._out_cap = 0;
    return p;
  }

  // ---- register API ----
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
    this.reverb_regs.rev[reg] = value;
  }
  setReverbWorkAreaBase(mbase) {
    this._execute(this.sim_time);
    this.reverb_regs.mBASE = mbase;
    this.reverb_base_address = ((mbase << 2) & 0x3FFFF) >>> 0;
    this.reverb_current_address = this.reverb_base_address;
  }
  writeRam(addr, data) {
    const n = data.length;
    for (let i = 0; i < n; i++)
      this.ram[(addr + i) & RAM_MASK] = data[i];
  }
  // PsyQ SpuGetKeyStatus semantics (verified vs FFT/lain decomp)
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

  // scratch objects
  get _block() {
    if (!this.__block) this.__block = { shift_filter: 0, flags: 0, data: new Uint8Array(14) };
    return this.__block;
  }
  get _vr() { if (!this.__vr) this.__vr = { left: 0, right: 0 }; return this.__vr; }
  get _rr() { if (!this.__rr) this.__rr = { left: 0, right: 0 }; return this.__rr; }
  get _fr() { if (!this.__fr) this.__fr = { left: 0, right: 0 }; return this.__fr; }
}
