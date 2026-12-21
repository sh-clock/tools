/* sh_spu.c — PlayStation SPU reference implementation for the harness.
 * Per-sample math ported VERBATIM from libretro/swanstation src/core/spu.cpp (GPL-3.0).
 * The timeline model: sim_time in sysclk ticks (33.8688 MHz), one output sample per
 * 768 ticks. Register writes take effect for the next generated sample; KON/KOFF
 * take effect one sample later (DuckStation applies them after the first sample of
 * the next Execute batch — see spu.cpp Execute() "Key off/on voices after the first frame"). */
#include "sh_spu.h"
#include "psyq/libspu.h"
#include "gauss_table.h"
#include <string.h>
#include <stdlib.h>
#include <stdio.h>

#define RAM_MASK (SH_SPU_RAM_SIZE - 1)
#define ENVELOPE_MIN_VOLUME 0
#define ENVELOPE_MAX_VOLUME 0x7FFF
#define NUM_SAMPLES_PER_ADPCM_BLOCK 28
#define NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK 3

static const s32 filter_table_pos[5] = {0, 60, 115, 98, 122};
static const s32 filter_table_neg[5] = {0, 0, -52, -55, -60};

static s32 clamp16(s32 v) { return v < -0x8000 ? -0x8000 : (v > 0x7FFF ? 0x7FFF : v); }
static s32 apply_volume(s32 sample, s16 volume) { return (sample * (s32)volume) >> 15; }

/* ---- ADSR table (VERBATIM from swanstation ComputeADSRTableEntries) ---- */
typedef struct { s32 ticks; s32 step; } ShAdsrTableEntry;
static ShAdsrTableEntry s_adsr_table[2][128];

static void compute_adsr_table(void)
{
    static int done = 0;
    if (done) return;
    for (u32 decreasing = 0; decreasing < 2; decreasing++) {
        for (u32 rate = 0; rate < 128; rate++) {
            if (rate < 48) {
                s_adsr_table[decreasing][rate].ticks = 1;
                if (decreasing != 0)
                    s_adsr_table[decreasing][rate].step =
                        (s32)((u32)(-8 + (s32)(rate & 3)) << (11 - (rate >> 2)));
                else
                    s_adsr_table[decreasing][rate].step = (7 - (s32)(rate & 3)) << (11 - (rate >> 2));
            } else {
                s_adsr_table[decreasing][rate].ticks = 1 << ((s32)(rate >> 2) - 11);
                if (decreasing != 0)
                    s_adsr_table[decreasing][rate].step = (-8 + (s32)(rate & 3));
                else
                    s_adsr_table[decreasing][rate].step = (7 - (s32)(rate & 3));
            }
        }
    }
    done = 1;
}

/* ---- ADSR register bitfield accessors (mirror spu.h ADSRRegister) ---- */
typedef union {
    u32 bits;
    struct { u16 bits_low, bits_high; };
} ShAdsrReg;
#define ADSR_SL(v)      ((v).bits & 0xF)
#define ADSR_DR(v)      (((v).bits >> 4) & 0xF)
#define ADSR_AR(v)      (((v).bits >> 8) & 0x7F)
#define ADSR_AEXP(v)    (((v).bits >> 15) & 1)
#define ADSR_RR(v)      (((v).bits >> 16) & 0x1F)
#define ADSR_REXP(v)    (((v).bits >> 21) & 1)
#define ADSR_SR(v)      (((v).bits >> 22) & 0x7F)
#define ADSR_SDEC(v)    (((v).bits >> 30) & 1)
#define ADSR_SEXP(v)    (((v).bits >> 31) & 1)

typedef union {
    u16 bits;
} ShVolumeRegister;
#define VOLREG_SWEEP_MODE(v) (((v).bits >> 15) & 1)
/* fixed_volume_shr1 is BitField<int16_t, 0, 15> — SIGNED 15-bit (sign-extended) */
#define VOLREG_FIXED(v)      ((s32)(((s32)((v).bits << 17)) >> 17))
#define VOLREG_SWEEP_RATE(v) ((v).bits & 0x7F)
#define VOLREG_SWEEP_EXP(v)  (((v).bits >> 14) & 1)
#define VOLREG_SWEEP_DEC(v)  (((v).bits >> 13) & 1)

/* ---- VolumeEnvelope / VolumeSweep (VERBATIM logic) ---- */
static void env_reset(ShVolumeEnvelope *e, u8 rate_, u8 decreasing_, u8 exponential_)
{
    e->rate = rate_;
    e->decreasing = decreasing_;
    e->exponential = exponential_;
    e->counter = s_adsr_table[decreasing_][rate_].ticks;
}

