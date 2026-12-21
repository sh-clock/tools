// modernSpu.js — "Modern" synthesis backend for the KDT player.
//
// PURPOSE: the Modern engine plays the SAME tracks through the SAME game
// driver (libsd.js → libspu.js, verbatim ports) but replaces the PS1 SPU
// rendering path with a modern float32 path:
//   - cubic Hermite interpolation (modern high-quality resampler) instead of
//     the SPU gauss table
//   - float32 mixing and volume application (no int16 product truncation,
//     no clamp16 saturation of the mix bus)
//   - NO PS1 reverb network, no endx side effects beyond parity bookkeeping
// Everything that is TIMING or SEMANTICS is kept VERBATIM from spu.js (itself
// verbatim from swanstation) — including the per-voice ADPCM decode: each
// voice decodes blocks as it plays (so loop iterations re-decode with the
// hardware's cross-iteration ADPCM history), exactly like the SPU. A one-
// block LOOKAHEAD window (decoded with a copy of the same history the SPU
// would use at the boundary) provides the cubic +1/+2 taps near block ends.
// See the "VERBATIM" markers; each block names its spu.js counterpart.
//
// Output: Float32Array interleaved L/R at 44100 Hz, in int16 scale (±32768);
// the full-track renderer normalizes to ±1 (x/32768).

import {
  Voice, VolumeSweep, KEYSTATUS, ADSRPhase,
  FILTER_TABLE_POS, FILTER_TABLE_NEG, clamp16,
} from './spu.js';

export const MODERN_SPU_RAM_SIZE = 0x80000;
const RAM_MASK = MODERN_SPU_RAM_SIZE - 1;
const NUM_VOICES = 24;
const BLOCK_SAMPLES = 28;           // spu.js NUM_SAMPLES_PER_ADPCM_BLOCK
const WINDOW = 3 + BLOCK_SAMPLES;   // spu.js current_block_samples layout

export class ModernSpu {
  constructor() {
    this.ram = new Uint8Array(MODERN_SPU_RAM_SIZE);
    // interface parity with SPU (reverb is NOT processed in the modern path —
    // these exist so Libspu/libsd can set them exactly as before)
    this.cnt_reverb_master_enable = 0;
    this.cnt_irq9_enable = 0;       // parity with spu.js (never set by the driver)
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
    // output (Float32 interleaved L,R, int16 scale)
    this.out = null;
    this.out_len = 0;
    this._out_cap = 0;
    // per-voice one-block lookahead (cubic +1/+2 taps near block ends);
    // decoded with the same history the SPU will use at the boundary.
    this._next = Array.from({ length: NUM_VOICES }, () => new Int16Array(BLOCK_SAMPLES));
    this._nextValid = new Uint8Array(NUM_VOICES);
  }

  // ---- RAM ----
  writeRam(addr, data) {
    const n = data.length;
    for (let i = 0; i < n; i++) this.ram[(addr + i) & RAM_MASK] = data[i];
  }

  _readBlock(address, block) {
    // VERBATIM spu.js SPU._readAdpcmBlock (16-byte block at `units*8`, RAM wrap)
    let ram_address = (address * 8) & RAM_MASK;
    if (ram_address + 16 <= MODERN_SPU_RAM_SIZE) {
      block.shift_filter = this.ram[ram_address];
      block.flags = this.ram[ram_address + 1];
      for (let i = 0; i < 14; i++) block.data[i] = this.ram[ram_address + 2 + i];
      return;
    }
    block.shift_filter = this.ram[ram_address]; ram_address = (ram_address + 1) & RAM_MASK;
    block.flags = this.ram[ram_address]; ram_address = (ram_address + 1) & RAM_MASK;
    for (let i = 0; i < 14; i++) { block.data[i] = this.ram[ram_address]; ram_address = (ram_address + 1) & RAM_MASK; }
  }

  _decodeBlockCurrent(v, block) {
    // VERBATIM spu.js SPU._decodeBlock: guard rotation, shift>12→9, filter
    // clamp 4, filter tables, nibble sign-extend, clamp16 history; writes
    // v.current_block_samples[0..30], v.adpcm_last_samples, v.current_block_flags.
    v.current_block_samples[2] = v.current_block_samples[WINDOW - 1];
    v.current_block_samples[1] = v.current_block_samples[WINDOW - 2];
    v.current_block_samples[0] = v.current_block_samples[WINDOW - 3];

    let shift = block.shift_filter & 0x0F;
    if (shift > 12) shift = 9;
    let filterIndex = (block.shift_filter >> 4) & 0x07;
    if (filterIndex > 4) filterIndex = 4;
    const filter_pos = FILTER_TABLE_POS[filterIndex];
    const filter_neg = FILTER_TABLE_NEG[filterIndex];
    let last0 = v.adpcm_last_samples[0], last1 = v.adpcm_last_samples[1];

    for (let i = 0; i < BLOCK_SAMPLES; i++) {
      const nib = (block.data[(i / 2) | 0] >> ((i % 2) * 4)) & 0x0F;
      let sample = (((nib << 12) << 16) >> 16) >> shift;  // s16(nibble<<12) >> shift
      sample += (last0 * filter_pos) >> 6;
      sample += (last1 * filter_neg) >> 6;
      last1 = last0;
      last0 = clamp16(sample) | 0;
      v.current_block_samples[3 + i] = last0;
    }
    v.adpcm_last_samples[0] = last0;
    v.adpcm_last_samples[1] = last1;
    v.current_block_flags = block.flags;
  }

