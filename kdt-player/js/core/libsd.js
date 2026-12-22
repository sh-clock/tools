// libsd.js — Konami libsd sequencer, VERBATIM port from
// silent-hill-decomp src/bodyprog/libsd/{smf_mid.c, smf_io.c, smf_snd.c, smf_main.c}
// (GPL-3.0, shdecompilations/silent-hill-decomp). Function and field names are kept
// identical to the C source; every integer truncation point (u8/u16/s8/s16 field
// assignments, u32 wraparound) is reproduced exactly.
//
// The PsyQ layer (SpuSetVoiceAttr, SpuSetKey, ...) routes through a Libspu instance,
// mirroring the retail layering: libsd → libspu → SPU hardware.

import { PitchTbl, random_tbl } from './tables.js';
import { KEYSTATUS } from './constants.js';
import {
  SD_MAGIC_SEQp, SD_MAGIC_MThd, SD_MAGIC_KDT, SD_MAGIC_KDT1,
  SEQ_NON, SEQ_PLAY, SEQ_STOP, SEQ_END, SEQ_PAUSE,
  SEQ_MODE, SMF_MODE, KDT_MODE, NO_VALUE,
  SD_ALLOC_SLOTS, SD_VAB_SLOTS,
  SPU_VOICE_VOLL, SPU_VOICE_VOLR, SPU_VOICE_VOLMODEL, SPU_VOICE_VOLMODER,
  SPU_VOICE_PITCH, SPU_VOICE_WDSA, SPU_VOICE_ADSR_AMODE, SPU_VOICE_ADSR_ADSR1,
  SPU_VOICE_ADSR_ADSR2,
} from './constants.js';

const u8 = (x) => x & 0xFF;
const u16 = (x) => x & 0xFFFF;
const s8 = (x) => (x << 24) >> 24;
const s16 = (x) => (x << 16) >> 16;
const u32 = (x) => x >>> 0;

// chantype[18] from smf_main.c — # of data bytes per status type
const CHANTYPE = [0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 2, 2, 1, 1, 2, 0, 0, 0];

// sd_reverb_area_size from smf_tables.h
const SD_REVERB_AREA_SIZE = [0x80, 0x26C0, 0x1F40, 0x4840, 0x6FE0, 0xADE0, 0xF6C0, 0x18040, 0x18040, 0x3C00];

// =====================================================================
// VAB structures (byte layout of the on-disc format)
// =====================================================================
export class VabHdr {
  constructor() {
    this.form = 0; this.ver = 0; this.id = 0; this.fsize = 0;
    this.reserved0 = 0; this.ps = 0; this.ts = 0; this.vs = 0;
    this.mvol = 0; this.pan = 0; this.attr1 = 0; this.attr2 = 0; this.reserved1 = 0;
  }
  static read(d, off = 0) {
    const v = new VabHdr();
    const dv = new DataView(d.buffer, d.byteOffset + off, 32);
    v.form = dv.getUint32(0, true); v.ver = dv.getInt32(4, true);
    v.id = dv.getInt32(8, true); v.fsize = dv.getUint32(12, true);
    v.reserved0 = dv.getUint16(16, true); v.ps = dv.getUint16(18, true);
    v.ts = dv.getUint16(20, true); v.vs = dv.getUint16(22, true);
    v.mvol = dv.getUint8(24); v.pan = dv.getUint8(25);
    v.attr1 = dv.getUint8(26); v.attr2 = dv.getUint8(27);
    v.reserved1 = dv.getUint32(28, true);
    return v;
  }
}

export class ProgAtr {
  constructor() { this.tones = 0; this.mvol = 0; this.prior = 0; this.mode = 0; this.mpan = 0; this.reserved0 = 0; this.attr = 0; this.reserved1 = 0; this.reserved2 = 0; }
}

export class VagAtr {
  constructor() {
    this.prior = 0; this.mode = 0; this.vol = 0; this.pan = 0;
    this.center = 0; this.shift = 0; this.min = 0; this.max = 0;
    this.vibW = 0; this.vibT = 0; this.porW = 0; this.porT = 0;
    this.pbmin = 0; this.pbmax = 0; this.reserved1 = 0; this.reserved2 = 0;
    this.adsr1 = 0; this.adsr2 = 0; this.prog = 0; this.vag = 0;
    this.reserved = [0, 0, 0, 0];
  }
}

// SD_VAB_H: VabHdr + ProgAtr[128] + VagAtr[256] — kept as a parsed view over the
// VAB bytes, exactly like the game casts the buffer. Writes (NRPN ADSR edits)
// modify the underlying bytes so all readers see them, like the game's shared buffer.
class SD_VAB_H {
  constructor(bytes) {
    this.bytes = bytes; // Uint8Array of the .VAB file (header part)
    this.vab_h = VabHdr.read(bytes, 0);
    this.vab_prog = new Array(128);
    this.vag_atr = new Array(256);
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    for (let i = 0; i < 128; i++) {
      const p = new ProgAtr();
      const o = 0x20 + i * 16;
      p.tones = dv.getUint8(o); p.mvol = dv.getUint8(o + 1); p.prior = dv.getUint8(o + 2);
      p.mode = dv.getUint8(o + 3); p.mpan = dv.getUint8(o + 4);
      p.attr = dv.getInt16(o + 6, true);
      this.vab_prog[i] = p;
    }
    for (let i = 0; i < 256; i++) {
      const v = new VagAtr();
      const o = 0x820 + i * 32;
      v.prior = dv.getUint8(o); v.mode = dv.getUint8(o + 1); v.vol = dv.getUint8(o + 2); v.pan = dv.getUint8(o + 3);
      v.center = dv.getUint8(o + 4); v.shift = dv.getUint8(o + 5); v.min = dv.getUint8(o + 6); v.max = dv.getUint8(o + 7);
      v.vibW = dv.getUint8(o + 8); v.vibT = dv.getUint8(o + 9); v.porW = dv.getUint8(o + 10); v.porT = dv.getUint8(o + 11);
      v.pbmin = dv.getUint8(o + 12); v.pbmax = dv.getUint8(o + 13);
      v.reserved1 = dv.getUint8(o + 14); v.reserved2 = dv.getUint8(o + 15);
      v.adsr1 = dv.getUint16(o + 16, true); v.adsr2 = dv.getUint16(o + 18, true);
      v.prog = dv.getInt16(o + 20, true); v.vag = dv.getInt16(o + 22, true);
      v.reserved = [dv.getInt16(o + 24, true), dv.getInt16(o + 26, true), dv.getInt16(o + 28, true), dv.getInt16(o + 30, true)];
      this.vag_atr[i] = v;
    }
  }
}

// ---- libsd structures (field names identical to libsd.h) ----
class VAB_H {
  constructor() {
    this.vab_id = -1; this.vh_addr_4 = null; this.vh_size_8 = 0; this.vb_addr_C = null;
    this.vb_start_addr_10 = 0; this.vb_size_14 = 0;
    this.mvol_18 = 0; this.mvoll_19 = 0x7F; this.mvolr_1A = 0x7F; this.mpan_1B = 0x40;
  }
}

class Seqhdr {
  constructor(bytes) {
    // Bounds-clamped reads: the retail driver reads the game's fixed buffer with
    // whatever bytes lie beyond the file (undefined on hardware). We read zeros —
    // deterministic and safe for truncated/corrupt files.
    const rd16 = (o) => o + 1 < bytes.length ? (bytes[o] | (bytes[o + 1] << 8)) : 0;
    const rd32 = (o) => (rd16(o) | (rd16(o + 2) << 16)) >>> 0;
    this.form_0 = [bytes[0] || 0, bytes[1] || 0, bytes[2] || 0, bytes[3] || 0];
    this.size_4 = rd32(4);
    this.tb_8 = rd32(8);
    this.tracks_C = rd32(12);
    this.tr_size_10 = new Array(32);
    for (let i = 0; i < 32; i++) this.tr_size_10[i] = rd16(16 + i * 2);
  }
}

class SMF {
  constructor() {
    this.mf_data_loc_0 = 0; this.mf_loop_point_4 = 0; this.mf_track_length_8 = 0;
    this.mf_track_size_C = 0; this.mf_repeat_ptr_10 = 0;
    this.mf_tempo_14 = 0; this.mf_tempo2_16 = 0;
    this.time_hosei_18 = 0; this.time_hosei_wk_1A = 0;
    this.mf_delta_time_1C = 0; this.mf_delta_time_wk_1E = 0;
    this.mf_eof_flag_20 = 0; this.mf_eof_flag_wk_21 = 0;
    this.mf_loop_count_22 = 0; this.ti_flag_23 = 0;
    this.running_status_flag_24 = 0; this.status_value_25 = 0; this.status_value_wk_26 = 0;
    this.midi_ch_27 = 0;
  }
}

class SMF_SONG {
  constructor() {
    this.tracks_0 = Array.from({ length: 32 }, () => new SMF());
    this.mf_data_ptr2_500 = null; this.mf_data_ptr_504 = null;
    this.sd_seq_vab_id_508 = -1; this.sd_seq_stat_50A = SEQ_NON;
    this.sd_seq_mvoll_50C = 0x7F; this.sd_seq_mvolr_50E = 0x7F;
    this.sd_seq_track_mute_510 = 0; this.sd_seq_start_addr_514 = null;
    this.mf_data_size_518 = 0; this.mf_seq_beat_51C = 0; this.mf_seq_beat_wk_520 = 0;
    this.mf_format_524 = 0; this.mf_tracks_526 = 0; this.mf_division_528 = 0; this.mf_head_len_52A = 0;
    this.smf_seq_flag_52C = 0; this.loop_start_flag_52D = 0; this.smf_beat_stat_52E = 0x10; this.smf_control_stat_52F = 0;
    this.seq_vol_set_flag_530 = 0; this.seq_rev_set_flag_532 = 0; this.seq_wide_flag_534 = 0;
    this.seq_reverb_depth_536 = 0; this.midi_master_vol_538 = 0;
    this.unk_53A = [0, 0];
  }
}

class MIDI {
  constructor() {
    this.prog_no_0 = 0; this.pan_1 = 0; this.mod_2 = 0; this.mvol_3 = 0; this.velo_4 = 0;
    this.express_5 = 0; this.pedal_6 = 0; this.pbend_7 = 0;
    this.l_vol_8 = 0; this.r_vol_C = 0;
    this.bend_mode_10 = 0; this.vol_mode_11 = 0; this.mode_12 = 0; this.before_note_13 = 0;
    this.mod_w_14 = 0; this.mod_time_16 = 0; this.mod_speed_18 = 0; this.mod_add_1A = 0;
    this.mod_depth_1C = 0; this.mod_limit_1E = 0;
    this.mod_mode_20 = 0; this.wide_flag_21 = 0; this.key_pan_22 = 0; this.rev_depth_24 = 0;
    this.nrpn_lsb_25 = 0; this.nrpn_msb_26 = 0; this.data_entry_27 = 0;
    this.porta_28 = 0; this.porta_depth_2A = 0; this.porta_add_2C = 0; this.porta_limit_2E = 0; this.porta_wk_30 = 0;
    this.pitch_32 = 0;
    this.vibcadw_34 = 0; this.vibcadw2_35 = 0; this.vibhc_36 = 0; this.vibc_37 = 0; this.vibcc_38 = 0;
    this.vibhs_39 = 0; this.vibcs_3A = 0; this.vibcad_3B = 0;
    this.vibd_3C = 0; this.vibdm_3E = 0; this.vibad_40 = 0; this.vib_data_42 = 0;
    this.trecadw_44 = 0; this.trecadw2_45 = 0; this.trehc_46 = 0; this.trec_47 = 0;
    this.tred_48 = 0; this.tredm_4A = 0; this.tread_4C = 0; this.tre_data_4E = 0;
    this.trecc_50 = 0; this.trehs_51 = 0; this.trecs_52 = 0; this.trecad_53 = 0;
    this.rdmd_54 = 0; this.rdmo_56 = 0; this.rdms_57 = 0; this.rdmc_58 = 0; this.rdmdm_59 = 0;
    this.bank_change_5A = 0; this.unk_5B = 0;
  }
}

class PORT {
  constructor() {
    this.vc_0 = 0; this.field_1 = 0; this.prog_2 = 0; this.midi_ch_3 = 0;
    this.tone_4 = 0; this.note_6 = 0; this.note_wk_8 = 0; this.fine_A = 0;
    this.l_vol_C = 0; this.r_vol_E = 0;
    this.pvol_10 = 0; this.tvol_11 = 0; this.ppan_12 = 0; this.tpan_13 = 0;
    this.pan_14 = 0; this.stat_16 = 0; this.pitch_18 = 0;
    this.velo_1A = 0; this.pedal_1B = 0; this.bend_max_1C = 0; this.bend_min_1D = 0;
    this.center_1E = 0; this.shift_1F = 0;
    this.vibcadw_20 = 0; this.vibcadw2_21 = 0; this.vibhc_22 = 0; this.vibc_23 = 0;
    this.vibd_24 = 0; this.vibdm_26 = 0; this.vibcc_28 = 0; this.vibhs_29 = 0; this.vibcs_2A = 0; this.vibcad_2B = 0;
    this.vibad_2C = 0; this.vib_data_2E = 0;
    this.trecadw_30 = 0; this.trecadw2_31 = 0; this.trehc_32 = 0; this.trec_33 = 0;
    this.tred_34 = 0; this.tredm_36 = 0; this.trecc_38 = 0; this.trehs_39 = 0; this.trecs_3A = 0; this.trecad_3B = 0;
    this.tread_3C = 0; this.tre_data_3E = 0;
    this.rdmd_40 = 0; this.rdmo_42 = 0; this.rdms_43 = 0; this.rdmc_44 = 0; this.rdmdm_45 = 0;
    this.adsr1_46 = 0; this.adsr2_48 = 0; this.a_mode_4A = 0; this.tremoro_wk_4C = 0;
    this.pbend_wk_4E = 0; this.pbend_50 = 0;
    this.vab_id_52 = 0; this.unk_53 = 0;
  }
}