static s16 env_tick(ShVolumeEnvelope *e, s16 current_level)
{
    e->counter--;
    if (e->counter > 0)
        return current_level;

    s32 this_step = s_adsr_table[e->decreasing][e->rate].step;
    e->counter = s_adsr_table[e->decreasing][e->rate].ticks;

    if (e->exponential) {
        if (e->decreasing)
            this_step = (this_step * current_level) >> 15;
        else {
            if (current_level >= 0x6000) {
                if (e->rate < 40)
                    this_step >>= 2;
                else if (e->rate >= 44)
                    e->counter >>= 2;
                else {
                    this_step >>= 1;
                    e->counter >>= 1;
                }
            }
        }
    }

    s32 v = (s32)current_level + this_step;
    if (v < ENVELOPE_MIN_VOLUME) v = ENVELOPE_MIN_VOLUME;
    if (v > ENVELOPE_MAX_VOLUME) v = ENVELOPE_MAX_VOLUME;
    return (s16)v;
}

static void sweep_reset(ShVolumeSweep *s, u16 reg_bits)
{
    ShVolumeRegister reg; reg.bits = reg_bits;
    if (!VOLREG_SWEEP_MODE(reg)) {
        s->current_level = (s16)(VOLREG_FIXED(reg) * 2);
        s->envelope_active = 0;
        return;
    }
    env_reset(&s->env, (u8)VOLREG_SWEEP_RATE(reg),
              (u8)VOLREG_SWEEP_DEC(reg), (u8)VOLREG_SWEEP_EXP(reg));
    s->envelope_active = 1;
}

static void sweep_tick(ShVolumeSweep *s)
{
    if (!s->envelope_active)
        return;
    s->current_level = env_tick(&s->env, s->current_level);
    s->envelope_active = s->env.decreasing
        ? (s->current_level > ENVELOPE_MIN_VOLUME)
        : (s->current_level < ENVELOPE_MAX_VOLUME);
}

/* ---- Voice (VERBATIM logic) ---- */
static ShAdsrPhase get_next_adsr_phase(ShAdsrPhase phase)
{
    switch (phase) {
    case SH_ADSR_ATTACK: return SH_ADSR_DECAY;
    case SH_ADSR_DECAY:  return SH_ADSR_SUSTAIN;
    case SH_ADSR_SUSTAIN: return SH_ADSR_SUSTAIN;
    default: break;
    }
    return SH_ADSR_OFF;
}

static ShAdsrReg voice_adsr(const ShVoice *v)
{
    ShAdsrReg r;
    r.bits_low = v->reg_adsr_lo;
    r.bits_high = v->reg_adsr_hi;
    r.bits = ((u32)v->reg_adsr_hi << 16) | v->reg_adsr_lo;
    return r;
}

static void voice_update_adsr_envelope(ShVoice *v)
{
    ShAdsrReg adsr = voice_adsr(v);
    switch (v->adsr_phase) {
    case SH_ADSR_OFF:
        v->adsr_target = 0;
        env_reset(&v->adsr_envelope, 0, 0, 0);
        return;
    case SH_ADSR_ATTACK:
        v->adsr_target = 32767;
        env_reset(&v->adsr_envelope, (u8)ADSR_AR(adsr), 0, (u8)ADSR_AEXP(adsr));
        break;
    case SH_ADSR_DECAY: {
        s32 sl = (s32)((u32)(ADSR_SL(adsr) + 1) * 0x800);
        if (sl > ENVELOPE_MAX_VOLUME) sl = ENVELOPE_MAX_VOLUME;
        v->adsr_target = (s16)sl;
        env_reset(&v->adsr_envelope, (u8)(ADSR_DR(adsr) << 2), 1, 1);
        break;
    }
    case SH_ADSR_SUSTAIN:
        v->adsr_target = 0;
        env_reset(&v->adsr_envelope, (u8)ADSR_SR(adsr), (u8)ADSR_SDEC(adsr), (u8)ADSR_SEXP(adsr));
        break;
    case SH_ADSR_RELEASE:
        v->adsr_target = 0;
        env_reset(&v->adsr_envelope, (u8)(ADSR_RR(adsr) << 2), 1, (u8)ADSR_REXP(adsr));
        break;
    }
}

static void voice_key_on(ShVoice *v)
{
    v->current_address = v->reg_start_address & (u16)~1;
    v->counter.counter_bits = 0;
    v->reg_adsr_volume = 0;
    v->adpcm_last_samples[0] = v->adpcm_last_samples[1] = 0;
    for (u32 i = 0; i < NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK; i++)
        v->current_block_samples[NUM_SAMPLES_PER_ADPCM_BLOCK + i] = 0;
    v->has_samples = 0;
    v->is_first_block = 1;
    v->ignore_loop_address = 0;
    v->adsr_phase = SH_ADSR_ATTACK;
    voice_update_adsr_envelope(v);
}

static void voice_key_off(ShVoice *v)
{
    if (v->adsr_phase == SH_ADSR_OFF || v->adsr_phase == SH_ADSR_RELEASE)
        return;
    v->adsr_phase = SH_ADSR_RELEASE;
    voice_update_adsr_envelope(v);
}

