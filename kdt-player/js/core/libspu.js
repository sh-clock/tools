// libspu.js — PsyQ libspu API over the SPU, VERBATIM semantics.
// Ported from the C reference harness libspu_shim.c, which itself replicates:
//  - _SpuSetVoiceAttr (SOTN decomp SpuSetVoiceAttr.c): attribute order and the
//    raw-ADSR-overwrite rule; volume register = value & 0x7FFF | volmode.
//  - SpuSetKey/SpuGetKeyStatus (FFT + lain + rage-racer decomps).
//  - SpuSetCommonAttr (SOTN s_sca.c).
//  - SpuSetReverbModeParam (FFT s_srmp.c): mode change → preset regs + zeroed
//    depths + work-area base; depth-only → vLOUT/vROUT.
//  - SpuClearReverbWorkArea (ps2sdk s_crwa.c): clear 8*workareasize bytes ending
//    at reverb end address 0x7FFFF, halfword start = (0x7FFFF - m) >> 1.

import { SPU_COMMON_MVOLL, SPU_COMMON_MVOLR, SPU_COMMON_MVOLMODEL, SPU_COMMON_MVOLMODER,
         SPU_VOICE_PITCH, SPU_VOICE_WDSA, SPU_VOICE_ADSR_AR, SPU_VOICE_ADSR_DR,
         SPU_VOICE_ADSR_SL, SPU_VOICE_ADSR_SR, SPU_VOICE_ADSR_RR, SPU_VOICE_ADSR_AMODE,
         SPU_VOICE_ADSR_SMODE, SPU_VOICE_ADSR_RMODE, SPU_VOICE_ADSR_ADSR1,
         SPU_VOICE_ADSR_ADSR2, SPU_VOICE_LSAX, SPU_VOICE_VOLL, SPU_VOICE_VOLR,
         SPU_VOICE_VOLMODEL, SPU_VOICE_VOLMODER, SPU_VOICE_SAMPLE_NOTE, SPU_VOICE_NOTE,
         SPU_REV_MODE, SPU_REV_DEPTHL, SPU_REV_DEPTHR, SPU_REV_MODE_MAX,
         KEYSTATUS } from './constants.js';

// PsyQ libspu mode 1 (ROOM) preset — the values the retail game actually
// receives. Register order = 1F801DC0h..1F801DFEh (dAPF1..vRIN). Four
// independent sources agree exactly: nocash psx-spx "Room (size=26C0h
// bytes)", ipatix lv2-psx-reverb "Room" (SPU mem 0x26C0 =
// sd_reverb_area_size[1]), the FFT decomp's PsyQ struct layout, and the
// game's OWN smf_tables.h _spu_rev_param table — which is the LIVE libspu
// table (the linked-in s_srmp.o relocates against it; its mode-1 entry is a
// 17-word [u32 mask][32 u16 registers] record containing exactly these
// values). Indices 24-31: dLDIFF=0, dRDIFF=0, mLAPF1=0x01B4, mRAPF1=0x0136,
// mLAPF2=0x00B8, mRAPF2=0x005C, vLIN=0x8000, vRIN=0x8000. (The previous
// version's values were a local transcription slip — one zero word dropped
// while hand-copying the game table, shifting indices 24-29 two left:
// MIX_DEST_B=0 made the APF2 feedback read (mLAPF2-dAPF2=0-0x5B) fold
// negative and land BELOW the reverb base in VAB sample data — a ~225 ms
// periodic hiss (the work-area sweep period) whenever bank bytes (the
// loaded VAB's tail or residue from a previously loaded bank) reached the
// read window; fixed together with the C harness shim.)
export const REVERB_PRESET_ROOM = Uint16Array.from([
  0x007D, 0x005B, 0x6D80, 0x54B8, 0xBED0, 0x0000, 0x0000, 0xBA80,
  0x5800, 0x5300, 0x04D6, 0x0333, 0x03F0, 0x0227, 0x0374, 0x01EF,
  0x0334, 0x01B5, 0x0000, 0x0000, 0x0000, 0x0000, 0x0000, 0x0000,
  0x0000, 0x0000, 0x01B4, 0x0136, 0x00B8, 0x005C, 0x8000, 0x8000
]);

