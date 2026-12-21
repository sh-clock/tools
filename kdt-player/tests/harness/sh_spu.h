/* sh_spu.h — PlayStation SPU for the reference harness.
 * Core per-sample math ported VERBATIM from libretro/swanstation src/core/spu.cpp + spu.h
 * (GPL-3.0, Copyright 2019-2021 Connor McLaughlin <stenzek@gmail.com>). Adaptations:
 * plain C, no timing-event system (harness drives time via sh_spu_advance_to()),
 * KON/KOFF batching modelled identically to SPU::Execute(). */
#ifndef SH_SPU_H
#define SH_SPU_H

#include "sh_types.h"

#define SH_SPU_RAM_SIZE   0x80000
#define SH_SPU_NUM_VOICES 24
#define SH_SPU_SAMPLE_RATE 44100
#define SH_SPU_SYSCLK_PER_SAMPLE 768

typedef enum {
    SH_ADSR_OFF = 0,
    SH_ADSR_ATTACK = 1,
    SH_ADSR_DECAY = 2,
    SH_ADSR_SUSTAIN = 3,
    SH_ADSR_RELEASE = 4
} ShAdsrPhase;

typedef struct {
    /* counters: bits 4..11 interpolation index, bits 12..16 sample index (u32 promoted) */
    u32 counter_bits;
} ShVoiceCounter;

typedef struct {
    u8 bits;
} ShAdpcmFlags;
#define SH_FLAG_LOOP_END   0x01
#define SH_FLAG_LOOP_REPEAT 0x02
#define SH_FLAG_LOOP_START 0x04

typedef struct {
    /* envelope state */
    s32 counter;
    u8 rate;
    u8 decreasing;
    u8 exponential;
} ShVolumeEnvelope;

typedef struct {
    ShVolumeEnvelope env;
    u8 envelope_active;
    s16 current_level;
} ShVolumeSweep;

typedef struct {
    /* registers (hardware view) */
    u16 reg_volume_left, reg_volume_right;  /* raw 16-bit registers */
    u16 reg_sample_rate;                    /* pitch */
    u16 reg_start_address;                  /* 8-byte units */
    u16 reg_adsr_lo, reg_adsr_hi;           /* raw ADSR halves */
    u16 reg_adsr_volume;                    /* current envelope level (r/o) */
    u16 reg_repeat_address;                 /* 8-byte units */

    /* DuckStation Voice state */
    u16 current_address;      /* 8-byte units */
    ShVoiceCounter counter;
    ShAdpcmFlags current_block_flags;
    u8 is_first_block;
    s16 current_block_samples[3 + 28];
    s16 adpcm_last_samples[2];
    s32 last_volume;
    ShVolumeSweep left_volume, right_volume;
    ShVolumeEnvelope adsr_envelope;
    ShAdsrPhase adsr_phase;
    s16 adsr_target;
    u8 has_samples;
    u8 ignore_loop_address;
} ShVoice;

typedef struct {
    u16 vLOUT, vROUT, mBASE;
    u16 rev[32]; /* FB_SRC_A, FB_SRC_B, IIR_ALPHA, ACC_COEF_A..D, IIR_COEF, FB_ALPHA, FB_X,
                    IIR_DEST_A[2], ACC_SRC_A[2], ACC_SRC_B[2], IIR_SRC_A[2], IIR_DEST_B[2],
                    ACC_SRC_C[2], ACC_SRC_D[2], IIR_SRC_B[2], MIX_DEST_A[2], MIX_DEST_B[2],
                    IN_COEF[2] */
} ShReverbRegisters;

typedef struct {
    u8 ram[SH_SPU_RAM_SIZE];

    /* SPUCNT bits we track */
    u8 cnt_enable;        /* bit15 */
    u8 cnt_mute_n;        /* bit14 */
    u8 cnt_noise_clock;   /* bits8-13 */
    u8 cnt_reverb_master_enable; /* bit7 */
    u8 cnt_irq9_enable;   /* bit6 */

    u16 main_volume_left_reg, main_volume_right_reg;
    ShVolumeSweep main_volume_left, main_volume_right;
    u16 cd_audio_volume_left, cd_audio_volume_right;

    u32 key_on_register, key_off_register;
    u32 endx_register;
    u32 pitch_modulation_enable_register;
    u32 noise_mode_register;
    u32 reverb_on_register;

    /* noise state (Dr Hell waveform from pcsx-r via swanstation) */
    u32 noise_count;
    u16 noise_level;

    ShReverbRegisters reverb_regs;
    u32 reverb_base_address;   /* 4-byte units, = (mBASE << 2) & 0x3FFFF */
    u32 reverb_current_address;
    s16 reverb_downsample_buffer[2][128];
    s16 reverb_upsample_buffer[2][64];
    u32 reverb_resample_buffer_position;

    /* host-side key state (PsyQ _spu_keystat) */
    u32 keystat;

    ShVoice voices[SH_SPU_NUM_VOICES];

    /* ---- harness timeline state ---- */
    s64 sim_time;         /* sysclk ticks since SPU boot */
    s64 samples_emitted;  /* number of samples generated so far */

    /* output accumulation */
    s16 *out;             /* PCM interleaved L,R */
    size_t out_len, out_cap;
} ShSpu;

void sh_spu_init(ShSpu *spu);
void sh_spu_advance_to(ShSpu *spu, s64 time);
s16 *sh_spu_release_output(ShSpu *spu, size_t *len);

/* register-level API (each write first advances to sim_time) */
void sh_spu_write_voice_reg(ShSpu *spu, u32 voice, u32 reg_ofs, u16 value);
u16 sh_spu_read_voice_reg(ShSpu *spu, u32 voice, u32 reg_ofs);
void sh_spu_set_key_on(ShSpu *spu, u32 voice_bits);
void sh_spu_set_key_off(ShSpu *spu, u32 voice_bits);
void sh_spu_write_main_volume(ShSpu *spu, int ch, u16 value);
void sh_spu_write_reverb_reg(ShSpu *spu, u32 reg, u16 value);
void sh_spu_write_spucnt(ShSpu *spu, u16 value);
void sh_spu_write_ram(ShSpu *spu, u32 addr, const u8 *data, u32 size);
s32 sh_spu_get_key_status(ShSpu *spu, u32 voice_bit);
void sh_spu_set_reverb_work_area_base(ShSpu *spu, u16 mbase);

#endif