static void voice_force_off(ShVoice *v)
{
    if (v->adsr_phase == SH_ADSR_OFF)
        return;
    v->reg_adsr_volume = 0;
    v->adsr_phase = SH_ADSR_OFF;
}

static void voice_tick_adsr(ShVoice *v)
{
    v->reg_adsr_volume = (u16)env_tick(&v->adsr_envelope, (s16)v->reg_adsr_volume);
    if (v->adsr_phase != SH_ADSR_SUSTAIN) {
        int reached = v->adsr_envelope.decreasing
            ? ((s16)v->reg_adsr_volume <= v->adsr_target)
            : ((s16)v->reg_adsr_volume >= v->adsr_target);
        if (reached) {
            v->adsr_phase = get_next_adsr_phase(v->adsr_phase);
            voice_update_adsr_envelope(v);
        }
    }
}

/* ADPCM block decode (VERBATIM) */
typedef struct {
    u8 shift_filter, flags;
    u8 data[14];
} ShAdpcmBlock;

static u8 adpcm_get_shift(const ShAdpcmBlock *b)
{
    u8 shift = b->shift_filter & 0x0F;
    return shift > 12 ? 9 : shift;
}
static u8 adpcm_get_filter(const ShAdpcmBlock *b)
{
    u8 f = (b->shift_filter >> 4) & 0x07;
    return f > 4 ? 4 : f;
}
static u8 adpcm_get_nibble(const ShAdpcmBlock *b, u32 index)
{
    return (b->data[index / 2] >> ((index % 2) * 4)) & 0x0F;
}

static void voice_decode_block(ShVoice *v, const ShAdpcmBlock *block)
{
    /* store samples needed for interpolation */
    v->current_block_samples[2] = v->current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + NUM_SAMPLES_PER_ADPCM_BLOCK - 1];
    v->current_block_samples[1] = v->current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + NUM_SAMPLES_PER_ADPCM_BLOCK - 2];
    v->current_block_samples[0] = v->current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + NUM_SAMPLES_PER_ADPCM_BLOCK - 3];

    const u8 shift = adpcm_get_shift(block);
    const u8 filter_index = adpcm_get_filter(block);
    const s32 filter_pos = filter_table_pos[filter_index];
    const s32 filter_neg = filter_table_neg[filter_index];
    s16 last_samples[2] = {v->adpcm_last_samples[0], v->adpcm_last_samples[1]};

    for (u32 i = 0; i < NUM_SAMPLES_PER_ADPCM_BLOCK; i++) {
        s32 sample = (s32)((s16)((u16)(adpcm_get_nibble(block, i) << 12)) >> shift);
        sample += (last_samples[0] * filter_pos) >> 6;
        sample += (last_samples[1] * filter_neg) >> 6;
        last_samples[1] = last_samples[0];
        last_samples[0] = (s16)clamp16(sample);
        v->current_block_samples[NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + i] = last_samples[0];
    }

    v->adpcm_last_samples[0] = last_samples[0];
    v->adpcm_last_samples[1] = last_samples[1];
    v->current_block_flags.bits = block->flags;
}

static s32 voice_interpolate(const ShVoice *v)
{
    const u8 i = (v->counter.counter_bits >> 4) & 0xFF;
    const u32 s = NUM_SAMPLES_FROM_LAST_ADPCM_BLOCK + ((v->counter.counter_bits >> 12) & 0x1F);

    s32 out = (s32)sh_gauss[0x0FF - i] * (s32)v->current_block_samples[s - 3];
    out += (s32)sh_gauss[0x1FF - i] * (s32)v->current_block_samples[s - 2];
    out += (s32)sh_gauss[0x100 + i] * (s32)v->current_block_samples[s - 1];
    out += (s32)sh_gauss[0x000 + i] * (s32)v->current_block_samples[s - 0];
    return out >> 15;
}

static void read_adpcm_block(ShSpu *spu, u16 address, ShAdpcmBlock *block)
{
    u32 ram_address = ((u32)address * 8) & RAM_MASK;
    if (ram_address + sizeof(ShAdpcmBlock) <= SH_SPU_RAM_SIZE) {
        memcpy(block, &spu->ram[ram_address], sizeof(ShAdpcmBlock));
        return;
    }
    block->shift_filter = spu->ram[ram_address]; ram_address = (ram_address + 1) & RAM_MASK;
    block->flags = spu->ram[ram_address];         ram_address = (ram_address + 1) & RAM_MASK;
    for (u32 i = 0; i < 14; i++) {
        block->data[i] = spu->ram[ram_address];
        ram_address = (ram_address + 1) & RAM_MASK;
    }
}

/* Noise (VERBATIM from swanstation UpdateNoise) */
static const u8 noise_wave_add[64] = {
    1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0,
    0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1};
static const u8 noise_freq_add[5] = {0, 84, 140, 180, 210};