export class Libsd {
  constructor(libspu) {
    this.libspu = libspu;

    // ---- globals from smf_main.c ----
    this.sd_interrupt_start_flag = false;
    this.sd_keyoff_mode = 0;
    this.sd_mono_st_flag = false;
    this.sd_reverb_mode = 0;
    this.body_partly_size = 0;
    this.sd_reserved_voice = 24;
    this.spu_reverb_sw = 0;
    this.spu_ch_tbl = Array.from({ length: 24 }, (_, i) => 1 << i);
    this.sd_int_flag = false;
    this.sd_int_flag2 = false;
    this.smf_start_flag = false;
    this.sd_timer_sync = 0;
    this.sd_timer_flag = false;
    this.time_flag = 0xC0;
    this.smf_file_no = 0;
    this.print_start = 0;
    this.eof_char = [0xFF, 0x2F, 0x00];

    // ---- globals from smf_io.c ----
    this.smf_midi = Array.from({ length: 2 * 16 }, () => new MIDI());
    this.smf_midi_sound_off = new MIDI();
    this.smf_port = Array.from({ length: 24 }, () => new PORT());
    this.sd_timer_event = 0;
    // s_attr (SpuVoiceAttr used by libsd)
    this.s_attr = this._newAttr();

    // ---- globals from smf_mid.c ----
    this.smf_song = [new SMF_SONG(), new SMF_SONG()];

    // ---- globals from smf_snd.c ----
    this.vab_h = Array.from({ length: SD_VAB_SLOTS }, () => new VAB_H());
    this.sd_vb_malloc_rec = new Uint8Array(136);
    this.sd_seq_loop_mode = 0;
    this.sd_tick_mode = 4096;
    this.sd_spu_alloc = Array.from({ length: SD_ALLOC_SLOTS }, () => ({ addr_0: 0, size_4: 0 }));

    // debug/event hooks (game nullsubs)
    this.onNoteOn = null;   // (voice, note, chan, volL, volR)
    this.onKeyOff = null;   // (chan, note)
    this.onMidiInfo = null; // (type, chan, value)
    this.onAutoKeyOff = null;
  }

  _newAttr() {
    return {
      mask: 0, voice: 0, volume_mode: 0,
      volume: { left: 0, right: 0 },
      volmode: { left: 0, right: 0 },
      pitch: 0, note: 0, sample_note: 0, addr: 0, loop_addr: 0,
      a_mode: 0, s_mode: 0, r_mode: 0,
      ar: 0, dr: 0, sr: 0, rr: 0, sl: 0,
      adsr1: 0, adsr2: 0,
    };
  }

  // PsyQ routing
  _SpuSetVoiceAttr(a) { this.libspu.SpuSetVoiceAttr(a); }
  _SpuSetKeyOnWithAttr(a) { this.libspu.SpuSetKeyOnWithAttr(a); }
  _SpuSetKey(on, bits) { this.libspu.SpuSetKey(on, bits); }
  _SpuGetKeyStatus(bits) { return this.libspu.SpuGetKeyStatus(bits); }
  _SpuGetReverbVoice() { return this.libspu.SpuGetReverbVoice(); }
  _SpuSetReverbVoice(on, bits) { return this.libspu.SpuSetReverbVoice(on, bits); }
  _SpuSetReverbModeParam(a) { return this.libspu.SpuSetReverbModeParam(a); }
  _SpuSetReverb(on) { this.libspu.SpuSetReverb(on); }
  _SpuSetCommonAttr(a) { this.libspu.SpuSetCommonAttr(a); }
  _SpuReserveReverbWorkArea(on) { return this.libspu.SpuReserveReverbWorkArea(on); }
  _SpuClearReverbWorkArea(mode) { this.libspu.SpuClearReverbWorkArea(mode); }
  _SpuInitMalloc(n, rec) { this.libspu.SpuInitMalloc(n, rec); }
  _SpuSetTransferStartAddr(a) { this.libspu.SpuSetTransferStartAddr(a); }
  _SpuWrite(bytes, size) { return this.libspu.SpuWrite(bytes, size); }
  _SpuIsTransferCompleted(mode) { return this.libspu.SpuIsTransferCompleted(mode); }

  set_note_on(arg0, arg1, arg2, arg3, arg4) {
    if (this.onNoteOn) this.onNoteOn(arg0, arg1, arg2, arg3, arg4);
  }
  set_midi_info(type, midiChannel, value) {
    if (this.onMidiInfo) this.onMidiInfo(type, midiChannel, value);
  }
  func_800485C0(idx) { if (this.onAutoKeyOff) this.onAutoKeyOff(idx); }

  // =====================================================================
  // smf_snd.c
  // =====================================================================
  tone_adsr_mem(vab_id) {
    const vabData = this.vab_h[vab_id].vh_addr_4;
    const vabHdr = vabData.vab_h;
    for (let progIdx = 0; progIdx < vabHdr.ps; progIdx++) {
      for (let vagIdx = 0; vagIdx < 16; vagIdx++) {
        const vagAtr = vabData.vag_atr[(progIdx * 16) + vagIdx];
        vagAtr.reserved[0] = vagAtr.adsr1;
        vagAtr.reserved[1] = vagAtr.adsr2;
      }
    }
  }

  tone_adsr_back(vab_id) {
    const vabData = this.vab_h[vab_id].vh_addr_4;
    const vabHdr = vabData.vab_h;
    for (let progIdx = 0; progIdx < vabHdr.ps; progIdx++) {
      for (let vagIdx = 0; vagIdx < 16; vagIdx++) {
        const vagAtr = vabData.vag_atr[(progIdx * 16) + vagIdx];
        vagAtr.adsr1 = vagAtr.reserved[0];
        vagAtr.adsr2 = vagAtr.reserved[1];
      }
    }
  }

  sd_alloc_sort() {
    let lastSlotIdx;
    for (lastSlotIdx = 0; lastSlotIdx < SD_ALLOC_SLOTS; lastSlotIdx++) {
      if (this.sd_spu_alloc[lastSlotIdx].addr_0 === 0) break;
    }
    for (let frontIdx = 0; frontIdx < lastSlotIdx; frontIdx++) {
      for (let backIdx = lastSlotIdx - 1; frontIdx < backIdx; backIdx--) {
        if (this.sd_spu_alloc[frontIdx].addr_0 > this.sd_spu_alloc[backIdx].addr_0) {
          const t = this.sd_spu_alloc[frontIdx];
          this.sd_spu_alloc[frontIdx] = this.sd_spu_alloc[backIdx];
          this.sd_spu_alloc[backIdx] = t;
        }
      }
    }
  }

  SdSpuMalloc(size) {
    let i;
    let addr = 0x1010;
    if (this.sd_spu_alloc[0].addr_0 === 0) {
      if (addr + size < 0x80000 - SD_REVERB_AREA_SIZE[this.sd_reverb_mode]) {
        this.sd_spu_alloc[0].addr_0 = addr;
        this.sd_spu_alloc[0].size_4 = size;
        this.sd_alloc_sort();
        return addr;
      }
      return -1;
    }
    for (i = 0; i < 16; i++) {
      if (this.sd_spu_alloc[i].size_4 === 0) {
        if ((addr + size) < (0x80000 - SD_REVERB_AREA_SIZE[this.sd_reverb_mode])) {
          this.sd_spu_alloc[i].addr_0 = addr;
          this.sd_spu_alloc[i].size_4 = size;
          this.sd_alloc_sort();
          return addr;
        }
        return -1;
      }
      if (this.sd_spu_alloc[i + 1].size_4 !== 0) {
        let bytesToNextAlloc = this.sd_spu_alloc[i + 1].addr_0 - (addr + this.sd_spu_alloc[i].size_4);
        if (bytesToNextAlloc >= size) {
          bytesToNextAlloc = this.sd_spu_alloc[i].size_4;
          let j = i;
          for (; j < 16; j++) {
            if (this.sd_spu_alloc[j].size_4 !== 0) continue;
            this.sd_spu_alloc[j].addr_0 = addr + bytesToNextAlloc;
            this.sd_spu_alloc[j].size_4 = size;
            break;
          }
          if (j !== 0x10) { this.sd_alloc_sort(); return addr; }
          return -1;
        }
      }
      addr = this.sd_spu_alloc[i].addr_0 + this.sd_spu_alloc[i].size_4;
    }
    this.sd_alloc_sort();
    return addr;
  }

  SdSpuMallocWithStartAddr(addr, size) {
    let i;
    if (addr < 0x1010 || addr >= 0x80000 || (addr + size) >= 0x80000) {
      return -1;
    }
    if (this.sd_spu_alloc[0].addr_0 === 0) {
      if ((addr + size) < (0x80000 - SD_REVERB_AREA_SIZE[this.sd_reverb_mode])) {
        this.sd_spu_alloc[0].addr_0 = addr;
        this.sd_spu_alloc[0].size_4 = size;
        this.sd_alloc_sort();
        return addr;
      }
      return -1;
    }
    for (i = 0; i < 16; i++) {
      if (i === 0 && addr < this.sd_spu_alloc[i].addr_0) {
        if (this.sd_spu_alloc[i].addr_0 < addr + size) return -1;
        let j = i;
        for (; j < 16; j++) {
          if (this.sd_spu_alloc[j].size_4 !== 0) continue;
          this.sd_spu_alloc[j].addr_0 = addr;
          this.sd_spu_alloc[j].size_4 = size;
          break;
        }
        if (j !== 16) break;
        else return -1;
      } else {
        if (addr < this.sd_spu_alloc[i].addr_0) continue;
      }
      if (this.sd_spu_alloc[i].addr_0 === addr) {
        this.sd_spu_alloc[i].addr_0 = addr;
        this.sd_spu_alloc[i].size_4 = size;
        return addr;
      }
      if (this.sd_spu_alloc[i + 1].size_4 === 0) {
        if ((addr + size) < (0x80000 - SD_REVERB_AREA_SIZE[this.sd_reverb_mode])) {
          this.sd_spu_alloc[i + 1].addr_0 = addr;
          this.sd_spu_alloc[i + 1].size_4 = size;
          break;
        }
        return -1;
      }
      if (this.sd_spu_alloc[i].addr_0 < addr && addr < this.sd_spu_alloc[i + 1].addr_0) {
        if (addr < this.sd_spu_alloc[i].addr_0 + this.sd_spu_alloc[i].size_4) return -1;
        const end_addr = addr + size;
        if (this.sd_spu_alloc[i + 1].addr_0 < end_addr) return -1;
        let j = i;
        for (; j < 16; j++) {
          if (this.sd_spu_alloc[j].size_4 !== 0) continue;
          this.sd_spu_alloc[j].addr_0 = addr;
          this.sd_spu_alloc[j].size_4 = size;
          break;
        }
        if (j !== 16) break;
        else return -1;
      }
    }
    this.sd_alloc_sort();
    return addr;
  }

  SdSpuFree(addr) {
    for (let i = 0; i < SD_ALLOC_SLOTS; i++) {
      if (this.sd_spu_alloc[i].addr_0 !== addr) continue;
      for (; i < SD_ALLOC_SLOTS; i++) {
        this.sd_spu_alloc[i].size_4 = this.sd_spu_alloc[i + 1] ? this.sd_spu_alloc[i + 1].size_4 : 0;
        this.sd_spu_alloc[i].addr_0 = this.sd_spu_alloc[i + 1] ? this.sd_spu_alloc[i + 1].addr_0 : 0;
        if (!this.sd_spu_alloc[i].addr_0) break;
      }
      this.sd_alloc_sort();
      return;
    }
  }

  SdWorkInit() {
    for (let i = 0; i < SD_VAB_SLOTS; i++) {
      this.vab_h[i].vab_id = NO_VALUE;
      this.vab_h[i].mvoll_19 = 0x7F;
      this.vab_h[i].mvolr_1A = 0x7F;
      this.vab_h[i].mpan_1B = 0x40;
      this.sd_spu_alloc[i].size_4 = 0;
      this.sd_spu_alloc[i].addr_0 = 0;
    }
    for (let i = 0; i < 2; i++) {
      this.smf_song[i].sd_seq_vab_id_508 = NO_VALUE;
      this.smf_song[i].sd_seq_stat_50A = SEQ_NON;
      this.smf_song[i].sd_seq_mvolr_50E = 0x7F;
      this.smf_song[i].sd_seq_mvoll_50C = 0x7F;
    }
    this.sd_tick_mode = 4096;
  }

  SdInit() {
    this.sound_off();
    this.SdWorkInit();
    this._SpuInitMalloc(16, this.sd_vb_malloc_rec);
  }

  SdSetTickMode(tick_mode) { this.sd_tick_mode = tick_mode; }
  SdSetStereo() { this.sd_mono_st_flag = false; }
  SdSetMono() { this.sd_mono_st_flag = true; }
  SdSetReservedVoice(voices) {
    if (voices >= 0x19) return -1;
    if (voices === 0) return -1;
    this.sd_reserved_voice = voices;
    return voices;
  }
  SdSetAutoKeyOffMode(mode) { this.sd_keyoff_mode = mode; }

  SdUtSetReverbType(type) {
    const r_attr = { mask: 0x01 /*SPU_REV_MODE*/, mode: type };
    if (this._SpuSetReverbModeParam(r_attr)) return -1;
    this.sd_reverb_mode = type;
    return type;
  }

  SdUtSetReverbDepth(ldepth, rdepth) {
    const r_attr = {
      mask: 0x06, // SPU_REV_DEPTHL | SPU_REV_DEPTHR
      depth: { left: (ldepth << 0x10) >> 8, right: (rdepth << 0x10) >> 8 },
    };
    this._SpuSetReverbModeParam(r_attr);
  }

  SdUtReverbOn() {
    this._SpuReserveReverbWorkArea(1);
    this._SpuSetReverb(1);
  }

