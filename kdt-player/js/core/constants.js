// constants.js — PsyQ / libsd constants (values verified against the decomp headers).

export const SD_VOICE_COUNT = 24;
export const SD_ALLOC_SLOTS = 16;
export const SD_VAB_SLOTS = 16;

// MIDI header magic (u32 little-endian reads of the first 4 bytes)
export const SD_MAGIC_SEQp = 0x53455170;
export const SD_MAGIC_MThd = 0x6468544d;
export const SD_MAGIC_KDT = 0x2054444b;
export const SD_MAGIC_KDT1 = 0x3154444b;

export const SEQ_NON = 0, SEQ_PLAY = 1, SEQ_STOP = 2, SEQ_END = 3, SEQ_PAUSE = 4;
export const SEQ_MODE = 0, SMF_MODE = 1, KDT_MODE = 2;
export const NO_VALUE = -1;

// SpuVoiceAttr masks (PsyQ)
export const SPU_VOICE_VOLL = 1 << 0;
export const SPU_VOICE_VOLR = 1 << 1;
export const SPU_VOICE_VOLMODEL = 1 << 2;
export const SPU_VOICE_VOLMODER = 1 << 3;
export const SPU_VOICE_PITCH = 1 << 4;
export const SPU_VOICE_SAMPLE_NOTE = 1 << 5;
export const SPU_VOICE_NOTE = 1 << 6;
export const SPU_VOICE_WDSA = 1 << 7;
export const SPU_VOICE_ADSR_AMODE = 1 << 8;
export const SPU_VOICE_ADSR_SMODE = 1 << 9;
export const SPU_VOICE_ADSR_RMODE = 1 << 10;
export const SPU_VOICE_ADSR_AR = 1 << 11;
export const SPU_VOICE_ADSR_DR = 1 << 12;
export const SPU_VOICE_ADSR_SR = 1 << 13;
export const SPU_VOICE_ADSR_RR = 1 << 14;
export const SPU_VOICE_ADSR_SL = 1 << 15;
export const SPU_VOICE_LSAX = 1 << 16;
export const SPU_VOICE_ADSR_ADSR1 = 1 << 17;
export const SPU_VOICE_ADSR_ADSR2 = 1 << 18;

export const SPU_ON = 1;
export const SPU_OFF = 0;

// SpuReverbAttr masks
export const SPU_REV_MODE = 1 << 0;
export const SPU_REV_DEPTHL = 1 << 1;
export const SPU_REV_DEPTHR = 1 << 2;
export const SPU_REV_DELAYTIME = 1 << 3;
export const SPU_REV_FEEDBACK = 1 << 4;
export const SPU_REV_MODE_MAX = 10;

// SpuCommonAttr masks
export const SPU_COMMON_MVOLL = 1 << 0;
export const SPU_COMMON_MVOLR = 1 << 1;
export const SPU_COMMON_MVOLMODEL = 1 << 2;
export const SPU_COMMON_MVOLMODER = 1 << 3;

// Key statuses (PsyQ SpuGetKeyStatus)
export const KEYSTATUS = { SPU_OFF: 0, SPU_ON: 1, SPU_OFF_ENV_ON: 2, SPU_ON_ENV_OFF: 3 };

// Timing (verified): RCNT2 target 7328 at sysclk/8 → 58624 sysclk ticks per
// sequencer interrupt = 577.8704 Hz; SPU sample = 768 sysclk ticks (44100 Hz).
export const SYSCLK_PER_SEQ_TICK = 58624;
export const SYSCLK_PER_SAMPLE = 768;
export const SEQ_TICK_RATE = 33868800 / SYSCLK_PER_SEQ_TICK; // 577.8704 Hz
export const MASTER_CLOCK = 33868800;

// Game constants for BGM playback (from sd_call.c)
export const BGM_VAB_SPU_ADDR = 0x58F50;   // D_800A9FDC[AudioType_MusicKeys]
export const BGM_SEQ_VOL = (40 * 128) >> 7; // 40 — Sd_BgmVolumeSet(40,40) with globalVolumeBgm 128.
// Retail-default chain (agent D, session 7): SD_Init sets the globals to
// Q7_CLAMPED(1.0)=127, but the KCET logo — the FIRST screen, before any
// BGM/SFX — runs Settings_RestoreDefaults → Sd_GlobalVolumeSet(Q7(1.0)=128,
// 128, 128) (b_konami.c:150, settings_reset.c:13-31). Every note the retail
// game ever plays uses the 128 globals: SdSeqSetVol(0, (40*128)>>7, …) = (40,40)
export const REVERB_DEPTH_GAME = 20;        // SdUtSetReverbDepth(20,20) → vLOUT/vROUT = 20<<8
export const MAIN_VOLUME_GAME = 127;        // SdSetMVol(127,127) → regs 0x3F80