static void update_noise(ShSpu *spu)
{
    const u32 noise_clock = spu->cnt_noise_clock;
    const u32 level = (0x8000u >> (noise_clock >> 2)) << 16;
    spu->noise_count += 0x10000u + noise_freq_add[noise_clock & 3u];
    if ((spu->noise_count & 0xFFFFu) >= noise_freq_add[4]) {
        spu->noise_count += 0x10000;
        spu->noise_count -= noise_freq_add[noise_clock & 3u];
    }
    if (spu->noise_count < level)
        return;
    spu->noise_count %= level;
    spu->noise_level = (u16)((spu->noise_level << 1) | noise_wave_add[(spu->noise_level >> 10) & 63u]);
}

/* ---- Reverb (VERBATIM from swanstation, Mednafen-PSX algorithm) ---- */
static const s16 s_reverb_resample_coefficients[20] = {
    -1, 2, -10, 35, -103, 266, -616, 1332, -2960, 10246, 10246, -2960, 1332, -616, 266, -103, 35, -10, 2, -1,
};

static u32 reverb_memory_address(ShSpu *spu, u32 address)
{
    static const u32 MASK = (SH_SPU_RAM_SIZE - 1) / 2;
    u32 offset = spu->reverb_current_address + (address & MASK);
    offset += spu->reverb_base_address & ((s32)(offset << 13) >> 31);
    return (offset & MASK) * 2u;
}

static s16 reverb_read(ShSpu *spu, u32 address, s32 offset)
{
    const u32 real_address = reverb_memory_address(spu, (address << 2) + (u32)offset);
    s16 data;
    memcpy(&data, &spu->ram[real_address], sizeof(data));
    return data;
}

static void reverb_write(ShSpu *spu, u32 address, s16 data)
{
    const u32 real_address = reverb_memory_address(spu, address << 2);
    memcpy(&spu->ram[real_address], &data, sizeof(data));
}

static s16 reverb_sat(s32 val)
{
    return (s16)(val < -0x8000 ? -0x8000 : (val > 0x7FFF ? 0x7FFF : val));
}
static s16 reverb_neg(s16 samp)
{
    if (samp == -32768) return 0x7FFF;
    return (s16)-samp;
}
static s32 iiasm(s16 IIR_ALPHA, s16 insamp)
{
    if (IIR_ALPHA == -32768) {
        if (insamp == -32768) return 0;
        return insamp * -65536;
    }
    return insamp * (32768 - IIR_ALPHA);
}

#define RR(x) (spu->reverb_regs.rev[(x)])
enum {
    R_FB_SRC_A = 0, R_FB_SRC_B, R_IIR_ALPHA, R_ACC_COEF_A, R_ACC_COEF_B, R_ACC_COEF_C, R_ACC_COEF_D,
    R_IIR_COEF, R_FB_ALPHA, R_FB_X,
    R_IIR_DEST_A0, R_IIR_DEST_A1, R_ACC_SRC_A0, R_ACC_SRC_A1, R_ACC_SRC_B0, R_ACC_SRC_B1,
    R_IIR_SRC_A0, R_IIR_SRC_A1, R_IIR_DEST_B0, R_IIR_DEST_B1, R_ACC_SRC_C0, R_ACC_SRC_C1,
    R_ACC_SRC_D0, R_ACC_SRC_D1, R_IIR_SRC_B0, R_IIR_SRC_B1, R_MIX_DEST_A0, R_MIX_DEST_A1,
    R_MIX_DEST_B0, R_MIX_DEST_B1, R_IN_COEF_L, R_IN_COEF_R
};

static s32 reverb_4422(const s16 *src)
{
    s32 out = 0;
    for (u32 i = 0; i < 20; i++)
        out += s_reverb_resample_coefficients[i] * src[i * 2];
    out += 0x4000 * src[19];
    out >>= 15;
    return out < -32768 ? -32768 : (out > 32767 ? 32767 : out);
}

static s32 reverb_2244(const s16 *src, int phase)
{
    s32 out = 0;
    if (phase) return src[9];
    for (u32 i = 0; i < 20; i++)
        out += s_reverb_resample_coefficients[i] * src[i];
    out >>= 14;
    return out < -32768 ? -32768 : (out > 32767 ? 32767 : out);
}