  SdUtReverbOff() {
    this.sd_reverb_mode = 0;
    this._SpuSetReverb(0);
  }

  SdSetMVol(voll, volr) {
    const attr = {
      mask: 0x0F, // MVOLL|MVOLR|MVOLMODEL|MVOLMODER
      mvol: { left: (voll << 7) & 0xFFFF, right: (volr << 7) & 0xFFFF },
      mvolmode: { left: 0, right: 0 },
    };
    this._SpuSetCommonAttr(attr);
  }

  SdVabOpenHeadSticky(bytes, vabid, sbaddr) {
    this.body_partly_size = 0;
    if (bytes[0] !== 0x70) return -1;
    let i = 0;
    if (vabid === -1) {
      while (true) {
        if (this.vab_h[i].vab_id === -1) break;
        i++;
        if (i >= 0x10) return -1;
      }
    } else {
      i = vabid;
      if (i >= 0x10) return -1;
      if (this.vab_h[i].vab_id !== -1) {
        this.SdSpuFree(this.vab_h[i].vb_start_addr_10);
      }
    }
    const p = this.vab_h[i];
    const sd_vab_h = new SD_VAB_H(bytes);
    p.vab_id = i;
    p.vh_addr_4 = sd_vab_h;
    p.vh_size_8 = 0xA20 + (sd_vab_h.vab_h.ps * 0x200);
    p.vb_size_14 = (sd_vab_h.vab_h.fsize - p.vh_size_8) | 0;
    p.mvol_18 = sd_vab_h.vab_h.mvol;
    p.mpan_1B = sd_vab_h.vab_h.pan;
    p.vb_start_addr_10 = sbaddr;
    p.vb_start_addr_10 = this.SdSpuMallocWithStartAddr(sbaddr, p.vb_size_14);
    if (p.vb_start_addr_10 === -1) return -1;
    this.tone_adsr_mem(i);
    return i;
  }

  SdVabTransBody(bytes, vabid) {
    if (vabid < 0) return -1;
    const vab_h_id = this.vab_h[vabid].vab_id;
    if (vab_h_id >= 0 && vab_h_id === vabid) {
      this._SpuSetTransferStartAddr(this.vab_h[vabid].vb_start_addr_10);
      if (this._SpuWrite(bytes, this.vab_h[vabid].vb_size_14) === this.vab_h[vabid].vb_size_14) {
        this.vab_h[vabid].vb_addr_C = bytes;
        return vab_h_id;
      }
    }
    return -1;
  }

  SdVabClose(vab_id) {
    if (this.vab_h[vab_id].vab_id !== -1) {
      this.SdSpuFree(this.vab_h[vab_id].vb_start_addr_10);
      this.vab_h[vab_id].vab_id = -1;
    }
  }

  SdAutoKeyOffCheck() {
    let voices = 0;
    if (this.sd_keyoff_mode === 0) {
      for (let vo = 0; vo < this.sd_reserved_voice; vo++) {
        if (this.smf_port[vo].stat_16 !== 0 &&
            this._SpuGetKeyStatus(this.spu_ch_tbl[vo]) === KEYSTATUS.SPU_ON_ENV_OFF) {
          if (this.smf_port[vo].stat_16 >= 2) {
            voices |= this.spu_ch_tbl[vo];
            this._SpuSetKey(0, this.spu_ch_tbl[vo]);
            this.smf_port[vo].stat_16 = 0;
            this.func_800485C0(vo);
          } else {
            this.smf_port[vo].stat_16++;
          }
        }
      }
    }
    if (voices !== 0) {
      this._SpuSetKey(0, voices);
    }
  }