// Old libspu _spu_rev_startaddr (lain decomp) — reverb work-area bases, 8-byte units.
export const REV_START_ADDR = [0xfffe, 0xfb28, 0xfc18, 0xf6f8, 0xf204, 0xea44, 0xe128, 0xcff8, 0xcff8, 0xf880];
// Old libspu _spu_rev_workareasize (ps2sdk s_rmp1.c) — in 8-byte units.
export const REV_WORKAREA_SIZE = [0x2, 0x4d8, 0x3e8, 0x908, 0xdfc, 0x15bc, 0x1ed8, 0x3008, 0x3008, 0x780];

export class Libspu {
  constructor(spu) {
    this.spu = spu;
    this.reverb_mode = 0;
    this.transfer_addr = 0;
    this._reverb_enabled = 0;
  }

  // ---- transfer ----
  SpuInit() {}
  SpuQuit() {}
  SpuInitMalloc() {}
  SpuSetTransferStartAddr(addr) { this.transfer_addr = addr; }
  SpuSetTransferMode() {}
  SpuWrite(bytes, size) {
    this.spu.writeRam(this.transfer_addr, bytes.subarray(0, size));
    return size;
  }
  SpuIsTransferCompleted() { return 1; }

  // ---- keys ----
  SpuSetKey(on_off, voice_bit) {
    voice_bit &= 0xFFFFFF;
    if (on_off === 1) this.spu.setKeyOn(voice_bit);
    else this.spu.setKeyOff(voice_bit);
  }
  SpuGetKeyStatus(voice_bit) {
    return this.spu.getKeyStatus(voice_bit);
  }