static void process_reverb(ShSpu *spu, s16 left_in, s16 right_in, s32 *left_out, s32 *right_out)
{
    spu->reverb_downsample_buffer[0][spu->reverb_resample_buffer_position | 0x00] = left_in;
    spu->reverb_downsample_buffer[0][spu->reverb_resample_buffer_position | 0x40] = left_in;
    spu->reverb_downsample_buffer[1][spu->reverb_resample_buffer_position | 0x00] = right_in;
    spu->reverb_downsample_buffer[1][spu->reverb_resample_buffer_position | 0x40] = right_in;

    s32 out[2];
    if (spu->reverb_resample_buffer_position & 1u) {
        s32 downsampled[2];
        for (u32 lr = 0; lr < 2; lr++)
            downsampled[lr] = reverb_4422(&spu->reverb_downsample_buffer[lr][(spu->reverb_resample_buffer_position - 38) & 0x3F]);

        for (u32 lr = 0; lr < 2; lr++) {
            if (spu->cnt_reverb_master_enable) {
                /* VERBATIM swanstation ProcessReverb: the *register VALUES* are the
                 * reverb-RAM offsets (reverb_read does address<<2); the IIR input
                 * coefficient is IIR_COEF (not IIR_ALPHA); IIR_SRC_B is crossed. */
                const s16 IIR_INPUT_A = reverb_sat(
                    ((((s32)reverb_read(spu, RR(lr == 0 ? R_IIR_SRC_A0 : R_IIR_SRC_A1), 0) * (s16)RR(R_IIR_COEF)) >> 14) +
                     ((downsampled[lr] * (s16)RR(lr == 0 ? R_IN_COEF_L : R_IN_COEF_R)) >> 14)) >> 1);
                const s16 IIR_INPUT_B = reverb_sat(
                    ((((s32)reverb_read(spu, RR(lr == 0 ? R_IIR_SRC_B1 : R_IIR_SRC_B0), 0) * (s16)RR(R_IIR_COEF)) >> 14) +
                     ((downsampled[lr] * (s16)RR(lr == 0 ? R_IN_COEF_L : R_IN_COEF_R)) >> 14)) >> 1);
                const s16 IIR_A = reverb_sat(
                    ((((IIR_INPUT_A * (s16)RR(R_IIR_ALPHA)) >> 14) +
                      (iiasm((s16)RR(R_IIR_ALPHA), reverb_read(spu, RR(lr == 0 ? R_IIR_DEST_A0 : R_IIR_DEST_A1), -1)) >> 14)) >> 1));
                const s16 IIR_B = reverb_sat(
                    ((((IIR_INPUT_B * (s16)RR(R_IIR_ALPHA)) >> 14) +
                      (iiasm((s16)RR(R_IIR_ALPHA), reverb_read(spu, RR(lr == 0 ? R_IIR_DEST_B0 : R_IIR_DEST_B1), -1)) >> 14)) >> 1));

                reverb_write(spu, RR(lr == 0 ? R_IIR_DEST_A0 : R_IIR_DEST_A1), IIR_A);
                reverb_write(spu, RR(lr == 0 ? R_IIR_DEST_B0 : R_IIR_DEST_B1), IIR_B);
            }

            const s32 ACC =
                (((s32)reverb_read(spu, RR(lr == 0 ? R_ACC_SRC_A0 : R_ACC_SRC_A1), 0) * (s16)RR(R_ACC_COEF_A)) >> 14) +
                (((s32)reverb_read(spu, RR(lr == 0 ? R_ACC_SRC_B0 : R_ACC_SRC_B1), 0) * (s16)RR(R_ACC_COEF_B)) >> 14) +
                (((s32)reverb_read(spu, RR(lr == 0 ? R_ACC_SRC_C0 : R_ACC_SRC_C1), 0) * (s16)RR(R_ACC_COEF_C)) >> 14) +
                (((s32)reverb_read(spu, RR(lr == 0 ? R_ACC_SRC_D0 : R_ACC_SRC_D1), 0) * (s16)RR(R_ACC_COEF_D)) >> 14);

            const s16 FB_A = reverb_read(spu, (RR(lr == 0 ? R_MIX_DEST_A0 : R_MIX_DEST_A1) - RR(R_FB_SRC_A)) & 0xFFFF, 0);
            const s16 FB_B = reverb_read(spu, (RR(lr == 0 ? R_MIX_DEST_B0 : R_MIX_DEST_B1) - RR(R_FB_SRC_B)) & 0xFFFF, 0);
            const s16 MDA = reverb_sat((ACC + ((FB_A * reverb_neg((s16)RR(R_FB_ALPHA))) >> 14)) >> 1);
            const s16 MDB = reverb_sat(
                FB_A + ((((MDA * (s16)RR(R_FB_ALPHA)) >> 14) + ((FB_B * reverb_neg((s16)RR(R_FB_X))) >> 14)) >> 1));
            const s16 IVB = reverb_sat(FB_B + ((MDB * (s16)RR(R_FB_X)) >> 15));

            if (spu->cnt_reverb_master_enable) {
                reverb_write(spu, RR(lr == 0 ? R_MIX_DEST_A0 : R_MIX_DEST_A1), MDA);
                reverb_write(spu, RR(lr == 0 ? R_MIX_DEST_B0 : R_MIX_DEST_B1), MDB);
            }

            spu->reverb_upsample_buffer[lr][(spu->reverb_resample_buffer_position >> 1) | 0x20] =
                spu->reverb_upsample_buffer[lr][spu->reverb_resample_buffer_position >> 1] = IVB;
        }

        spu->reverb_current_address = (spu->reverb_current_address + 1) & 0x3FFFFu;
        if (spu->reverb_current_address == 0)
            spu->reverb_current_address = spu->reverb_base_address;

        for (u32 lr = 0; lr < 2; lr++)
            out[lr] = reverb_2244(&spu->reverb_upsample_buffer[lr][((spu->reverb_resample_buffer_position >> 1) - 19) & 0x1F], 0);
    } else {
        for (u32 lr = 0; lr < 2; lr++)
            out[lr] = reverb_2244(&spu->reverb_upsample_buffer[lr][((spu->reverb_resample_buffer_position >> 1) - 19) & 0x1F], 1);
    }

    spu->reverb_resample_buffer_position = (spu->reverb_resample_buffer_position + 1) & 0x3F;

    *left_out = apply_volume(out[0], (s16)spu->reverb_regs.vLOUT);
    *right_out = apply_volume(out[1], (s16)spu->reverb_regs.vROUT);
}