  _decodeLookahead(v, blockAddr, out28) {
    // Pure decode of the NEXT block into out28 using a COPY of the voice's
    // current history — exactly the decode the SPU performs when the counter
    // reaches that block (same math as _decodeBlockCurrent, no state commit).
    const block = this._blockScratch;
    this._readBlock(blockAddr, block);
    let shift = block.shift_filter & 0x0F;
    if (shift > 12) shift = 9;
    let filterIndex = (block.shift_filter >> 4) & 0x07;
    if (filterIndex > 4) filterIndex = 4;
    const filter_pos = FILTER_TABLE_POS[filterIndex];
    const filter_neg = FILTER_TABLE_NEG[filterIndex];
    let last0 = v.adpcm_last_samples[0], last1 = v.adpcm_last_samples[1];
    for (let i = 0; i < BLOCK_SAMPLES; i++) {
      const nib = (block.data[(i / 2) | 0] >> ((i % 2) * 4)) & 0x0F;
      let sample = (((nib << 12) << 16) >> 16) >> shift;
      sample += (last0 * filter_pos) >> 6;
      sample += (last1 * filter_neg) >> 6;
      last1 = last0;
      last0 = clamp16(sample) | 0;
      out28[i] = last0;
    }
  }

  get _blockScratch() {
    if (!this.__blk) this.__blk = { shift_filter: 0, flags: 0, data: new Uint8Array(14) };
    return this.__blk;
  }

  // ---- per-sample voice path (float mirror of spu.js SPU._sampleVoice) ----
  _sampleVoice(vi, res) {
    const v = this.voices[vi];
    if (v.adsr_phase === ADSRPhase.Off && !this.cnt_irq9_enable) {   // VERBATIM gate
      v.last_volume = 0;
      this._nextValid[vi] = 0;
      res.left = 0; res.right = 0;
      return;
    }

    if (!v.has_samples) {                        // entering a block: VERBATIM
      const blk = this.__blk2 || (this.__blk2 = { shift_filter: 0, flags: 0, data: new Uint8Array(14) });
      this._readBlock(v.current_address, blk);
      this._decodeBlockCurrent(v, blk);
      if ((v.current_block_flags & 0x04) && !v.ignore_loop_address)
        v.reg_repeat_address = v.current_address;
      v.has_samples = 1;
      this._nextValid[vi] = 0;
    }
    if (!this._nextValid[vi]) {
      // lookahead = the NEXT block in WALK order: a loop-end block (flags&1)
      // continues at its repeat address (flags&2 = loops; a one-shot ends in
      // silence, so the lookahead is zeroed), any other block continues
      // linearly. A 0x0E register write invalidates a loop-end lookahead
      // (repeat address may have changed) — see writeVoiceReg.
      let nextAddr;
      let silent = false;
      if (v.current_block_flags & 0x01) {
        if (v.current_block_flags & 0x02) nextAddr = v.reg_repeat_address & 0xFFFE;
        else { silent = true; nextAddr = 0; }
      } else {
        nextAddr = (v.current_address + 2) & 0xFFFF;
      }
      if (silent) {
        this._next[vi].fill(0);
      } else {
        this._decodeLookahead(v, nextAddr, this._next[vi]);
      }
      this._nextValid[vi] = 1;
    }

    let volume = 0;
    if (v.reg_adsr_volume !== 0) {              // VERBATIM gating
      let sample;
      if ((this.noise_mode_register >> vi) & 1) {     // dormant (never enabled)
        sample = (this.noise_level << 16) >> 16;
      } else {
        // cubic Hermite at P = sIdx + frac (in-block), taps from the decoded
        // window [3+sIdx-1 .. 3+sIdx+2]; +1/+2 cross into the lookahead for
        // sIdx 26/27 (the SPU gauss window never crosses blocks; the modern
        // path reads ahead with the SAME history hardware would use).
        const sIdx = (v.counter_bits >> 12) & 0x1F;
        const frac = ((v.counter_bits >> 4) & 0xFF) / 256;
        const w = v.current_block_samples;
        const nxt = this._next[vi];
        // taps = samples (sIdx-1..sIdx+2) of the contiguous timeline; +1/+2
        // cross into the lookahead block only at sIdx 27 / 26+27
        const xm1 = w[2 + sIdx];
        const x0 = w[3 + sIdx];
        const x1 = sIdx < 27 ? w[4 + sIdx] : nxt[0];
        const x2 = sIdx < 26 ? w[5 + sIdx] : nxt[sIdx - 26];
        const c1 = 0.5 * (x1 - xm1);
        const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
        const c3 = 1.5 * (x0 - x1) + 0.5 * (x2 - xm1);
        sample = ((c3 * frac + c2) * frac + c1) * frac + x0;
      }
      volume = sample * ((v.reg_adsr_volume << 16 >> 16) / 32768);  // float applyVolume(>>15), s16
    }
    v.last_volume = volume < -0x8000 ? -0x8000 : (volume > 0x7FFF ? 0x7FFF : Math.round(volume));  // int16 like hardware (dormant PM path)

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
      this._nextValid[vi] = 0;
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
    // main volume (float; the game writes 0x3F80 → sweep level 0x7F00 → 0.9922)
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
          if (key_off & 1) { this.voices[vi].keyOff(); this._nextValid[vi] = 0; }
          if (key_on & 1) {
            this.endx_register &= ~(1 << vi);
            this.voices[vi].keyOn();
            this._nextValid[vi] = 0;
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
        this._nextValid[voice] = 0;   // a loop-end lookahead may now be stale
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