  // ---- voice attributes ----
  _setVoiceAttr(attr) {
    const mask = attr.mask;
    const all = mask === 0;
    for (let voice = 0; voice < 24; voice++) {
      if (!((1 << voice) & attr.voice)) continue;

      if (all || (mask & SPU_VOICE_PITCH))
        this.spu.writeVoiceReg(voice, 0x04, attr.pitch & 0xFFFF);
      if (all || (mask & SPU_VOICE_WDSA))
        this.spu.writeVoiceReg(voice, 0x06, (attr.addr >>> 3) & 0xFFFF);
      if (all || (mask & SPU_VOICE_ADSR_AR)) {
        let var_a1_2 = 0;
        if (all || (mask & SPU_VOICE_ADSR_AMODE)) {
          var_a1_2 = attr.a_mode === 5 ? 0x80 : 0;
        }
        let adsr = this.spu.readVoiceReg(voice, 0x08) & 0x00FF;
        const ar = attr.ar > 0x7F ? 0x7F : attr.ar;
        this.spu.writeVoiceReg(voice, 0x08, (adsr | (((ar | var_a1_2) << 8) & 0xFFFF)) & 0xFFFF);
      }
      if (all || (mask & SPU_VOICE_ADSR_DR)) {
        let adsr = this.spu.readVoiceReg(voice, 0x08) & 0xFF0F;
        const dr = attr.dr > 0xF ? 0xF : attr.dr;
        this.spu.writeVoiceReg(voice, 0x08, (adsr | ((dr << 4) & 0xFFFF)) & 0xFFFF);
      }
      if (all || (mask & SPU_VOICE_ADSR_SL)) {
        let adsr = this.spu.readVoiceReg(voice, 0x08);
        const sl = attr.sl > 0xF ? 0xF : attr.sl;
        this.spu.writeVoiceReg(voice, 0x08, ((adsr & 0xFFF0) | sl) & 0xFFFF);
      }
      if (all || (mask & SPU_VOICE_ADSR_SR)) {
        let var_a1_3 = 0;
        if (all || (mask & SPU_VOICE_ADSR_SMODE)) {
          switch (attr.s_mode) {
            case 1: var_a1_3 = 0; break;
            case 3: var_a1_3 = 0x100; break;
            case 5: var_a1_3 = 0x200; break;
            case 7: var_a1_3 = 0x300; break;
            default: var_a1_3 = 0x100; break;
          }
        }
        let adsr = this.spu.readVoiceReg(voice, 0x0A) & 0x003F;
        const sr = attr.sr > 0x7F ? 0x7F : attr.sr;
        this.spu.writeVoiceReg(voice, 0x0A, (adsr | (((sr | var_a1_3) << 6) & 0xFFFF)) & 0xFFFF);
      }
      if (all || (mask & SPU_VOICE_ADSR_RR)) {
        let var_a1_4 = 0;
        if (all || (mask & SPU_VOICE_ADSR_RMODE)) {
          var_a1_4 = attr.r_mode === 7 ? 0x20 : 0;
        }
        let adsr = this.spu.readVoiceReg(voice, 0x0A) & 0xFFC0;
        const rr = attr.rr > 0x1F ? 0x1F : attr.rr;
        this.spu.writeVoiceReg(voice, 0x0A, (adsr | ((rr | var_a1_4) & 0xFFFF)) & 0xFFFF);
      }
      if (all || (mask & SPU_VOICE_ADSR_ADSR1))
        this.spu.writeVoiceReg(voice, 0x08, attr.adsr1 & 0xFFFF);
      if (all || (mask & SPU_VOICE_ADSR_ADSR2))
        this.spu.writeVoiceReg(voice, 0x0A, attr.adsr2 & 0xFFFF);
      if (all || (mask & SPU_VOICE_LSAX))
        this.spu.writeVoiceReg(voice, 0x0E, (attr.loop_addr >>> 3) & 0xFFFF);
      if (all || (mask & SPU_VOICE_VOLL)) {
        let vol_left = attr.volume.left & 0xFFFF;
        let volmode_left = 0;
        if (all || (mask & SPU_VOICE_VOLMODEL)) {
          switch ((attr.volmode.left << 16) >> 16) {
            case 1: volmode_left = 0x8000; break;
            case 2: volmode_left = 0x9000; break;
            case 3: volmode_left = 0xA000; break;
            case 4: volmode_left = 0xB000; break;
            case 5: volmode_left = 0xC000; break;
            case 6: volmode_left = 0xD000; break;
            case 7: volmode_left = 0xE000; break;
            case 0: default: volmode_left = 0; break;
          }
        }
        if (volmode_left !== 0) {
          const sv = (attr.volume.left << 16) >> 16;
          if (sv >= 0x80) vol_left = 0x7F;
          else if (sv < 0) vol_left = 0;
          else vol_left = attr.volume.left & 0xFFFF;
        }
        this.spu.writeVoiceReg(voice, 0x00, ((vol_left & 0x7FFF) | volmode_left) & 0xFFFF);
      }
      if (all || (mask & SPU_VOICE_VOLR)) {
        let vol_right = attr.volume.right & 0xFFFF;
        let volmode_right = 0;
        if (all || (mask & SPU_VOICE_VOLMODER)) {
          switch ((attr.volmode.right << 16) >> 16) {
            case 1: volmode_right = 0x8000; break;
            case 2: volmode_right = 0x9000; break;
            case 3: volmode_right = 0xA000; break;
            case 4: volmode_right = 0xB000; break;
            case 5: volmode_right = 0xC000; break;
            case 6: volmode_right = 0xD000; break;
            case 7: volmode_right = 0xE000; break;
            case 0: default: volmode_right = 0; break;
          }
        }
        if (volmode_right !== 0) {
          const sv = (attr.volume.right << 16) >> 16;
          if (sv > 0x7F) vol_right = 0x7F;
          else if (sv < 0) vol_right = 0;
          else vol_right = attr.volume.right & 0xFFFF;
        }
        this.spu.writeVoiceReg(voice, 0x02, ((vol_right & 0x7FFF) | volmode_right) & 0xFFFF);
      }
    }
  }
  SpuSetVoiceAttr(attr) { this._setVoiceAttr(attr); }
  SpuSetKeyOnWithAttr(attr) {
    this._setVoiceAttr(attr);
    this.SpuSetKey(1, attr.voice);
  }

  // ---- reverb ----
  SpuSetReverbVoice(on_off, voice_bit) {
    voice_bit &= 0xFFFFFF;
    if (on_off) this.spu.reverb_on_register |= voice_bit;
    else this.spu.reverb_on_register &= ~voice_bit & 0xFFFFFF;
    return this.spu.reverb_on_register;
  }
  SpuGetReverbVoice() { return this.spu.reverb_on_register; }