/* ---- SampleVoice (VERBATIM) ---- */
static void sample_voice(ShSpu *spu, u32 voice_index, s32 *out_left, s32 *out_right)
{
    ShVoice *voice = &spu->voices[voice_index];
    if (voice->adsr_phase == SH_ADSR_OFF && !spu->cnt_irq9_enable) {
        voice->last_volume = 0;
        *out_left = *out_right = 0;
        return;
    }

    if (!voice->has_samples) {
        ShAdpcmBlock block;
        read_adpcm_block(spu, voice->current_address, &block);
        voice_decode_block(voice, &block);
        voice->has_samples = 1;

        if ((voice->current_block_flags.bits & SH_FLAG_LOOP_START) && !voice->ignore_loop_address)
            voice->reg_repeat_address = voice->current_address;
    }

    s32 volume;
    if (voice->reg_adsr_volume != 0) {
        s32 sample;
        if ((spu->noise_mode_register >> voice_index) & 1)
            sample = (s16)spu->noise_level;
        else
            sample = voice_interpolate(voice);
        volume = apply_volume(sample, (s16)voice->reg_adsr_volume);
    } else {
        volume = 0;
    }

    voice->last_volume = volume;

    if (voice->adsr_phase != SH_ADSR_OFF)
        voice_tick_adsr(voice);

    u32 step = voice->reg_sample_rate;
    if (voice_index > 0 && ((spu->pitch_modulation_enable_register >> voice_index) & 1)) {
        s32 factor = spu->voices[voice_index - 1].last_volume;
        if (factor < -0x8000) factor = -0x8000;
        if (factor > 0x7FFF) factor = 0x7FFF;
        factor += 0x8000;
        step = (u16)(((u32)((s16)step) * (u32)factor) >> 15);
    }
    if (step > 0x3FFF) step = 0x3FFF;

    voice->counter.counter_bits += step;

    if (((voice->counter.counter_bits >> 12) & 0x1F) >= NUM_SAMPLES_PER_ADPCM_BLOCK) {
        /* next block: subtract 28 from the 5-bit sample index (mirrors BitField wrap).
         * sample_index is BitField<u32, u8, 12, 5>: the store mask is
         * ~(0x1F << 12) = 0xFFFE0FFF (VERBATIM swanstation bitfield semantics). */
        u32 si = (voice->counter.counter_bits >> 12) & 0x1F;
        si = (si - NUM_SAMPLES_PER_ADPCM_BLOCK) & 0x1F;
        voice->counter.counter_bits = (voice->counter.counter_bits & 0xFFFE0FFFu) | (si << 12);
        voice->has_samples = 0;
        voice->is_first_block = 0;
        voice->current_address += 2;

        if (voice->current_block_flags.bits & SH_FLAG_LOOP_END) {
            spu->endx_register |= (1u << voice_index);
            voice->current_address = voice->reg_repeat_address & (u16)~1;
            if (!(voice->current_block_flags.bits & SH_FLAG_LOOP_REPEAT))
                voice_force_off(voice);
        }
    }

#ifdef VOLTRACE
    if (spu->samples_emitted == TRACE_AT && (voice->adsr_phase != 0 || volume)) {
        printf("VT v%d adsr=%u levL=%d levR=%d vol=%d L=%d R=%d ctr=%08x addr=%04x\n",
            voice_index, voice->reg_adsr_volume, voice->left_volume.current_level,
            voice->right_volume.current_level, volume,
            (int)apply_volume(volume, voice->left_volume.current_level),
            (int)apply_volume(volume, voice->right_volume.current_level),
            voice->counter.counter_bits, voice->current_address);
    }
#endif
    s32 left = apply_volume(volume, voice->left_volume.current_level);
    s32 right = apply_volume(volume, voice->right_volume.current_level);
    sweep_tick(&voice->left_volume);
    sweep_tick(&voice->right_volume);
    *out_left = left;
    *out_right = right;
}