  SdSeqOpen(bytes, vab_id) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    const magic = dv.getUint32(0, true);
    if (magic !== SD_MAGIC_SEQp && magic !== SD_MAGIC_MThd && magic !== SD_MAGIC_KDT && magic !== SD_MAGIC_KDT1) {
      return -1;
    }
    for (let i = 0; i < 2; i++) {
      if (this.smf_song[i].sd_seq_vab_id_508 === -1) {
        this.smf_song[i].sd_seq_stat_50A = SEQ_STOP;
        this.smf_song[i].sd_seq_start_addr_514 = bytes;
        this.smf_song[i].sd_seq_vab_id_508 = vab_id;
        return i;
      }
    }
    return -1;
  }

  SdSeqPlay(seq_access_num, play_mode, l_count) {
    if (seq_access_num === -1) return;
    if (this.smf_song[seq_access_num].sd_seq_vab_id_508 === -1) return;
    this.sd_seq_loop_mode = l_count;
    this.smf_song[seq_access_num].mf_data_size_518 = 0x10000;
    this.smf_song[seq_access_num].mf_data_ptr_504 = this.smf_song[seq_access_num].sd_seq_start_addr_514;
    this.midi_file_out(seq_access_num);
    if (!play_mode) {
      this.smf_song[seq_access_num].sd_seq_stat_50A = SEQ_PAUSE;
    } else {
      this.smf_start_flag = true;
      this.smf_song[seq_access_num].sd_seq_stat_50A = SEQ_PLAY;
    }
  }

  SdSeqStop(seq_access_num) {
    if (seq_access_num === NO_VALUE) return;
    if (this.smf_song[seq_access_num].sd_seq_vab_id_508 !== NO_VALUE) {
      this.midi_smf_stop(seq_access_num);
      this.sound_seq_off(seq_access_num);
      this.smf_song[seq_access_num].sd_seq_mvolr_50E = 127;
      this.smf_song[seq_access_num].sd_seq_mvoll_50C = 127;
      this.smf_song[seq_access_num].sd_seq_stat_50A = SEQ_STOP;
    }
  }

  SdSeqClose(seq_access_num) {
    if (seq_access_num === NO_VALUE) return;
    if (this.smf_song[seq_access_num].sd_seq_vab_id_508 !== NO_VALUE) {
      this.tone_adsr_back(this.smf_song[seq_access_num].sd_seq_vab_id_508);
      this.smf_song[seq_access_num].sd_seq_vab_id_508 = NO_VALUE;
      this.smf_song[seq_access_num].sd_seq_stat_50A = SEQ_NON;
      this.smf_song[seq_access_num].sd_seq_mvolr_50E = 127;
      this.smf_song[seq_access_num].sd_seq_mvoll_50C = 127;
    }
  }


  SdSeqSetVol(seq_access_num, voll, volr) {
    this.smf_song[seq_access_num].sd_seq_mvoll_50C = voll & 0x7F;
    this.smf_song[seq_access_num].sd_seq_mvolr_50E = volr & 0x7F;
    if (this.smf_song[seq_access_num].sd_seq_stat_50A !== SEQ_STOP) {
      this.smf_song[seq_access_num].seq_vol_set_flag_530 = 1;
    }
  }

  SdSetTempo(seq_access_num, tempo) {
    for (let a = 0; a < this.smf_song[seq_access_num].mf_tracks_526; a++) {
      this.smf_song[seq_access_num].tracks_0[a].mf_tempo2_16 = u16(tempo);
      this.smf_song[seq_access_num].tracks_0[a].mf_tempo_14 = u16(tempo);
    }
  }

  SdGetTempo(seq_access_num) {
    return this.smf_song[seq_access_num].tracks_0[0].mf_tempo2_16;
  }

  SdSetMidiVol(seq_access_num, midi_ch, vol) {
    this.control_change(midi_ch + (seq_access_num * 16), 7, vol & 0x7F);
  }
  SdSetMidiExpress(seq_access_num, midi_ch, expression) {
    this.control_change(midi_ch + (seq_access_num * 16), 11, expression & 0x7F);
  }
  SdGetMidiVol(seq_access_num, midi_ch) { return this.smf_midi[midi_ch + (seq_access_num * 16)].mvol_3; }

  midi_smf_stat(access_no) {
    for (let tr = 0; tr < this.smf_song[access_no].mf_tracks_526; tr++) {
      if (this.smf_song[access_no].tracks_0[tr].mf_eof_flag_20 !== 1) return SEQ_PLAY;
    }
    return SEQ_END;
  }

  SdGetSeqPlayStatus(access_num) {
    if (this.smf_song[access_num].sd_seq_stat_50A === SEQ_PLAY && this.midi_smf_stat(access_num) === SEQ_END) {
      this.smf_song[access_num].sd_seq_stat_50A = SEQ_END;
    }
    return this.smf_song[access_num].sd_seq_stat_50A;
  }

  SdGetSeqBeat(seq_access_num) {
    if (seq_access_num >= 0) {
      if (this.smf_song[seq_access_num].mf_seq_beat_51C === 0) return 0;
      return Math.floor(this.smf_song[seq_access_num].mf_seq_beat_51C / 60);
    }
    return -1;
  }

  // =====================================================================
  // smf_mid.c
  // =====================================================================
  MemCmp(src, des, num) {
    // src: array of 4 char codes or bytes; des: Uint8Array at loc
    if (num === 0) return -1;
    let i = 0;
    while (--num) {
      if (src[i] !== des[i]) break;
      i++;
    }
    return src[i] - des[i];
  }

  readMThd(loc) {
    const song = this.smf_song[this.smf_file_no];
    const MThd = [0x4D, 0x54, 0x68, 0x64];
    while (true) {
      if (this.MemCmp(MThd, song.mf_data_ptr_504.subarray(loc, loc + 4), 4) === 0) return loc + 4;
      if (song.mf_data_size_518 < ++loc) return -1;
    }
  }

  readMTrk(loc) {
    const song = this.smf_song[this.smf_file_no];
    const MTrk = [0x4D, 0x54, 0x72, 0x6B];
    while (true) {
      if (this.MemCmp(MTrk, song.mf_data_ptr_504.subarray(loc, loc + 4), 4) === 0) return loc + 4;
      if (song.mf_data_size_518 < ++loc) return -1;
    }
  }

  readEOF(loc) {
    const song = this.smf_song[this.smf_file_no];
    const eof = this.eof_char;
    while (true) {
      if (loc + 3 <= song.mf_data_ptr_504.length &&
          this.MemCmp(eof, song.mf_data_ptr_504.subarray(loc, loc + 3), 3) === 0) return loc + 3;
      if (song.mf_data_size_518 < ++loc) return -1;
    }
  }

  egetc(p) {
    const song = this.smf_song[this.smf_file_no];
    if (p.mf_data_loc_0 >= song.mf_data_ptr_504.length) {
      // C reads out of bounds here; we treat it as EOF (only reachable with malformed files)
      p.mf_eof_flag_20 = 1;
      return -1;
    }
    const data = song.mf_data_ptr_504[p.mf_data_loc_0];
    p.mf_data_loc_0++;
    if (song.mf_data_size_518 < p.mf_data_loc_0) {
      p.mf_eof_flag_20 = 1;
      return -1;
    }
    return data;
  }

  readvarinum(p) {
    let c = this.egetc(p);
    if (c === 0) return 0;
    if (c === -1) { p.mf_eof_flag_20 = 1; return 0; }
    let value = c;
    if (c & 0x80) {
      value = c & 0x7F;
      do {
        c = this.egetc(p);
        value = (value << 7) + (c & 0x7F);
      } while (c & 0x80 && c !== -1);
    }
    return value >>> 0;
  }

  read32bit(p) {
    const c1 = this.egetc(p), c2 = this.egetc(p), c3 = this.egetc(p), c4 = this.egetc(p);
    return (((((c1 << 8) + c2) << 8) + c3) << 8) | c4;
  }

  read16bit(p) {
    const c1 = this.egetc(p), c2 = this.egetc(p);
    return u16((c1 << 8) | c2);
  }

  readheader(file_no) {
    const p = this.smf_song[file_no].tracks_0[0];
    this.smf_file_no = file_no;
    const song = this.smf_song[file_no];
    song.loop_start_flag_52D = 0;
    song.mf_seq_beat_51C = 0;
    song.smf_beat_stat_52E = 0x10;
    song.smf_control_stat_52F = 0;
    song.mf_seq_beat_wk_520 = 0;

    let tmpp = 0;
    switch (song.smf_seq_flag_52C) {
      case SMF_MODE: {
        let loc = this.readMThd(0);
        if (loc === -1) return 0;
        p.mf_data_loc_0 = loc;
        song.mf_head_len_52A = this.read32bit(p);
        song.mf_format_524 = this.read16bit(p);
        song.mf_tracks_526 = this.read16bit(p);
        if (song.mf_tracks_526 > 32) song.mf_tracks_526 = 32;
        song.mf_division_528 = this.read16bit(p);
        if (song.mf_format_524 === 0) {
          song.mf_data_size_518 = 0x10000;
          song.mf_data_size_518 = this.readEOF(0);
          p.mf_track_size_C = song.mf_data_size_518;
        } else {
          song.mf_data_size_518 = 0x10000;
          for (let tr = 0; tr < song.mf_tracks_526; tr++) {
            tmpp = this.readEOF(tmpp);
            p.mf_track_size_C = tmpp;
          }
          song.mf_data_size_518 = tmpp;
        }
        break;
      }
      case SEQ_MODE:
        p.mf_data_loc_0 = 8;
        song.mf_division_528 = this.read16bit(p);
        song.mf_format_524 = 0;
        song.mf_tracks_526 = 1;
        song.mf_data_size_518 = 0x10000;
        song.mf_data_size_518 = this.readEOF(0);
        {
          let tempo = this.read32bit(p) >>> 8;
          tempo = Math.trunc(60000000 / tempo);
          tempo = Math.trunc((100 * tempo) / 115);
          if (tempo > 255) tempo = 255;
          switch (song.mf_division_528) {
            case 60: case 24: tempo = Math.trunc(tempo / 2); break;
            case 30: tempo = Math.trunc(tempo / 4); break;
          }
          p.mf_tempo2_16 = u16(tempo & 0xFF);
          p.mf_tempo_14 = u16(tempo & 0xFF);
        }
        this.egetc(p);
        break;

      case KDT_MODE: {
        const seqh = new Seqhdr(song.mf_data_ptr_504);
        song.mf_division_528 = u16(seqh.tb_8);
        song.mf_tracks_526 = u16(seqh.tracks_C);
        if (song.mf_tracks_526 > 32) song.mf_tracks_526 = 32;
        song.mf_data_size_518 = seqh.size_4 | 0;
        song.mf_format_524 = 1;
        break;
      }
    }

    if (song.mf_division_528 >= 96) this.time_flag = song.mf_division_528;
    else this.time_flag = 0;
    this.time_flag = song.mf_division_528;
    return 1;
  }

  metaevent(p, type) {
    const song = this.smf_song[this.smf_file_no];
    switch (type) {
      case 0x2F:
        p.mf_eof_flag_20 = 1;
        this.egetc(p);
        break;
      case 0x51: {
        let tempo;
        if (song.smf_seq_flag_52C === SMF_MODE) {
          tempo = this.read32bit(p) & 0xFFFFFF;
        } else {
          tempo = this.egetc(p) << 0x10;
          tempo = tempo | (this.egetc(p) << 8);
          tempo = tempo | this.egetc(p);
        }
        tempo = Math.trunc(60000000 / tempo);
        tempo = Math.trunc((100 * tempo) / 115);
        if (tempo > 255) tempo = 255;
        switch (song.mf_division_528) {
          case 60: case 24: tempo = Math.trunc(tempo / 2); break;
          case 30: tempo = Math.trunc(tempo / 4); break;
        }
        for (let a = 0; a < song.mf_tracks_526; a++) {
          song.tracks_0[a].mf_tempo2_16 = u16(tempo);
          song.tracks_0[a].mf_tempo_14 = u16(tempo);
        }
        break;
      }
      case 0x54:
        for (let i = 0; i < 6; i++) this.egetc(p);
        break;
      case 0x58:
        this.egetc(p);
        this.read32bit(p);
        break;
      case 0x59:
        this.egetc(p); this.egetc(p); this.egetc(p);
        break;
      default: {
        const len = this.readvarinum(p);
        p.mf_data_loc_0 += len;
        break;
      }
    }
  }

  sysex(p) {
    let cou = 0;
    const len = this.readvarinum(p);
    do {
      cou++;
      if ((this.egetc(p) & 0xFF) === 0xF7) break;
    } while (cou < len);
  }

  chanmessage(p, status, c1, c2) {
    const song = this.smf_song[this.smf_file_no];
    const chan = u8((status & 0xF) | (this.smf_file_no * 0x10));
    switch (status & 0xF0) {
      case 0x80: this.key_off(chan, c1, c2); break;
      case 0x90:
        if (c2 !== 0) this.key_on(chan, c1, c2);
        else this.key_off(chan, c1, 0);
        break;
      case 0xA0: this.key_press(chan, c1, c2); break;
      case 0xB0: {
        if (c1 === 0x63) {
          if (c2 === 0x14) {
            if (song.smf_seq_flag_52C === KDT_MODE) {
              song.loop_start_flag_52D = song.smf_seq_flag_52C;
            } else if (song.mf_format_524 !== 0) {
              for (let i = 0; i < song.mf_tracks_526; i++) {
                const pp = song.tracks_0[i];
                pp.mf_loop_count_22 = c2;
                pp.mf_eof_flag_wk_21 = pp.mf_eof_flag_20;
                pp.status_value_wk_26 = pp.status_value_25;
                pp.mf_loop_point_4 = pp.mf_data_loc_0;
                pp.mf_delta_time_wk_1E = pp.mf_delta_time_1C;
                pp.time_hosei_wk_1A = pp.time_hosei_18;
              }
              song.mf_seq_beat_wk_520 = song.mf_seq_beat_51C;
            } else {
              p.mf_loop_count_22 = 0x7F;
              p.mf_loop_point_4 = p.mf_data_loc_0;
            }
          } else if (c2 === 0x1E) {
            if (song.smf_seq_flag_52C === KDT_MODE) {
              song.loop_start_flag_52D = 1;
            } else {
              if (p.mf_loop_count_22 !== 0) {
                if (p.mf_loop_count_22 < 0x7F) p.mf_loop_count_22 = u8(p.mf_loop_count_22 - 1);
                if (song.mf_format_524 !== 0) {
                  for (let i = 0; i < song.mf_tracks_526; i++) {
                    const pp = song.tracks_0[i];
                    pp.mf_eof_flag_20 = pp.mf_eof_flag_wk_21;
                    pp.status_value_25 = pp.status_value_wk_26;
                    pp.mf_data_loc_0 = pp.mf_loop_point_4;
                    pp.mf_delta_time_1C = pp.mf_delta_time_wk_1E;
                    pp.time_hosei_18 = pp.time_hosei_wk_1A;
                  }
                  song.mf_seq_beat_51C = song.mf_seq_beat_wk_520;
                } else {
                  p.mf_data_loc_0 = p.mf_loop_point_4;
                }
              }
            }
          }
        }
        if (c1 === 6) {
          if (this.smf_midi[chan].nrpn_msb_26 === 0x14) {
            if (song.mf_format_524 !== 0) {
              for (let i = 0; i < song.mf_tracks_526; i++) {
                song.tracks_0[i].mf_loop_count_22 = c2;
              }
            } else {
              p.mf_loop_count_22 = c2;
              break;
            }
          }
        }
        this.control_change(chan, c1, c2);
        break;
      }
      case 0xE0: this.pitch_bend(chan, c1, c2); break;
      case 0xC0: this.program_change(chan, c1); break;
      case 0xD0: this.chan_press(chan, c1); break;
    }
  }

  readtrack(p) {
    let c1 = 0, c2 = 0;
    const type = this.egetc(p);
    let stat;
    if ((type & 0x80) === 0) {
      stat = p.status_value_25;
      p.running_status_flag_24 = 1;
    } else {
      if (type !== 0xFF) p.status_value_25 = u8(type);
      stat = type;
      p.running_status_flag_24 = 0;
    }
    const needed = CHANTYPE[(stat >> 4) & 0xF];
    if (needed !== 0) {
      if (p.running_status_flag_24 !== 0) c1 = type;
      else c1 = this.egetc(p);
      if (needed === 2) c2 = this.egetc(p);
      this.chanmessage(p, stat, c1, c2);
      return 0;
    }
    if (type !== 0xF0) {
      if (type === 0xFF) {
        const c = this.egetc(p);
        this.metaevent(p, c);
      }
      return 0;
    }
    this.sysex(p);
    return 0;
  }

  readtrack2(p) {
    const song = this.smf_song[this.smf_file_no];
    let c1 = 0;
    const c = this.egetc(p);
    if (!(c & 0x80)) {
      c1 = this.egetc(p);
      if ((c1 & 0x7F) !== 0) {
        this.key_on(p.midi_ch_27, c & 0x7F, c1 & 0x7F);
      } else {
        this.key_off(p.midi_ch_27, c & 0x7F, 0);
      }
      p.status_value_25 = u8(c);
    } else {
      switch (c & 0x7F) {
        case 0x4A:
          this.key_off(p.midi_ch_27, p.status_value_25, 0);
          return 0;
        case 0x4B:
          this.key_off(p.midi_ch_27, p.status_value_25, 0);
          return 1;
        case 0x47: {
          c1 = this.egetc(p);
          for (let tr = 0; tr < song.mf_tracks_526; tr++) {
            const tempo = ((c1 & 0x7F) * 2) + 2;
            this.smf_song[(p.midi_ch_27 >> 4)].tracks_0[tr].mf_tempo2_16 = u16(tempo);
          }
          break;
        }
        case 0x48:
          c1 = this.egetc(p);
          this.pitch_bend(p.midi_ch_27, 0, c1 & 0x7F);
          break;
        case 0x49:
          c1 = this.egetc(p);
          this.program_change(p.midi_ch_27, c1 & 0x7F);
          break;
        case 0x46:
          c1 = this.egetc(p);
          p.midi_ch_27 = u8((c1 & 0xF) + (this.smf_file_no * 0x10));
          break;
        case 0x7F:
          c1 = this.egetc(p);
          p.mf_eof_flag_20 = 1;
          break;
        default:
          c1 = this.egetc(p);
          this.chanmessage(p, (p.midi_ch_27 & 0xF) | 0xB0, c & 0x7F, c1 & 0x7F);
          break;
      }
    }
    return ((c1 & 0x80) > 0) ? 1 : 0;
  }

  delta_time_conv(p) {
    const division = this.smf_song[this.smf_file_no].mf_division_528;
    switch (division) {
      case 48:
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C * 10 + p.time_hosei_18);
        p.time_hosei_18 = u16(p.mf_delta_time_1C & 3);
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C / 4);
        break;
      case 96:
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C * 5 + p.time_hosei_18);
        p.time_hosei_18 = u16(p.mf_delta_time_1C & 3);
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C / 4);
        break;
      case 192:
      case 240:
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C + p.time_hosei_18);
        p.time_hosei_18 = u16(p.mf_delta_time_1C & 1);
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C / 2);
        break;
      case 288:
      case 360:
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C / 3);
        break;
      case 480:
      case 384:
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C + p.time_hosei_18);
        p.time_hosei_18 = u16(p.mf_delta_time_1C & 3);
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C / 4);
        break;
      case 768:
      case 960:
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C + p.time_hosei_18);
        p.time_hosei_18 = u16(p.mf_delta_time_1C & 7);
        p.mf_delta_time_1C = u16(p.mf_delta_time_1C / 8);
        break;
      default:
        break;
    }
  }

  midi_file_out(file_no) {
    const song = this.smf_song[file_no];
    this.time_flag = 0;
    song.smf_seq_flag_52C = SMF_MODE;
    if (song.mf_data_ptr_504[0] === 0x70) song.smf_seq_flag_52C = SEQ_MODE;
    else if (song.mf_data_ptr_504[0] === 0x4B) song.smf_seq_flag_52C = KDT_MODE; // 'K'
    this.smf_file_no = file_no;
    this.readheader(file_no);

    switch (song.smf_seq_flag_52C) {
      case 0:
      case 1: {
        let loc = 0;
        for (let tr = 0; tr < song.mf_tracks_526; tr++) {
          const p = song.tracks_0[tr];
          if (song.smf_seq_flag_52C === 1) {
            p.mf_data_loc_0 = loc + 1;
            p.mf_tempo2_16 = 104;
            p.mf_tempo_14 = 104;
            this.track_head_read(p);
            loc = p.mf_data_loc_0;
          }
          p.mf_loop_point_4 = p.mf_data_loc_0;
          p.mf_delta_time_1C = this.readvarinum(p);
          p.mf_eof_flag_20 = 0;
          p.ti_flag_23 = 0;
          p.status_value_25 = 0;
          p.running_status_flag_24 = 0;
          p.time_hosei_18 = 0;
          if (this.time_flag !== 0) this.delta_time_conv(p);
        }
        break;
      }
      case 2: {
        const seqh = new Seqhdr(song.mf_data_ptr_504);
        let loc;
        if (seqh.form_0[3] === 0x31) loc = (song.mf_tracks_526 * 2) + 0x10;
        else loc = 0x50;
        for (let tr = 0; tr < song.mf_tracks_526; tr++) {
          const p = song.tracks_0[tr];
          p.mf_data_loc_0 = loc;
          p.mf_track_length_8 = seqh.tr_size_10[tr];
          loc += p.mf_track_length_8;
          p.mf_tempo2_16 = 104;
          p.mf_tempo_14 = 104;
          p.mf_loop_point_4 = p.mf_data_loc_0;
          p.mf_repeat_ptr_10 = p.mf_loop_point_4;
          p.mf_track_size_C = p.mf_data_loc_0 + p.mf_track_length_8;
          p.mf_delta_time_1C = this.readvarinum(p);
          p.mf_eof_flag_20 = 0;
          p.ti_flag_23 = 0;
          p.status_value_25 = 0;
          p.running_status_flag_24 = 0;
          p.time_hosei_18 = 0;
          if (this.time_flag !== 0) this.delta_time_conv(p);
        }
        break;
      }
    }
    return 0;
  }

  track_head_read(p) {
    p.mf_data_loc_0 = this.readMTrk(p.mf_data_loc_0);
    if (p.mf_data_loc_0 === NO_VALUE) return 1;
    p.mf_track_length_8 = this.read32bit(p);
    p.mf_repeat_ptr_10 = p.mf_data_loc_0;
    p.mf_track_size_C = p.mf_data_loc_0 + p.mf_track_length_8;
    return 0;
  }

  midi_smf_main() {
    const wk = this.smf_file_no;
    for (this.smf_file_no = 0; this.smf_file_no < 2; this.smf_file_no++) {
      const s = this.smf_song[this.smf_file_no];
      if (s.sd_seq_stat_50A === 1) {
        for (let tr = 0; tr < s.mf_tracks_526; tr++) {
          const p = s.tracks_0[tr];
          if (p.mf_eof_flag_20 === 0) {
            p.mf_tempo_14 = u16(p.mf_tempo_14 + p.mf_tempo2_16);
            if (p.mf_tempo_14 > 0xFF) {
              p.mf_tempo_14 = p.mf_tempo_14 & 0xFF;
              if (tr === s.mf_format_524) {
                s.mf_seq_beat_51C = u32(s.mf_seq_beat_51C + 1);
              }
              if (p.mf_delta_time_1C !== 0) {
                p.mf_delta_time_1C = u16(p.mf_delta_time_1C - 1);
              } else {
                do {
                  if (s.smf_seq_flag_52C !== KDT_MODE) {
                    this.readtrack(p);
                    if (p.mf_eof_flag_20 !== 0) break;
                    p.mf_delta_time_1C = this.readvarinum(p);
                  } else if (!this.readtrack2(p)) {
                    if (p.mf_eof_flag_20 !== 0) break;
                    p.mf_delta_time_1C = this.readvarinum(p);
                  } else if (p.mf_eof_flag_20 !== 0) {
                    break;
                  }
                  if (p.mf_delta_time_1C !== 0 && this.time_flag !== 0) {
                    this.delta_time_conv(p);
                  }
                } while (p.mf_delta_time_1C === 0);

                if (p.mf_delta_time_1C !== 0) {
                  p.mf_delta_time_1C = u16(p.mf_delta_time_1C - 1);
                }
              }
            }
          }
        }

        if (s.smf_seq_flag_52C === KDT_MODE && s.loop_start_flag_52D !== 0) {
          for (let tr = 0; tr < s.mf_tracks_526; tr++) {
            const p = s.tracks_0[tr];
            if (s.loop_start_flag_52D === 2) {
              p.mf_loop_count_22 = 127;
              p.mf_loop_point_4 = p.mf_data_loc_0;
              p.mf_delta_time_wk_1E = p.mf_delta_time_1C;
              p.time_hosei_wk_1A = p.time_hosei_18;
              p.mf_eof_flag_wk_21 = p.mf_eof_flag_20;
              p.status_value_wk_26 = p.status_value_25;
            } else if (s.loop_start_flag_52D === 1) {
              if (p.mf_loop_count_22 !== 0) {
                if (p.mf_loop_count_22 < 127) {
                  p.mf_loop_count_22 = u8(p.mf_loop_count_22 - 1);
                }
                p.mf_data_loc_0 = p.mf_loop_point_4;
                p.mf_delta_time_1C = p.mf_delta_time_wk_1E;
                p.time_hosei_18 = p.time_hosei_wk_1A;
                p.mf_eof_flag_20 = p.mf_eof_flag_wk_21;
                p.status_value_25 = p.status_value_wk_26;
              }
            }
          }
          if (s.loop_start_flag_52D === 2) {
            s.mf_seq_beat_wk_520 = s.mf_seq_beat_51C;
          } else if (s.loop_start_flag_52D === 1) {
            s.mf_seq_beat_51C = s.mf_seq_beat_wk_520;
          }
          s.loop_start_flag_52D = 0;
        }
      }
    }
    this.smf_file_no = wk;
    return 0;
  }

  midi_smf_stop(access_num) {
    for (let tr = 0; tr < this.smf_song[access_num].mf_tracks_526; tr++) {
      this.smf_song[access_num].tracks_0[tr].mf_eof_flag_20 = 1;
      this.smf_song[access_num].tracks_0[tr].mf_data_loc_0 = 0;
    }
  }

  // =====================================================================
  // smf_io.c
  // =====================================================================
  Note2Pitch(note, cent, sample_note, sample_cent) {
    note |= 0; cent |= 0; sample_note |= 0; sample_cent |= 0;
    const total_cent = s16(cent + sample_cent);
    let pitch_steps = (total_cent < 0) ? (total_cent + 127) : total_cent;
    pitch_steps = pitch_steps >> 7;
    const final_note = note + pitch_steps;
    const temp = total_cent;
    const cent_offset = temp - (pitch_steps << 7);
    const note_diff = final_note - sample_note;
    let ret;
    if (note_diff >= 0) {
      ret = PitchTbl[note_diff % 12][cent_offset] << (note_diff / 12 | 0);
    } else {
      const abs_diff = -note_diff;
      ret = PitchTbl[(12 - (abs_diff % 12)) % 12][cent_offset] >> ((abs_diff + 11) / 12 | 0);
    }
    return u16(ret);
  }

  tre_calc(p) {
    if (p.tredm_36 === 0) return;
    let tre_data;
    let tre_char;
    if (p.trehc_32 !== p.trehs_39) {
      p.trehc_32 = u8(p.trehc_32 + 1);
    } else {
      if (p.trecc_38 >= p.trecs_3A) {
        p.tred_34 = p.tredm_36;
      } else {
        if (p.trecc_38 !== 0) {
          p.tred_34 = u16(p.tred_34 + p.tread_3C);
        } else {
          p.tred_34 = p.tread_3C;
        }
        p.trecc_38 = u8(p.trecc_38 + 1);
      }
      p.trec_33 = s8(p.trec_33 + p.trecad_3B);
      p.trecadw2_31 = 0;
      if (p.trec_33 < 0) {
        tre_char = s8(-p.trec_33 * 2);
        if (tre_char < 0) tre_char = s8(-tre_char);
        tre_data = p.tred_34 * tre_char;
        if (tre_data > 0) tre_data = -tre_data;
      } else {
        tre_char = s8(p.trec_33 * 2);
        if (tre_char < 0) tre_char = s8(-tre_char);
        tre_data = p.tred_34 * tre_char;
        if (tre_data < 0) tre_data = -tre_data;
      }
      p.tre_data_3E = (tre_data !== 0) ? s16(tre_data / 0x100) : 0;
    }
    if (p.tremoro_wk_4C === p.tre_data_3E) return;
    p.tremoro_wk_4C = p.tre_data_3E;

    const s_attr = this.s_attr;
    s_attr.mask = 0x0F; // VOLL|VOLR|VOLMODEL|VOLMODER
    s_attr.voice = this.spu_ch_tbl[p.vc_0];
    let vol = p.l_vol_C + p.tre_data_3E;
    if (vol < 0) vol = 0;
    else if (vol > 0x3FFF) vol = 0x3FFF;
    s_attr.volume.left = vol;
    vol = p.r_vol_E + p.tre_data_3E;
    if (vol < 0) vol = 0;
    else if (vol > 0x3FFF) vol = 0x3FFF;
    s_attr.volume.right = vol;
    s_attr.volmode.left = 0;
    s_attr.volmode.right = 0;
    this._SpuSetVoiceAttr(s_attr);
  }

  vib_calc(p) {
    if (p.vibdm_26 === 0) return;
    let vib_data;
    let vib_char;
    if (p.vibhc_22 !== p.vibhs_29) {
      p.vibhc_22 = u8(p.vibhc_22 + 1);
      return;
    }
    if (p.vibcc_28 >= p.vibcs_2A) {
      p.vibd_24 = p.vibdm_26;
    } else {
      if (p.vibcc_28 !== 0) {
        p.vibd_24 = u16(p.vibd_24 + p.vibad_2C);
      } else {
        p.vibd_24 = p.vibad_2C;
      }
      p.vibcc_28 = u8(p.vibcc_28 + 1);
    }
    p.vibc_23 = s8(p.vibc_23 + p.vibcad_2B);
    p.vibcadw2_21 = 0;
    if (p.vibc_23 < 0) {
      vib_char = s8(-p.vibc_23 * 2);
      if (vib_char < 0) vib_char = s8(-vib_char);
      vib_data = p.vibd_24 * vib_char;
      if (vib_data > 0) vib_data = -vib_data;
    } else {
      vib_char = s8(p.vibc_23 * 2);
      if (vib_char < 0) vib_char = s8(-vib_char);
      vib_data = p.vibd_24 * vib_char;
      if (vib_data < 0) vib_data = -vib_data;
    }
    if (vib_data !== 0) {
      p.vib_data_2E = u16(vib_data / 0x400);
      return;
    }
    p.vib_data_2E = 0;
  }

  random_calc(p) {
    if (!p.rdms_43) return;
    p.rdmc_44 = u8(p.rdmc_44 + p.rdms_43);
    if (p.rdmc_44 < 0x7F && p.rdms_43 !== 127) return;
    p.rdmc_44 = u8(p.rdmc_44 & 0x7F);
    const c_data = random_tbl[p.rdmo_42];
    p.rdmo_42 = u8(p.rdmo_42 + 1);
    if (c_data) {
      p.rdmd_40 = u16(Math.trunc((c_data * p.rdmdm_45) / 4));
    } else {
      p.rdmd_40 = 0;
    }
  }

  volume_calc(p, mp) {
    const songIdx = p.midi_ch_3 >> 4;
    const sd_seq_play_no = this.smf_song[songIdx].sd_seq_vab_id_508;
    let pan = 0x40;
    if (!this.sd_mono_st_flag) {
      pan = (u8(this.vab_h[sd_seq_play_no].mpan_1B) + p.ppan_12 + p.tpan_13 + mp.pan_1) - 0xC0;
      if (mp.key_pan_22 !== 0) {
        const temp = ((p.note_6 * mp.key_pan_22) >> 6) + 0x40;
        pan = (pan + (temp - mp.key_pan_22)) - 0x40;
      }
    }
    if (pan < 0) pan = 0;
    if (pan > 0x7F) pan = 0x7F;
    p.pan_14 = u16(pan);

    let l_vol = (u8(this.vab_h[sd_seq_play_no].mvol_18) * this.smf_song[songIdx].midi_master_vol_538 * mp.express_5 * mp.mvol_3) >> 14;
    l_vol = l_vol * p.pvol_10;
    l_vol = (l_vol * p.tvol_11) >> 14;

    const scale = 2;
    let r_vol;
    if (pan >= 0x40) {
      if (pan === 0x40) {
        pan = l_vol;
        r_vol = l_vol;
      } else {
        r_vol = l_vol;
        l_vol = ((0x40 - (pan & 0x3F)) * (l_vol * scale)) >> 7;
      }
    } else {
      r_vol = (pan * (l_vol * scale)) >> 7;
    }

    p.l_vol_C = u16((l_vol * (p.velo_1A & 0x7F)) >> 7);
    p.r_vol_E = u16((r_vol * (p.velo_1A & 0x7F)) >> 7);

    if (mp.vol_mode_11 >= 0x40) {
      p.l_vol_C = (p.l_vol_C * p.l_vol_C) >> 14;
      p.r_vol_E = (p.r_vol_E * p.r_vol_E) >> 14;
    }
  }

  smf_vol_set(ch, vc, l_vol, r_vol) {
    const s_attr = this.s_attr;
    s_attr.mask = 0x0F;
    s_attr.voice = this.spu_ch_tbl[vc];
    if (l_vol | r_vol) {
      s_attr.volume.left = (l_vol * this.smf_song[ch >> 4].sd_seq_mvoll_50C) >> 7;
      s_attr.volume.right = (r_vol * this.smf_song[ch >> 4].sd_seq_mvolr_50E) >> 7;
      if (this.smf_midi[ch].wide_flag_21 || this.smf_song[ch >> 4].seq_wide_flag_534) {
        s_attr.volume.right = -s_attr.volume.right;
      }
    } else {
      s_attr.volume.right = 0;
      s_attr.volume.left = 0;
    }
    s_attr.volmode.left = 0;
    s_attr.volmode.right = 0;
    this._SpuSetVoiceAttr(s_attr);
  }

  pitch_bend_calc(p, pit) {
    const bendMultiplier = 2;
    let pitch;
    if (pit < 0x40) {
      if (!p.bend_min_1D) return 0;
      pitch = -((p.bend_min_1D * bendMultiplier) * (0x40 - pit));
    } else if (pit === 0x40) {
      return 0;
    } else {
      if (!p.bend_max_1C) return 0;
      pitch = s16(p.bend_max_1C * bendMultiplier) * (pit - 0x3F);
    }
    return pitch;
  }

  pitch_calc(p, forceSpuUpdate) {
    const m = this.smf_midi[p.midi_ch_3];
    if (p.vibdm_26 !== 0 || m.mod_2 !== 0 || m.porta_28 !== 0 || p.rdms_43 !== 0 ||
        m.pbend_7 !== p.pbend_wk_4E || forceSpuUpdate) {
      p.pbend_wk_4E = m.pbend_7;
      let pitch = p.rdmd_40 + (u16(u16(m.mod_depth_1C) + u16(m.porta_depth_2A)) + p.vib_data_2E);
      pitch = s16(pitch + ((p.note_wk_8 << 7) + this.pitch_bend_calc(p, m.pbend_7)));
      const note = (pitch << 16) | 0;
      const s_attr = this.s_attr;
      s_attr.mask = SPU_VOICE_PITCH;
      s_attr.voice = this.spu_ch_tbl[p.vc_0];
      s_attr.pitch = this.Note2Pitch(note >> 23, pitch & 0x7F, p.center_1E, p.shift_1F);
      this._SpuSetVoiceAttr(s_attr);
    }
    if (p.vibdm_26 !== 0 && this._SpuGetKeyStatus(this.spu_ch_tbl[p.vc_0]) === KEYSTATUS.SPU_OFF) {
      p.vibdm_26 = 0;
      p.vib_data_2E = 0;
    }
  }

  midi_mod(p) {
    if (p.mod_2 !== 0) {
      if (p.mod_w_14 !== 0) {
        if ((p.mod_depth_1C + p.mod_add_1A) < p.mod_limit_1E) {
          p.mod_depth_1C = s16(p.mod_depth_1C + p.mod_add_1A);
        } else {
          p.mod_w_14 = 0;
          p.mod_depth_1C = p.mod_limit_1E;
        }
      } else if ((p.mod_depth_1C - p.mod_add_1A) > -p.mod_limit_1E) {
        p.mod_depth_1C = s16(p.mod_depth_1C - p.mod_add_1A);
      } else {
        p.mod_w_14 = 1;
        p.mod_depth_1C = s16(-p.mod_limit_1E);
      }
    } else {
      p.mod_depth_1C = 0;
    }
  }

  midi_porta(p) {
    if (p.porta_28 !== 0) {
      if (p.porta_wk_30 !== 0) {
        if ((p.porta_depth_2A + p.porta_add_2C) < p.porta_limit_2E) {
          p.porta_depth_2A = s16(p.porta_depth_2A + p.porta_add_2C);
        } else {
          p.porta_depth_2A = p.porta_limit_2E;
        }
      } else {
        if ((p.porta_add_2C - p.porta_depth_2A) < p.porta_limit_2E) {
          p.porta_depth_2A = s16(p.porta_depth_2A - p.porta_add_2C);
        } else {
          p.porta_depth_2A = s16(-p.porta_limit_2E);
        }
      }
    }
  }

  replay_reverb_set(acc) {
    const s = this.smf_song[acc];
    if (s.seq_rev_set_flag_532 !== 0) {
      if (s.seq_rev_set_flag_532 & 1) {
        if ((s.seq_rev_set_flag_532 << 8) < s.seq_reverb_depth_536) {
          this._SpuSetReverbModeParam({
            mask: 0x06, // DEPTHL|DEPTHR
            depth: { left: s.seq_rev_set_flag_532 << 8, right: s.seq_rev_set_flag_532 << 8 },
          });
          this._SpuSetReverb(1);
        } else {
          this._SpuSetReverbModeParam({
            mask: 0x06,
            depth: { left: s.seq_reverb_depth_536, right: s.seq_reverb_depth_536 },
          });
          this._SpuSetReverb(1);
          s.seq_rev_set_flag_532 = 0;
          return; // @bug kept verbatim from the game (returns before flag += 2)
        }
      }
      s.seq_rev_set_flag_532 = u16(s.seq_rev_set_flag_532 + 2);
    }
  }

  midi_vsync() {
    for (let i = 0; i < 2; i++) {
      if (this.smf_song[i].sd_seq_stat_50A === SEQ_PLAY) {
        for (let ch = 0; ch < 16; ch++) {
          this.midi_mod(this.smf_midi[ch + (i * 16)]);
          this.midi_porta(this.smf_midi[ch + (i * 16)]);
        }
      }
    }
    for (let ch = 0; ch < this.sd_reserved_voice; ch++) {
      const midi_num = this.smf_port[ch].midi_ch_3;
      if (midi_num < 32 && this.smf_song[midi_num >> 4].sd_seq_stat_50A === SEQ_PLAY) {
        this.vib_calc(this.smf_port[ch]);
        this.tre_calc(this.smf_port[ch]);
        this.random_calc(this.smf_port[ch]);
        this.pitch_calc(this.smf_port[ch], 0);
        if (this.smf_song[this.smf_port[ch].midi_ch_3 >> 4].seq_vol_set_flag_530 !== 0) {
          this.smf_vol_set(this.smf_port[ch].midi_ch_3, ch, this.smf_port[ch].l_vol_C, this.smf_port[ch].r_vol_E);
        }
      }
    }
    for (let i = 0; i < 2; i++) {
      if (this.smf_song[i].sd_seq_stat_50A === SEQ_PLAY) {
        this.replay_reverb_set(i);
        if (this.smf_song[i].seq_vol_set_flag_530 !== 0) {
          this.smf_song[i].seq_vol_set_flag_530 = 0;
        }
      }
    }
  }

  sound_seq_off(access_num) {
    this.smf_song[access_num].midi_master_vol_538 = 127;
    this.smf_song[access_num].seq_vol_set_flag_530 = 0;
    this.smf_song[access_num].seq_rev_set_flag_532 = 0;
    this.smf_song[access_num].seq_reverb_depth_536 = 0;

    for (let vo = 0; vo < 32; vo++) {
      const track = this.smf_song[access_num].tracks_0[vo];
      track.mf_eof_flag_20 = 1;
      track.running_status_flag_24 = 0xFF;
      track.mf_data_loc_0 = 0;
      track.mf_loop_point_4 = 0;
      track.mf_loop_count_22 = 0;
      track.mf_delta_time_1C = 0;
      track.mf_track_length_8 = 0;
      track.mf_track_size_C = 0;
      track.mf_tempo_14 = 114;
      track.mf_tempo2_16 = 114;
      track.mf_repeat_ptr_10 = 0;
      track.time_hosei_18 = 0;
      track.ti_flag_23 = 0;
      track.status_value_25 = 0;
      track.midi_ch_27 = u8(access_num * 0x10);
    }

    for (let vo = 0; vo < this.sd_reserved_voice; vo++) {
      const port = this.smf_port[vo];
      if ((port.midi_ch_3 >> 4) !== access_num) continue;
      this.smf_vol_set(0, vo, 0, 0);
      port.vc_0 = vo;
      port.stat_16 = 0;
      port.pan_14 = 64;
      port.pedal_1B = 0;
      port.vibc_23 = 0;
      port.vibhc_22 = 0;
      port.vibcc_28 = 0;
      port.vibd_24 = 0;
      port.vibdm_26 = 0;
      port.vib_data_2E = 0;
      port.trec_33 = 0;
      port.trehc_32 = 0;
      port.trecc_38 = 0;
      port.tred_34 = 0;
      port.tredm_36 = 0;
      port.tre_data_3E = 0;
      port.rdmd_40 = 0;
      port.rdmo_42 = 0;
      port.rdms_43 = 0;
      port.rdmc_44 = 0;
      port.rdmdm_45 = 0;
      port.pbend_wk_4E = 64;
      port.pbend_50 = 64;
      this.rr_off(vo);
      this._SpuSetKey(0, this.spu_ch_tbl[vo]);
    }

    for (let vo = 0; vo < 16; vo++) {
      const m = this.smf_midi[(access_num * 16) + vo];
      m.mvol_3 = 127;
      m.before_note_13 = 60;
      m.pan_1 = 64;
      m.pedal_6 = 0;
      m.pbend_7 = 64;
      m.express_5 = 127;
      m.l_vol_8 = 127;
      m.r_vol_C = 127;
      m.mod_2 = 0;
      m.mod_depth_1C = 0;
      m.mod_speed_18 = 0;
      m.mod_limit_1E = 0;
      m.mod_mode_20 = 0;
      m.pitch_32 = 0;
      m.rev_depth_24 = 0;
      m.wide_flag_21 = 0;
      m.vibc_37 = 0;
      m.vibhc_36 = 0;
      m.vibcc_38 = 0;
      m.vibd_3C = 0;
      m.vibdm_3E = 0;
      m.trec_47 = 0;
      m.trehc_46 = 0;
      m.trecc_50 = 0;
      m.tred_48 = 0;
      m.tredm_4A = 0;
      m.rdmd_54 = 0;
      m.rdmo_56 = 0;
      m.rdms_57 = 0;
      m.rdmc_58 = 0;
      m.rdmdm_59 = 0;
      m.bend_mode_10 = 0;
      m.vol_mode_11 = 0;
      m.porta_28 = 0;
      m.mode_12 = 0;
      m.key_pan_22 = 0;
      m.bank_change_5A = 127;
    }
  }

  sound_off() {
    for (let vo = 0; vo < 2; vo++) this.sound_seq_off(vo);
    for (let vo = 0; vo < this.sd_reserved_voice; vo++) {
      this.smf_vol_set(0, vo, 0, 0);
      this.smf_port[vo].vc_0 = vo;
      this.smf_port[vo].stat_16 = 0;
      this.smf_port[vo].pan_14 = 0x40;
      this.smf_port[vo].pbend_wk_4E = 0x40;
      this.smf_port[vo].pbend_50 = 0x40;
      this.rr_off(vo);
      this._SpuSetKey(0, this.spu_ch_tbl[vo]);
    }
    const m = this.smf_midi_sound_off;
    m.mvol_3 = 0x7F; m.pan_1 = 0x40; m.pbend_7 = 0x40; m.pedal_6 = 0;
    m.express_5 = 0x7F; m.l_vol_8 = 0x7F; m.r_vol_C = 0x7F; m.mod_2 = 0;
    m.pitch_32 = 0; m.porta_28 = 0;
  }

  adsr_set(vo, p) {
    const s_attr = this.s_attr;
    s_attr.mask = SPU_VOICE_ADSR_AMODE | SPU_VOICE_ADSR_ADSR1 | SPU_VOICE_ADSR_ADSR2;
    s_attr.voice = this.spu_ch_tbl[vo];
    s_attr.adsr1 = p.adsr1_46;
    s_attr.adsr2 = p.adsr2_48;
    s_attr.a_mode = p.a_mode_4A;
    this._SpuSetVoiceAttr(s_attr);
  }

  rr_off(vo) {
    const s_attr = this.s_attr;
    s_attr.mask = SPU_VOICE_ADSR_AMODE | SPU_VOICE_ADSR_ADSR1 | SPU_VOICE_ADSR_ADSR2;
    s_attr.voice = this.spu_ch_tbl[vo];
    s_attr.adsr1 = 0;
    s_attr.adsr2 = 0;
    s_attr.a_mode = 5;
    this._SpuSetVoiceAttr(s_attr);
  }

  voice_check(chan, note, flag) {
    let vo = 0;
    do {
      if (this._SpuGetKeyStatus(this.spu_ch_tbl[vo]) === KEYSTATUS.SPU_OFF) return vo;
      vo++;
    } while (vo < this.sd_reserved_voice);

    vo = 0;
    do {
      const stat = this._SpuGetKeyStatus(this.spu_ch_tbl[vo]);
      if (stat === KEYSTATUS.SPU_OFF_ENV_ON || stat === KEYSTATUS.SPU_OFF) return vo;
      vo++;
    } while (vo < this.sd_reserved_voice);

    if (flag) return NO_VALUE;

    vo = 0;
    do {
      if (chan === this.smf_port[vo].midi_ch_3 && this.smf_port[vo].note_6 === note) return vo;
      vo++;
    } while (vo < this.sd_reserved_voice);

    vo = 0;
    do {
      if (this.smf_port[vo].stat_16 === 0) return vo;
      vo++;
    } while (vo < this.sd_reserved_voice);

    return NO_VALUE;
  }

  key_on(chan, c1, c2) {
    const midi = this.smf_midi[chan];
    const progNo = midi.prog_no_0;
    let vabId;
    if (midi.bank_change_5A > 16) {
      vabId = this.smf_song[chan >> 4].sd_seq_vab_id_508;
    } else {
      vabId = midi.bank_change_5A;
    }
    const vab0 = this.vab_h[vabId].vh_addr_4;
    const vab1 = vab0;
    let sp28 = 0;
    for (let i = 0; i < progNo; i++) {
      if (vab0.vab_prog[i].tones !== 0) sp28++;
    }
    const prog = vab1.vab_prog[progNo];
    let note = c1;

    for (let tone = 0; tone < prog.tones; tone++) {
      const sd_vag_atr = vab1.vag_atr[(sp28 * 16) + tone];
      let sp48 = 0;

      if (sd_vag_atr.vag !== 0 && c1 >= sd_vag_atr.min && sd_vag_atr.max >= c1) {
        let vo = NO_VALUE;
        if (midi.mode_12 !== 0) {
          vo = 0;
          while (true) {
            if (chan === this.smf_port[vo].midi_ch_3) break;
            vo++;
            if (vo >= this.sd_reserved_voice) { vo = NO_VALUE; break; }
          }
          if (vo !== NO_VALUE) {
            if (this.smf_port[vo].stat_16 === 0) {
              this.rr_off(vo);
              this._SpuSetKey(0, this.spu_ch_tbl[vo]);
            } else {
              sp48 = 1;
            }
          } else {
            vo = this.voice_check(chan, c1, true);
          }

          if (midi.porta_28 !== 0) {
            note = midi.before_note_13 & 0x7F;
            midi.porta_depth_2A = 0;
            if (midi.before_note_13 < c1) {
              midi.porta_wk_30 = 1;
              midi.porta_limit_2E = (c1 - midi.before_note_13) << 7;
              midi.porta_add_2C = s16(Math.trunc((midi.porta_limit_2E * 4) / midi.porta_28));
            } else if (midi.before_note_13 === c1) {
              midi.porta_add_2C = 0;
              note = c1;
            } else {
              midi.porta_wk_30 = 0;
              midi.porta_limit_2E = (midi.before_note_13 - c1) << 7;
              midi.porta_add_2C = s16(Math.trunc((midi.porta_limit_2E * 4) / midi.porta_28));
            }
          } else {
            midi.porta_depth_2A = 0;
          }
        } else {
          if (midi.porta_28 !== 0) {
            note = midi.before_note_13 & 0x7F;
            midi.porta_depth_2A = 0;
            if (midi.before_note_13 < c1) {
              midi.porta_wk_30 = 1;
              midi.porta_limit_2E = (c1 - midi.before_note_13) << 7;
              midi.porta_add_2C = s16(Math.trunc((midi.porta_limit_2E * 4) / midi.porta_28));
            } else if (midi.before_note_13 === c1) {
              midi.porta_add_2C = 0;
              note = c1;
            } else {
              midi.porta_wk_30 = 0;
              midi.porta_limit_2E = (midi.before_note_13 - c1) << 7;
              midi.porta_add_2C = s16(Math.trunc((midi.porta_limit_2E * 4) / midi.porta_28));
            }
          } else {
            midi.porta_depth_2A = 0;
          }
        }

        if (vo === NO_VALUE) {
          vo = this.voice_check(chan, c1, false);
          if (vo === NO_VALUE) continue;
        }

        const port = this.smf_port[vo];
        if (midi.mode_12 === 0) {
          this.rr_off(vo);
          this._SpuSetKey(0, this.spu_ch_tbl[vo]);
        }

        // VAG address: sum of the per-VAG size table entries before this one
        {
          let vag_addr = 0;
          const base = (vab0.vab_h.ps * 512) + 2080;
          const dv = new DataView(vab0.bytes.buffer, vab0.bytes.byteOffset + base);
          for (let i = 0; i < sd_vag_atr.vag; i++) {
            vag_addr += dv.getUint16(i * 2, true);
          }
          const s_attr = this.s_attr;
          s_attr.mask = 0x6019F;
          s_attr.volmode.left = 0;
          s_attr.volmode.right = 0;
          s_attr.voice = this.spu_ch_tbl[vo];
          vag_addr = vag_addr * 8;
          s_attr.addr = this.vab_h[vabId].vb_start_addr_10 + vag_addr;
          s_attr.adsr1 = sd_vag_atr.adsr1;
          port.adsr1_46 = s_attr.adsr1;
          s_attr.adsr2 = sd_vag_atr.adsr2;
          port.adsr2_48 = s_attr.adsr2;
          if (!(sd_vag_atr.adsr1 & 0x80)) {
            s_attr.a_mode = 1;
          } else {
            s_attr.a_mode = 5;
          }
          port.a_mode_4A = s_attr.a_mode;
          midi.before_note_13 = c1;
          midi.velo_4 = c2;
          port.center_1E = sd_vag_atr.center;
          port.shift_1F = sd_vag_atr.shift;
          port.bend_min_1D = sd_vag_atr.pbmin;
          port.bend_max_1C = sd_vag_atr.pbmax;
          port.vc_0 = vo;
          port.prog_2 = progNo;
          port.tone_4 = tone;
          port.note_6 = note & 0x7F;
          port.note_wk_8 = note & 0x7F;
          port.midi_ch_3 = chan;
          port.stat_16 = 1;
          midi.mod_depth_1C = 0;
          port.pvol_10 = prog.mvol;
          port.ppan_12 = prog.mpan;
          port.tvol_11 = sd_vag_atr.vol;
          port.tpan_13 = sd_vag_atr.pan;
          port.velo_1A = c2;
          port.vibdm_26 = 0;

          if (midi.vibdm_3E !== 0) {
            port.vibc_23 = 0;
            port.vibhc_22 = 0;
            port.vibcc_28 = 0;
            port.vibhs_29 = midi.vibhs_39;
            port.vibcad_2B = midi.vibcad_3B;
            port.vibad_2C = midi.vibad_40;
            port.vibdm_26 = midi.vibdm_3E;
            port.vibcs_2A = midi.vibcs_3A;
            port.vibcadw_20 = midi.vibcadw_34;
          }

          port.vibd_24 = 0;
          port.vib_data_2E = 0;
          port.tredm_36 = 0;

          if (midi.tredm_4A !== 0) {
            port.trec_33 = 0;
            port.trehc_32 = 0;
            port.trecc_38 = 0;
            port.trehs_39 = midi.trehs_51;
            port.trecad_3B = midi.trecad_53;
            port.tread_3C = midi.tread_4C;
            port.tredm_36 = midi.tredm_4A;
            port.trecs_3A = midi.trecs_52;
            port.trecadw_30 = midi.trecadw_44;
          }

          port.tred_34 = 0;
          port.tre_data_3E = 0;
          port.rdmdm_45 = 0;

          if (midi.rdms_57 !== 0) {
            port.rdmd_40 = midi.rdmd_54;
            port.rdms_43 = midi.rdms_57;
            port.rdmc_44 = midi.rdmc_58;
            port.rdmdm_45 = midi.rdmdm_59;
          }

          this.volume_calc(this.smf_port[vo], this.smf_midi[chan]);

          s_attr.volume.left = s16((port.l_vol_C * this.smf_song[chan >> 4].sd_seq_mvoll_50C) >> 7);
          s_attr.volume.right = s16((port.r_vol_E * this.smf_song[chan >> 4].sd_seq_mvolr_50E) >> 7);
          if (midi.wide_flag_21 !== 0 || this.smf_song[chan >> 4].seq_wide_flag_534 !== 0) {
            s_attr.volume.right = -s_attr.volume.right;
          }

          port.pedal_1B = midi.pedal_6;
          port.note_6 = c1 & 0x7F;
          port.pbend_50 = midi.pbend_7;
          port.pbend_wk_4E = 0xFFFF;

          if (midi.bend_mode_10 < 0x40) {
            let temp_s0_5 = port.vib_data_2E + (midi.mod_depth_1C + midi.porta_depth_2A);
            temp_s0_5 = s16(temp_s0_5 + ((port.note_wk_8 << 7) + this.pitch_bend_calc(port, midi.pbend_7)));
            s_attr.pitch = this.Note2Pitch(temp_s0_5 >> 7, temp_s0_5 & 0x7F, sd_vag_atr.center, sd_vag_atr.shift);
          } else {
            midi.pbend_7 = 0x40;
            s_attr.pitch = this.Note2Pitch(note, 0, sd_vag_atr.center, sd_vag_atr.shift);
          }

          this.set_note_on(vo, c1, chan, s_attr.volume.left, s_attr.volume.right);

          if (sp48 === 0 && (s_attr.volume.right | s_attr.volume.left) !== 0) {
            this._SpuSetKeyOnWithAttr(s_attr);
          }

          if (midi.rev_depth_24 === 0) {
            if (sd_vag_atr.mode & (1 << 2)) {
              while (!(this._SpuGetReverbVoice() & this.spu_ch_tbl[vo])) {
                this._SpuSetReverbVoice(true, this.spu_ch_tbl[vo]);
              }
            } else {
              while (this._SpuGetReverbVoice() & this.spu_ch_tbl[vo]) {
                this._SpuSetReverbVoice(false, this.spu_ch_tbl[vo]);
              }
            }
          } else if (midi.rev_depth_24 !== 1) {
            while (!(this._SpuGetReverbVoice() & this.spu_ch_tbl[vo])) {
              this._SpuSetReverbVoice(true, this.spu_ch_tbl[vo]);
            }
          } else {
            while (this._SpuGetReverbVoice() & this.spu_ch_tbl[vo]) {
              this._SpuSetReverbVoice(false, this.spu_ch_tbl[vo]);
            }
          }
        }
      }
    }
  }

  key_off(chan, c1, c2) {
    if (this.onKeyOff) this.onKeyOff(chan & 0xF, c1);
    for (let vo = 0; vo < this.sd_reserved_voice; vo++) {
      if (chan === this.smf_port[vo].midi_ch_3 && c1 === this.smf_port[vo].note_6) {
        if (this.smf_port[vo].pedal_1B === 0) {
          this.adsr_set(vo, this.smf_port[vo]);
          this._SpuSetKey(0, this.spu_ch_tbl[vo]);
          this.smf_port[vo].stat_16 = 0;
        } else {
          this.smf_port[vo].velo_1A |= 1 << 7;
        }
      }
    }
  }

  key_press(chan, c1, c2) {}

  get_vab_tone(p, tone, chan) {
    let vab;
    if (p.bank_change_5A > 16) {
      vab = this.vab_h[this.smf_song[chan >> 4].sd_seq_vab_id_508].vh_addr_4;
    } else {
      vab = this.vab_h[p.bank_change_5A].vh_addr_4;
    }
    return vab.vag_atr[(p.prog_no_0 * 16) + tone];
  }

  smf_data_entry(p, chan) {
    let vp;
    let i;
    if (p.nrpn_msb_26 === 0x10 && p.nrpn_lsb_25 < 0xE) {
      for (i = 0; i < 16; i++) {
        vp = this.get_vab_tone(p, i, chan);
        switch (p.nrpn_lsb_25) {
          case 0: break;
          case 1: vp.mode = p.data_entry_27; break;
          case 2: vp.min = p.data_entry_27; break;
          case 3: vp.max = p.data_entry_27; break;
          case 4: vp.adsr1 = u16((vp.adsr1 & 0xFF) | ((0x7F - p.data_entry_27) << 8)); break;
          case 5: vp.adsr1 = u16((vp.adsr1 & 0xFF) | ((0x7F - p.data_entry_27) << 8) | 0x8000); break;
          case 6: vp.adsr1 = u16((vp.adsr1 & 0xFF0F) | ((p.data_entry_27 * 2) & 0xF0)); break;
          case 7: vp.adsr1 = u16((vp.adsr1 & 0xFFF0) | (p.data_entry_27 >> 3)); break;
          case 8: vp.adsr2 = u16((vp.adsr2 & 0x603F) | ((0x7F - p.data_entry_27) << 6)); break;
          case 9: vp.adsr2 = u16((vp.adsr2 & 0x603F) | ((0x7F - p.data_entry_27) << 6) | 0x8000); break;
          case 10: vp.adsr2 = u16((vp.adsr2 & 0xFFC0) | ((0x7F - p.data_entry_27) >> 3)); break;
          case 11: vp.adsr2 = u16((vp.adsr2 & 0xFFC0) | ((0x7F - p.data_entry_27) >> 3) | 0x20); break;
          case 12:
            if (p.data_entry_27 <= 0x40) vp.adsr2 = u16(vp.adsr2 | 0x4000);
            else vp.adsr2 = u16(vp.adsr2 & 0xBFFF);
            break;
          case 13:
            vp.adsr1 = u16(vp.reserved[0]);
            vp.adsr2 = u16(vp.reserved[1]);
            break;
        }
      }
    } else {
      vp = this.get_vab_tone(p, p.nrpn_msb_26 & 0xF, chan);
      switch (p.nrpn_lsb_25) {
        case 0: break;
        case 1: vp.mode = p.data_entry_27; break;
        case 2: vp.min = p.data_entry_27; break;
        case 3: vp.max = p.data_entry_27; break;
        case 4: vp.adsr1 = u16((vp.adsr1 & 0xFF) | ((0x7F - p.data_entry_27) << 8)); break;
        case 5: vp.adsr1 = u16((vp.adsr1 & 0xFF) | ((0x7F - p.data_entry_27) << 8) | 0x8000); break;
        case 6: vp.adsr1 = u16((vp.adsr1 & 0xFF0F) | ((p.data_entry_27 * 2) & 0xF0)); break;
        case 7: vp.adsr1 = u16((vp.adsr1 & 0xFFF0) | (p.data_entry_27 >> 3)); break;
        case 8: vp.adsr2 = u16((vp.adsr2 & 0x603F) | ((0x7F - p.data_entry_27) << 6)); break;
        case 9: vp.adsr2 = u16((vp.adsr2 & 0x603F) | ((0x7F - p.data_entry_27) << 6) | 0x8000); break;
        case 10: vp.adsr2 = u16((vp.adsr2 & 0xFFC0) | ((0x7F - p.data_entry_27) >> 3)); break;
        case 11: vp.adsr2 = u16((vp.adsr2 & 0xFFC0) | ((0x7F - p.data_entry_27) >> 3) | 0x20); break;
        case 12:
          if (p.data_entry_27 <= 0x40) vp.adsr2 = u16(vp.adsr2 | 0x4000);
          else vp.adsr2 = u16(vp.adsr2 & 0xBFFF);
          break;
        case 13:
          vp.adsr1 = u16(vp.reserved[0]);
          vp.adsr2 = u16(vp.reserved[1]);
          return;
        case 23:
          p.before_note_13 = p.data_entry_27;
          break;
      }
    }
  }

  control_change(chan, c1, c2) {
    const p = this.smf_midi[chan];
    let vol_flag = 0;
    let port = 0;

    switch (c1) {
      case 0x0: p.bank_change_5A = u8(c2); break;
      case 0x1: {
        if (p.mod_mode_20 < 0x40) {
          p.mod_2 = u8(c2);
          p.mod_limit_1E = s16(c2 << 1);
          if (p.mod_speed_18 !== 0 && p.mod_limit_1E !== 0) {
            p.mod_add_1A = s16(Math.trunc((p.mod_limit_1E * 4) / p.mod_speed_18));
          } else {
            p.mod_depth_1C = 0;
            for (let i = 0; i < this.sd_reserved_voice; i++) {
              if (this.smf_port[i].midi_ch_3 === chan) this.pitch_calc(this.smf_port[i], 1);
            }
          }
          if (!c2 || p.mod_add_1A === 0) {
            p.mod_depth_1C = 0;
            for (let i = 0; i < this.sd_reserved_voice; i++) {
              if (this.smf_port[i].midi_ch_3 === chan) this.pitch_calc(this.smf_port[i], 1);
            }
          }
        } else {
          p.mod_2 = u8(c2);
          p.mod_speed_18 = u16(c2);
          if (p.mod_speed_18 !== 0 && p.mod_limit_1E !== 0) {
            p.mod_add_1A = s16(Math.trunc(p.mod_limit_1E / p.mod_speed_18) * 2);
          } else {
            p.mod_depth_1C = 0;
            for (let i = 0; i < this.sd_reserved_voice; i++) {
              if (this.smf_port[i].midi_ch_3 === chan) this.pitch_calc(this.smf_port[i], 1);
            }
          }
          if (!c2 || p.mod_add_1A === 0) {
            p.mod_depth_1C = 0;
            for (let i = 0; i < this.sd_reserved_voice; i++) {
              if (this.smf_port[i].midi_ch_3 === chan) this.pitch_calc(this.smf_port[i], 1);
            }
          }
        }
        this.set_midi_info(4 /*SD_MIDI_MOD*/, chan, p.mod_2);
        break;
      }
      case 0x2:
        if (p.mod_mode_20 < 0x40) p.mod_speed_18 = u16(c2);
        else p.mod_limit_1E = s16(c2 << 1);
        break;
      case 0x3: p.mod_mode_20 = u8(c2); break;
      case 0x4: p.bend_mode_10 = u8(c2); break;
      case 0x5: p.porta_28 = s16(c2); break;
      case 0x7:
        p.mvol_3 = u8(c2);
        vol_flag = 1;
        this.set_midi_info(3 /*SD_MIDI_VOL*/, chan, p.mvol_3);
        break;
      case 0xA:
        if (c2) p.pan_1 = u8(c2);
        else p.pan_1 = 1;
        vol_flag = 1;
        this.set_midi_info(2 /*SD_MIDI_PAN*/, chan, p.pan_1);
        break;
      case 0xB:
        p.express_5 = u8(c2);
        vol_flag = 1;
        this.set_midi_info(5 /*SD_MIDI_EXP*/, chan, p.express_5);
        break;
      case 0xC:
        p.vol_mode_11 = u8(c2);
        vol_flag = 1;
        break;
      case 0xD:
        p.rdms_57 = u8(c2);
        for (let vc = 0; vc < this.sd_reserved_voice; vc++) {
          if (chan === this.smf_port[vc].midi_ch_3) this.smf_port[vc].rdms_43 = p.rdms_57;
        }
        break;
      case 0xE:
        p.rdmdm_59 = u8(c2);
        for (let vc = 0; vc < this.sd_reserved_voice; vc++) {
          if (chan === this.smf_port[vc].midi_ch_3) this.smf_port[vc].rdmdm_45 = p.rdmdm_59;
        }
        break;
      case 0xF: p.wide_flag_21 = u8(c2); break;
      case 0x10: p.key_pan_22 = u16(c2); break;
      case 0x14: p.vibhs_39 = u8(c2 << 1); break;
      case 0x15: p.vibcad_3B = u8(c2); break;
      case 0x16:
        p.vibdm_3E = u16(c2 << 4);
        p.vibd_3C = u16(c2 << 4);
        p.vibcs_3A = 0;
        p.vibcadw_34 = 1;
        break;
      case 0x17:
        p.vibcs_3A = u8(c2);
        if (c2 !== 0) {
          if (p.vibdm_3E !== 0) {
            p.vibad_40 = Math.trunc(p.vibdm_3E / c2);
            if (p.vibad_40 === 0) p.vibad_40 = 1;
          }
        }
        break;
      case 0x19: p.trehs_51 = u8(c2 << 1); break;
      case 0x1A: p.trecad_53 = u8(c2); break;
      case 0x1B:
        p.tredm_4A = u16(c2 << 7);
        p.tred_48 = u16(c2 << 7);
        p.trecs_52 = 0;
        p.trecadw_44 = 1;
        break;
      case 0x1C:
        p.trecs_52 = u8(c2);
        if (c2 !== 0) {
          if (p.tredm_4A !== 0) {
            p.tread_4C = Math.trunc(p.tredm_4A / c2);
            if (p.tread_4C === 0) p.tread_4C = 1;
          }
        }
        break;
      case 0x1E:
        this.smf_song[chan >> 4].midi_master_vol_538 = u16(c2);
        this.seq_master_vol_set(chan >> 4);
        break;
      case 0x40: {
        for (let vc = 0; vc < this.sd_reserved_voice; vc++) {
          if (chan === this.smf_port[vc].midi_ch_3) {
            if (c2 < 0x40) {
              for (let i = 0; i < this.sd_reserved_voice; i++) {
                if (this.smf_port[i].midi_ch_3 === chan && this.smf_port[i].pedal_1B !== 0 && this.smf_port[i].velo_1A & 0x80) {
                  port |= this.spu_ch_tbl[i];
                  this._SpuSetKey(0, this.spu_ch_tbl[i]);
                  this.smf_port[i].pedal_1B = 0;
                  this.smf_port[i].stat_16 = 0;
                }
              }
              this.smf_port[vc].pedal_1B = 0;
            } else {
              this.smf_port[vc].pedal_1B = 1;
            }
          }
        }
        if (c2 < 0x40) this.smf_midi[chan].pedal_6 = 0;
        else this.smf_midi[chan].pedal_6 = 1;
        break;
      }
      case 0x5B: p.rev_depth_24 = u8(c2 & 0x7F); break;
      case 0x6:
        p.data_entry_27 = u8(c2);
        if (p.nrpn_msb_26 !== 0x14 && p.nrpn_msb_26 !== 0x1E) {
          this.smf_data_entry(p, chan);
        }
        break;
      case 0x62: p.nrpn_lsb_25 = u8(c2); break;
      case 0x63: p.nrpn_msb_26 = u8(c2); break;
      case 0x76:
        if (c2 < 0x40) {
          if (c2 <= 0x20) {
            this.smf_song[chan >> 4].mf_seq_beat_51C = 0;
            this.smf_song[chan >> 4].smf_beat_stat_52E = u8(c2);
          } else {
            this.smf_song[chan >> 4].smf_beat_stat_52E = u8(c2 - 0x21);
          }
        } else {
          this.smf_song[chan >> 4].smf_control_stat_52F = u8(c2);
        }
        break;
      case 0x77:
        this.tone_adsr_back(this.smf_song[chan >> 4].sd_seq_vab_id_508);
        break;
      case 0x78:
      case 0x79:
      case 0x7B:
        this.sound_seq_off(chan >> 4);
        break;
      case 0x7E: p.mode_12 = u8(c2); break;
    }

    if (port !== 0) {
      this._SpuSetKey(0, port);
    }
    if (vol_flag !== 0) {
      for (let vc = 0; vc < this.sd_reserved_voice; vc++) {
        if (chan === this.smf_port[vc].midi_ch_3 && this.smf_port[vc].stat_16 !== 0) {
          this.volume_calc(this.smf_port[vc], this.smf_midi[chan]);
          this.smf_vol_set(chan, vc, this.smf_port[vc].l_vol_C, this.smf_port[vc].r_vol_E);
        }
      }
    }
  }

  seq_master_vol_set(access_num) {
    for (let vc = 0; vc < this.sd_reserved_voice; vc++) {
      if ((this.smf_port[vc].midi_ch_3 >> 4) === access_num) {
        this.smf_vol_set(this.smf_port[vc].midi_ch_3, vc, this.smf_port[vc].l_vol_C, this.smf_port[vc].r_vol_E);
      }
    }
  }

  program_change(chan, c1) {
    this.smf_midi[chan].prog_no_0 = u8(c1);
  }

  chan_press(chan, c1) {}

  pitch_bend(chan, c1, c2) {
    this.smf_midi[chan].pbend_7 = u8(c2 & 0x7F);
    this.set_midi_info(1 /*SD_MIDI_BEND*/, chan, c2);
  }

  // =====================================================================
  // SFX path (smf_snd.c) — used by the game for non-sequenced sounds
  // (room/cutscene ambience, radio static, ...). VERBATIM ports of
  // SdVoKeyOn (0x800A0AA0), SdUtKeyOnV (0x800A0F80), SdVoKeyOff
  // (0x800A0CFC). Note SdUtKeyOnV's quirk faithfully kept: the
  // post-key-on wait polls SpuGetKeyStatus(spu_ch_tbl[vo] == 1) — i.e.
  // voice 0's status when vo != 0 — exactly like the retail driver.
  // =====================================================================
  SdVoKeyOn(vab_pro, pitch, voll, volr) {
    vab_pro |= 0; pitch |= 0;
    const prog = vab_pro & 0x7F;
    const vabid = vab_pro >> 8;
    const note = pitch >> 8;
    const sd_vh = this.vab_h[vabid].vh_addr_4;
    this.sd_int_flag = true;
    let c = 0;
    for (let pc = 0; pc < prog; pc++) {
      if (sd_vh.vab_prog[pc].tones !== 0) c++;
    }
    const sd_vab_prog = sd_vh.vab_prog[prog];
    let vc = 0;
    for (let tone = 0; tone < sd_vab_prog.tones; tone++) {
      const sd_vag_atr = sd_vh.vag_atr[(c * 16) + tone];
      if (sd_vag_atr.vag === 0 || sd_vag_atr.min > note || sd_vag_atr.max < note) continue;
      // find a free voice: keyed-off first, then a free port
      vc = 0;
      while (this._SpuGetKeyStatus(this.spu_ch_tbl[vc]) !== KEYSTATUS.SPU_OFF) {
        if (++vc > (this.sd_reserved_voice - 1)) { vc = -1; break; }
      }
      if (vc === -1) {
        vc = 0;
        while (this.smf_port[vc].stat_16 !== 0) {
          if (++vc > (this.sd_reserved_voice - 1)) { vc = -1; break; }
        }
      }
      if (vc !== -1) {
        vc = this.SdUtKeyOnV(vc, vabid, prog, tone, note, pitch & 0xFF, voll, volr);
      }
    }
    this.sd_int_flag = false;
    return vc;
  }

  SdUtKeyOnV(voice, vabid, prog, tone, note, fine, voll, volr) {
    voice |= 0; vabid |= 0; prog |= 0; tone |= 0; note |= 0; fine |= 0;
    if (tone >= 0x10 || prog >= 0x80 || note >= 0x80) return -1;
    this.sd_int_flag = true;
    let vo = voice;
    if ((this.sd_reserved_voice - 1) < vo) vo = -1;
    if (vo !== -1) {
      const sd_vh = this.vab_h[vabid].vh_addr_4;
      const sd_vab_prog = sd_vh.vab_prog[prog];
      const note_base = note << 8;
      const note_value = note_base + fine;
      const sd_vag_atr = sd_vh.vag_atr[(prog * 16) + tone];
      if (sd_vag_atr.vag === 0) { this.sd_int_flag = false; return -1; }
      if (note >= sd_vag_atr.min && sd_vag_atr.max >= note) {
        this.rr_off(vo);
        let stat;
        do {
          this._SpuSetKey(0, this.spu_ch_tbl[vo]);
          stat = this._SpuGetKeyStatus(this.spu_ch_tbl[vo]);
        } while (stat !== KEYSTATUS.SPU_OFF_ENV_ON && stat !== KEYSTATUS.SPU_OFF);

        // VAG address: sum of the per-VAG size table entries before this one
        let vag_offset = 0;
        const addrBase = (sd_vh.vab_h.ps * 512) + 2080;
        const dv = new DataView(sd_vh.bytes.buffer, sd_vh.bytes.byteOffset + addrBase);
        for (let i = 0; i < sd_vag_atr.vag; i++) {
          vag_offset += dv.getUint16(i * 2, true);
        }

        const s_attr = this.s_attr;
        s_attr.mask = 0x7019F;
        s_attr.volmode.left = 0;
        s_attr.volmode.right = 0;
        vag_offset = (vag_offset * 8);
        s_attr.voice = this.spu_ch_tbl[vo];
        s_attr.addr = this.vab_h[vabid].vb_start_addr_10 + vag_offset;

        s_attr.adsr1 = sd_vag_atr.adsr1;
        this.smf_port[vo].adsr1_46 = s_attr.adsr1;
        s_attr.adsr2 = sd_vag_atr.adsr2;
        this.smf_port[vo].adsr2_48 = s_attr.adsr2;
        s_attr.a_mode = !(sd_vag_atr.adsr1 & 0x80) ? 1 : 5;
        s_attr.loop_addr = s_attr.addr;

        const port = this.smf_port[vo];
        port.center_1E = sd_vag_atr.center;
        port.shift_1F = sd_vag_atr.shift;
        port.bend_min_1D = sd_vag_atr.pbmin;
        port.bend_max_1C = sd_vag_atr.pbmax;
        port.vc_0 = vo;
        port.prog_2 = prog;
        port.tone_4 = tone;
        port.note_6 = note_value >> 8;
        port.midi_ch_3 = 0x20;          // the SFX channel (key_off of the seq never sees it)
        port.stat_16 = 1;
        port.pvol_10 = sd_vab_prog.mvol;
        port.ppan_12 = sd_vab_prog.mpan;
        port.tvol_11 = sd_vag_atr.vol;
        port.tpan_13 = sd_vag_atr.pan;
        port.vab_id_52 = vabid;

        let pan = ((this.vab_h[vabid].mpan_1B & 0xFF) + port.ppan_12 + port.tpan_13) - 0x80;
        if (pan < 0) pan = 0;
        if (pan > 0x7F) pan = 0x7F;
        port.pan_14 = pan;

        let master_vol_temp = this.vab_h[vabid].mvol_18 & 0xFF;
        master_vol_temp = ((master_vol_temp * port.pvol_10) * port.tvol_11) >> 7;
        const volume_scale = 2;
        let r_vol, l_vol;
        if (pan >= 0x40) {
          r_vol = master_vol_temp;
          l_vol = ((0x40 - (pan & 0x3F)) * (r_vol * volume_scale)) >> 7;
        } else {
          l_vol = master_vol_temp;
          r_vol = pan;
          r_vol = (r_vol * (l_vol * volume_scale)) >> 7;
        }
        const master_vol_byte = this.vab_h[vabid].mvol_18 & 0xFF;
        l_vol = (l_vol * master_vol_byte) >> 7;
        port.l_vol_C = (l_vol * voll) >> 7;
        r_vol = (r_vol * master_vol_byte) >> 7;
        port.r_vol_E = (r_vol * volr) >> 7;

        if (this.sd_mono_st_flag) {
          l_vol = (port.l_vol_C + port.r_vol_E) >> 1;
          port.r_vol_E = l_vol;
          port.l_vol_C = l_vol;
        }

        s_attr.volume.left = port.l_vol_C;
        s_attr.volume.right = port.r_vol_E;
        s_attr.pitch = this.Note2Pitch(note, fine, sd_vag_atr.center, sd_vag_atr.shift);
        do {
          this._SpuSetKeyOnWithAttr(s_attr);
        }
        while (this._SpuGetKeyStatus(this.spu_ch_tbl[vo] === 1 ? 1 : 0) === 0);

        if (sd_vag_atr.mode & (1 << 2)) {
          this._SpuSetReverbVoice(true, this.spu_ch_tbl[vo]);
        } else {
          this._SpuSetReverbVoice(false, this.spu_ch_tbl[vo]);
        }
      } else {
        vo = NO_VALUE;
      }
    } else {
      vo = NO_VALUE;
    }
    this.sd_int_flag = false;
    return vo;
  }

  SdVoKeyOff(vab_pro, pitch) {
    vab_pro |= 0; pitch |= 0;
    let voices = 0;
    this.sd_int_flag = true;
    for (let i = 0; i < this.sd_reserved_voice; i++) {
      if (this.smf_port[i].stat_16 !== 0 &&
          this.smf_port[i].midi_ch_3 === 0x20 &&
          this.smf_port[i].note_6 === (pitch >> 8) &&
          this.smf_port[i].vab_id_52 === (vab_pro >> 8) &&
          this.smf_port[i].prog_2 === (vab_pro & 0x7F)) {
        voices |= this.spu_ch_tbl[i];
        this.smf_port[i].stat_16 = 0;
        this.smf_port[i].note_6 = 0;
        this.adsr_set(i, this.smf_port[i]);
        this._SpuSetKey(0, this.spu_ch_tbl[i]);
      }
    }
    this._SpuSetKey(0, voices);
    this.sd_int_flag = false;
  }
}