  SpuSetReverbModeParam(attr) {
    const mask = attr.mask;
    const all = mask === 0;
    let mode_changed = false;

    if (all || (mask & SPU_REV_MODE)) {
      const mode = attr.mode;
      if (mode >= SPU_REV_MODE_MAX) return -1;
      mode_changed = true;
      this.reverb_mode = mode;
      if (mode !== 0) {
        for (let i = 0; i < 32; i++)
          this.spu.writeReverbReg(i, REVERB_PRESET_ROOM[i]);
      } else {
        for (let i = 0; i < 32; i++)
          this.spu.writeReverbReg(i, 0);
      }
    }
    if (mode_changed) {
      this.spu.reverb_regs.vLOUT = 0;
      this.spu.reverb_regs.vROUT = 0;
      this.spu.setReverbWorkAreaBase(REV_START_ADDR[this.reverb_mode] & 0xFFFF);
    } else {
      if (all || (mask & SPU_REV_DEPTHL)) this.spu.reverb_regs.vLOUT = attr.depth.left & 0xFFFF;
      if (all || (mask & SPU_REV_DEPTHR)) this.spu.reverb_regs.vROUT = attr.depth.right & 0xFFFF;
    }
    return 0;
  }

  SpuSetReverb(on_off) {
    this._reverb_enabled = on_off ? 1 : 0;
    this.spu.cnt_reverb_master_enable = this._reverb_enabled;
  }
  SpuSetCommonAttr(attr) {
    if (attr.mask & (SPU_COMMON_MVOLL | SPU_COMMON_MVOLMODEL)) {
      let mvol_mode_left = 0;
      let vol_total_left = attr.mvol.left & 0xFFFF;
      if (attr.mask & SPU_COMMON_MVOLMODEL) {
        switch ((attr.mvolmode.left << 16) >> 16) {
          case 1: mvol_mode_left = 0x8000; break;
          case 2: mvol_mode_left = 0x9000; break;
          case 3: mvol_mode_left = 0xA000; break;
          case 4: mvol_mode_left = 0xB000; break;
          case 5: mvol_mode_left = 0xC000; break;
          case 6: mvol_mode_left = 0xD000; break;
          case 7: mvol_mode_left = 0xE000; break;
          case 0: default: mvol_mode_left = 0; break;
        }
      }
      if (mvol_mode_left !== 0) {
        const sv = (attr.mvol.left << 16) >> 16;
        if (sv >= 0x80) vol_total_left = 0x7F;
        else if (sv < 0) vol_total_left = 0;
        else vol_total_left = attr.mvol.left & 0xFFFF;
      }
      vol_total_left &= 0x7FFF;
      this.spu.writeMainVolume(0, (vol_total_left | mvol_mode_left) & 0xFFFF);
    }
    if (attr.mask & (SPU_COMMON_MVOLR | SPU_COMMON_MVOLMODER)) {
      let mvol_mode_right = 0;
      let vol_total_right = attr.mvol.right & 0xFFFF;
      if (attr.mask & SPU_COMMON_MVOLMODER) {
        switch ((attr.mvolmode.right << 16) >> 16) {
          case 1: mvol_mode_right = 0x8000; break;
          case 2: mvol_mode_right = 0x9000; break;
          case 3: mvol_mode_right = 0xA000; break;
          case 4: mvol_mode_right = 0xB000; break;
          case 5: mvol_mode_right = 0xC000; break;
          case 6: mvol_mode_right = 0xD000; break;
          case 7: mvol_mode_right = 0xE000; break;
          case 0: default: mvol_mode_right = 0; break;
        }
      }
      if (mvol_mode_right !== 0) {
        const sv = (attr.mvol.right << 16) >> 16;
        if (sv > 0x7F) vol_total_right = 0x7F;
        else if (sv < 0) vol_total_right = 0;
        else vol_total_right = attr.mvol.right & 0xFFFF;
      }
      vol_total_right &= 0x7FFF;
      this.spu.writeMainVolume(1, (vol_total_right | mvol_mode_right) & 0xFFFF);
    }
  }
  SpuReserveReverbWorkArea() { return 0; }
  SpuClearReverbWorkArea(mode) {
    if (mode >= SPU_REV_MODE_MAX) return;
    let m, n;
    if (mode) {
      m = 8 * REV_WORKAREA_SIZE[mode];
      n = (0x7FFFF - m) >> 1;
    } else {
      m = 32;
      n = 2097120;
    }
    this.spu.ram.fill(0, n * 2, n * 2 + m);
  }
}

export { KEYSTATUS };