/* ---- Execute: generate samples up to `time` (sysclk), DuckStation batching ---- */
static void spu_execute(ShSpu *spu, s64 target_time);
static void spu_execute_frame(ShSpu *spu, s32 *left_out, s32 *right_out)
{
    s32 left_sum = 0, right_sum = 0;
    s32 reverb_in_left = 0, reverb_in_right = 0;
    u32 reverb_on_register = spu->reverb_on_register;

    for (u32 voice = 0; voice < SH_SPU_NUM_VOICES; voice++) {
        s32 l, r;
        sample_voice(spu, voice, &l, &r);
        left_sum += l;
        right_sum += r;
        if (reverb_on_register & 1u) {
            reverb_in_left += l;
            reverb_in_right += r;
        }
        reverb_on_register >>= 1;
    }

    if (!spu->cnt_mute_n) {
        left_sum = 0;
        right_sum = 0;
    }

    update_noise(spu);

    /* no CD audio in this harness */

    s32 reverb_out_left, reverb_out_right;
    process_reverb(spu, (s16)clamp16(reverb_in_left), (s16)clamp16(reverb_in_right),
                   &reverb_out_left, &reverb_out_right);
    left_sum += reverb_out_left;
    right_sum += reverb_out_right;

    s16 l16 = (s16)apply_volume(clamp16(left_sum), spu->main_volume_left.current_level);
    s16 r16 = (s16)apply_volume(clamp16(right_sum), spu->main_volume_right.current_level);
#ifdef FRAME_TRACE
    if (spu->samples_emitted >= TRACE_FROM && spu->samples_emitted < TRACE_TO) {
        printf("TR %lld sum=[%d,%d] rvin=[%d,%d] rvout=[%d,%d] out=[%d,%d] mvl=%d\n",
            (long long)spu->samples_emitted, left_sum, right_sum,
            (int)clamp16(reverb_in_left), (int)clamp16(reverb_in_right),
            reverb_out_left, reverb_out_right, l16, r16,
            spu->main_volume_left.current_level);
    }
#endif
    sweep_tick(&spu->main_volume_left);
    sweep_tick(&spu->main_volume_right);

    if (left_out) *left_out = l16;
    if (right_out) *right_out = r16;
}

static void spu_execute(ShSpu *spu, s64 target_time)
{
    /* number of samples to generate: samples fully elapsed by target_time */
    s64 want = target_time / SH_SPU_SYSCLK_PER_SAMPLE; /* samples with (s+1)*768 <= t */
    u32 n = (u32)(want - spu->samples_emitted);
    u32 i = 0;
    while (i < n) {
        s32 l, r;
        spu_execute_frame(spu, &l, &r);
        i++;

        /* KON/KOFF after the first frame of the batch */
        if (i == 1 && (spu->key_off_register != 0 || spu->key_on_register != 0)) {
            u32 key_off_register = spu->key_off_register;
            spu->key_off_register = 0;
            u32 key_on_register = spu->key_on_register;
            spu->key_on_register = 0;
            for (u32 voice = 0; voice < SH_SPU_NUM_VOICES; voice++) {
                if (key_off_register & 1u)
                    voice_key_off(&spu->voices[voice]);
                key_off_register >>= 1;
                if (key_on_register & 1u) {
                    spu->endx_register &= ~(1u << voice);
                    voice_key_on(&spu->voices[voice]);
                }
                key_on_register >>= 1;
            }
        }

        if (spu->out_len + 2 > spu->out_cap) {
            spu->out_cap = spu->out_cap ? spu->out_cap * 2 : 65536;
            spu->out = (s16 *)realloc(spu->out, spu->out_cap * sizeof(s16));
        }
        spu->out[spu->out_len++] = (s16)l;
        spu->out[spu->out_len++] = (s16)r;
        spu->samples_emitted++;
    }
}

void sh_spu_advance_to(ShSpu *spu, s64 time)
{
    if (time > spu->sim_time) spu->sim_time = time;
    spu_execute(spu, spu->sim_time);
}

void sh_spu_init(ShSpu *spu)
{
    compute_adsr_table();
    memset(spu, 0, sizeof(*spu));
    /* SPUCNT defaults: enabled, unmuted (game state after init) */
    spu->cnt_enable = 1;
    spu->cnt_mute_n = 1;
    spu->noise_level = 1;
    spu->main_volume_left_reg = 0;
    spu->main_volume_right_reg = 0;
    sweep_reset(&spu->main_volume_left, 0);
    sweep_reset(&spu->main_volume_right, 0);
}

s16 *sh_spu_release_output(ShSpu *spu, size_t *len)
{
    s16 *p = spu->out;
    *len = spu->out_len;
    spu->out = NULL;
    spu->out_len = spu->out_cap = 0;
    return p;
}

/* ---- register API ---- */
void sh_spu_write_voice_reg(ShSpu *spu, u32 voice, u32 reg_ofs, u16 value)
{
    ShVoice *v = &spu->voices[voice];
    spu_execute(spu, spu->sim_time);
    switch (reg_ofs) {
    case 0x00: v->reg_volume_left = value; sweep_reset(&v->left_volume, value); break;
    case 0x02: v->reg_volume_right = value; sweep_reset(&v->right_volume, value); break;
    case 0x04: v->reg_sample_rate = value; break;
    case 0x06: v->reg_start_address = value; break;
    case 0x08: v->reg_adsr_lo = value;
        if (v->adsr_phase != SH_ADSR_OFF) voice_update_adsr_envelope(v);
        break;
    case 0x0A: v->reg_adsr_hi = value;
        if (v->adsr_phase != SH_ADSR_OFF) voice_update_adsr_envelope(v);
        break;
    case 0x0C: v->reg_adsr_volume = value; break;
    case 0x0E: {
        int ignore = v->adsr_phase != SH_ADSR_OFF && !v->is_first_block;
        v->reg_repeat_address = value;
        v->ignore_loop_address |= (u8)ignore;
        break;
    }
    }
}

u16 sh_spu_read_voice_reg(ShSpu *spu, u32 voice, u32 reg_ofs)
{
    ShVoice *v = &spu->voices[voice];
    if (reg_ofs >= 0x0C && (v->adsr_phase != SH_ADSR_OFF || ((spu->key_on_register >> voice) & 1)))
        spu_execute(spu, spu->sim_time);
    switch (reg_ofs) {
    case 0x00: return v->reg_volume_left;
    case 0x02: return v->reg_volume_right;
    case 0x04: return v->reg_sample_rate;
    case 0x06: return v->reg_start_address;
    case 0x08: return v->reg_adsr_lo;
    case 0x0A: return v->reg_adsr_hi;
    case 0x0C: return v->reg_adsr_volume;
    case 0x0E: return v->reg_repeat_address;
    }
    return 0xFFFF;
}

void sh_spu_set_key_on(ShSpu *spu, u32 voice_bits)
{
    spu_execute(spu, spu->sim_time);
    spu->key_on_register |= voice_bits & 0xFFFFFF;
    spu->keystat |= voice_bits & 0xFFFFFF;
}

void sh_spu_set_key_off(ShSpu *spu, u32 voice_bits)
{
    spu_execute(spu, spu->sim_time);
    spu->key_off_register |= voice_bits & 0xFFFFFF;
    spu->keystat &= ~(voice_bits & 0xFFFFFF);
}

void sh_spu_write_main_volume(ShSpu *spu, int ch, u16 value)
{
    spu_execute(spu, spu->sim_time);
    if (ch == 0) { spu->main_volume_left_reg = value; sweep_reset(&spu->main_volume_left, value); }
    else         { spu->main_volume_right_reg = value; sweep_reset(&spu->main_volume_right, value); }
}

void sh_spu_write_reverb_reg(ShSpu *spu, u32 reg, u16 value)
{
    spu_execute(spu, spu->sim_time);
    spu->reverb_regs.rev[reg] = value;
}

void sh_spu_set_reverb_work_area_base(ShSpu *spu, u16 mbase)
{
    spu_execute(spu, spu->sim_time);
    spu->reverb_regs.mBASE = mbase;
    spu->reverb_base_address = ((u32)mbase << 2) & 0x3FFFFu;
    spu->reverb_current_address = spu->reverb_base_address;
}

void sh_spu_write_spucnt(ShSpu *spu, u16 value)
{
    spu_execute(spu, spu->sim_time);
    spu->cnt_enable = (value >> 15) & 1;
    spu->cnt_mute_n = (value >> 14) & 1;
    spu->cnt_noise_clock = (value >> 8) & 0x3F;
    spu->cnt_reverb_master_enable = (value >> 7) & 1;
    spu->cnt_irq9_enable = (value >> 6) & 1;
}

void sh_spu_write_ram(ShSpu *spu, u32 addr, const u8 *data, u32 size)
{
    for (u32 i = 0; i < size; i++)
        spu->ram[(addr + i) & RAM_MASK] = data[i];
}

s32 sh_spu_get_key_status(ShSpu *spu, u32 voice_bit)
{
    /* PsyQ SpuGetKeyStatus semantics (verified vs FFT/lain decomp):
     * keyed ? (adsrVol > 0 ? SPU_ON : SPU_ON_ENV_OFF) : (adsrVol > 0 ? SPU_OFF_ENV_ON : SPU_OFF) */
    for (u32 voice = 0; voice < SH_SPU_NUM_VOICES; voice++) {
        if (voice_bit & (1u << voice)) {
            u16 volumex = (u16)sh_spu_read_voice_reg(spu, voice, 0x0C);
            if ((spu->keystat >> voice) & 1)
                return volumex > 0 ? SPU_ON : SPU_ON_ENV_OFF;
            return volumex > 0 ? SPU_OFF_ENV_ON : SPU_OFF;
        }
    }
    return -1;
}
