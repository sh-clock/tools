/* libspu_shim.c — PsyQ libspu API over sh_spu, VERBATIM semantics.
 * - SpuSetVoiceAttr: follows SOTN decomp _SpuSetVoiceAttr order (SpuSetVoiceAttr.c):
 *   pitch → raw; WDSA/LSAX → byte>>3; ADSR AR/DR/SL/SR/RR decompose into regs FIRST,
 *   then raw ADSR1/ADSR2 writes OVERWRITE them; volume reg = value & 0x7FFF | volmode.
 * - SpuSetKey/SpuGetKeyStatus: verified vs FFT + lain + rage-racer decomps.
 * - SpuSetReverbModeParam: mode preset = the canonical PsyQ Room values (the
 *   game's live _spu_rev_param mode-1 entry, nocash psx-spx, ipatix — see the
 *   sh_rev_mode1 comment below); base from old libspu _spu_rev_startaddr
 *   (lain decomp); depth → vLOUT/vROUT.
 * - SpuClearReverbWorkArea: from ps2sdk s_crwa.c semantics (clear 8*workareasize bytes
 *   ending at SpuGetReverbEndAddr()=0x7FFFF, halfword start = (EndAddr - m) >> 1). */
#include "psyq/libspu.h"
#include "sh_spu.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

extern ShSpu g_spu;

/* ---- reverb preset: PsyQ libspu mode 1 (ROOM) — the values the retail game
 * actually receives. The game's smf_tables.h _spu_rev_param IS this table:
 * the linked-in PsyQ libspu object s_srmp.o (SpuSetReverbModeParam) has
 * relocations against it and no lib/ object defines it, so the linker binds
 * the driver's reads to this very table. Its mode-1 entry is a 17-word
 * [u32 mask][32 u16 registers] record whose 32 register values are EXACTLY
 * the canonical PsyQ Room preset below (verified against the disassembly and
 * against nocash psx-spx "Room (size=26C0h bytes)" and ipatix lv2-psx-reverb
 * "Room", SPU mem 0x26C0 = sd_reverb_area_size[1]; register order =
 * 1F801DC0h..1F801DFEh, dAPF1..vRIN). Indices 24-31: dLDIFF=0, dRDIFF=0,
 * mLAPF1=0x01B4, mRAPF1=0x0136, mLAPF2=0x00B8, mRAPF2=0x005C, vLIN=0x8000,
 * vRIN=0x8000. The previous values in THIS FILE were a local transcription
 * slip (one 0x00000000 word dropped from the five-word zero run while
 * hand-copying the table, shifting indices 24-29 two places left):
 * MIX_DEST_B (mLAPF2) was 0, so the APF2 feedback read (mLAPF2-dAPF2 =
 * 0-0x5B) folded negative and landed BELOW the reverb base in VAB sample
 * data — a periodic hiss (~225 ms, the work-area sweep period) whenever the
 * loaded VAB's tail (or residual bytes from a previously loaded bank)
 * reached the read window. */
static const u16 sh_rev_mode1[32] = {
    0x007D, 0x005B, 0x6D80, 0x54B8, 0xBED0, 0x0000, 0x0000, 0xBA80,
    0x5800, 0x5300, 0x04D6, 0x0333, 0x03F0, 0x0227, 0x0374, 0x01EF,
    0x0334, 0x01B5, 0x0000, 0x0000, 0x0000, 0x0000, 0x0000, 0x0000,
    0x0000, 0x0000, 0x01B4, 0x0136, 0x00B8, 0x005C, 0x8000, 0x8000
};
static const long sh_rev_startaddr[10] = {
    0xfffe, 0xfb28, 0xfc18, 0xf6f8, 0xf204, 0xea44, 0xe128, 0xcff8, 0xcff8, 0xf880
};
static const long sh_rev_workareasize[10] = {
    0x2, 0x4d8, 0x3e8, 0x908, 0xdfc, 0x15bc, 0x1ed8, 0x3008, 0x3008, 0x780
};

static int g_reverb_enabled = 0;      /* SPUCNT bit7 mirror */
static int g_reverb_mode = 0;

long SpuInit(void) { return 0; }
void SpuQuit(void) {}

static u8 g_malloc_rec[136];
static u32 g_malloc_addrs[16];
static u32 g_malloc_sizes[16];
void SpuInitMalloc(s32 num, void *rec)
{
    (void)num; (void)rec;
    memset(g_malloc_addrs, 0, sizeof(g_malloc_addrs));
    memset(g_malloc_sizes, 0, sizeof(g_malloc_sizes));
}

static u32 g_transfer_addr = 0;
void SpuSetTransferStartAddr(u32 addr) { g_transfer_addr = addr; }
void SpuSetTransferMode(s32 mode) { (void)mode; }

u32 SpuWrite(u8 *addr, u32 size)
{
    sh_spu_write_ram(&g_spu, g_transfer_addr, addr, size);
    return size;
}

s32 SpuIsTransferCompleted(s32 mode) { (void)mode; return 1; }

void SpuSetKey(s32 on_off, u32 voice_bit)
{
#ifdef HARNESS_DEBUG
    printf("[DBG] KEY %s %06X @%lld\n", on_off ? "ON " : "OFF", voice_bit & 0xFFFFFF, (long long)g_spu.samples_emitted);
#endif
    voice_bit &= 0xFFFFFF;
    if (on_off == SPU_ON)
        sh_spu_set_key_on(&g_spu, voice_bit);
    else
        sh_spu_set_key_off(&g_spu, voice_bit);
}

s32 SpuGetKeyStatus(u32 voice_bit)
{
    return sh_spu_get_key_status(&g_spu, voice_bit);
}

#ifdef HARNESS_DEBUG
#include <stdio.h>
static void dbg_attr(const char *tag, SpuVoiceAttr *attr)
{
    u32 mask = attr->mask;
    printf("[DBG] %s mask=%08X voices=%08X", tag, mask, attr->voice);
    if (mask & SPU_VOICE_VOLL) printf(" volL=%d", attr->volume.left);
    if (mask & SPU_VOICE_VOLR) printf(" volR=%d", attr->volume.right);
    if (mask & SPU_VOICE_PITCH) printf(" pitch=%04X", attr->pitch);
    if (mask & SPU_VOICE_WDSA) printf(" addr=%08X", attr->addr);
    if (mask & SPU_VOICE_ADSR_ADSR1) printf(" adsr1=%04X", attr->adsr1 & 0xFFFF);
    if (mask & SPU_VOICE_ADSR_ADSR2) printf(" adsr2=%04X", attr->adsr2 & 0xFFFF);
    printf("\n");
}
#else
#define dbg_attr(a, b) ((void)0)
#endif

static void sh_set_voice_attr(SpuVoiceAttr *attr)
{
    u32 mask = attr->mask;
    int all = (mask == 0);
    for (u32 voice = 0; voice < SH_SPU_NUM_VOICES; voice++) {
        if (!((1u << voice) & attr->voice))
            continue;
        u32 pos = voice * 8; /* reg index base (16-bit units) */

        if (all || (mask & SPU_VOICE_PITCH)) {
            sh_spu_write_voice_reg(&g_spu, voice, 0x04, (u16)attr->pitch);
        }
        if (all || (mask & SPU_VOICE_SAMPLE_NOTE)) {
            /* center note tracking — no SPU register; libsd doesn't use NOTE path */
        }
        if (all || (mask & SPU_VOICE_NOTE)) {
            /* not used by libsd */
        }
        if (all || (mask & SPU_VOICE_WDSA)) {
            sh_spu_write_voice_reg(&g_spu, voice, 0x06, (u16)((u32)attr->addr >> 3));
        }
        /* ADSR decomposition (AR/AMODE, DR, SL, SR/SMODE, RR/RMODE) — happens BEFORE the
         * raw ADSR1/ADSR2 writes and is overwritten when ADSR1/ADSR2 are in the mask,
         * exactly like _SpuSetVoiceAttr. */
        if (all || (mask & SPU_VOICE_ADSR_AR)) {
            s32 var_a1_2 = 0;
            if (all || (mask & SPU_VOICE_ADSR_AMODE)) {
                switch (attr->a_mode) {
                case 1: var_a1_2 = 0; break;
                case 5: var_a1_2 = 0x80; break;
                default: var_a1_2 = 0; break;
                }
            }
            u16 adsr = sh_spu_read_voice_reg(&g_spu, voice, 0x08);
            adsr &= 0x00FF;
            sh_spu_write_voice_reg(&g_spu, voice, 0x08,
                (u16)(adsr | (((attr->ar > 0x7F ? 0x7F : attr->ar) | var_a1_2) << 8)));
        }
        if (all || (mask & SPU_VOICE_ADSR_DR)) {
            u16 adsr = sh_spu_read_voice_reg(&g_spu, voice, 0x08);
            adsr &= 0xFF0F;
            sh_spu_write_voice_reg(&g_spu, voice, 0x08,
                (u16)(adsr | ((attr->dr > 0xF ? 0xF : attr->dr) << 4)));
        }
        if (all || (mask & SPU_VOICE_ADSR_SL)) {
            u16 adsr = sh_spu_read_voice_reg(&g_spu, voice, 0x08);
            sh_spu_write_voice_reg(&g_spu, voice, 0x08,
                (u16)((adsr & 0xFFF0) | (attr->sl > 0xF ? 0xF : attr->sl)));
        }
        if (all || (mask & SPU_VOICE_ADSR_SR)) {
            s32 var_a1_3 = 0;
            if (all || (mask & SPU_VOICE_ADSR_SMODE)) {
                switch (attr->s_mode) {
                case 1: var_a1_3 = 0; break;
                case 3: var_a1_3 = 0x100; break;
                case 5: var_a1_3 = 0x200; break;
                case 7: var_a1_3 = 0x300; break;
                default: var_a1_3 = 0x100; break;
                }
            }
            u16 adsr = sh_spu_read_voice_reg(&g_spu, voice, 0x0A);
            adsr &= 0x003F;
            sh_spu_write_voice_reg(&g_spu, voice, 0x0A,
                (u16)(adsr | (((attr->sr > 0x7F ? 0x7F : attr->sr) | var_a1_3) << 6)));
        }
        if (all || (mask & SPU_VOICE_ADSR_RR)) {
            s32 var_a1_4 = 0;
            if (all || (mask & SPU_VOICE_ADSR_RMODE)) {
                switch (attr->r_mode) {
                case 3: var_a1_4 = 0; break;
                case 7: var_a1_4 = 0x20; break;
                default: var_a1_4 = 0; break;
                }
            }
            u16 adsr = sh_spu_read_voice_reg(&g_spu, voice, 0x0A);
            adsr &= 0xFFC0;
            sh_spu_write_voice_reg(&g_spu, voice, 0x0A,
                (u16)(adsr | ((attr->rr > 0x1F ? 0x1F : attr->rr) | var_a1_4)));
        }
        if (all || (mask & SPU_VOICE_ADSR_ADSR1)) {
            sh_spu_write_voice_reg(&g_spu, voice, 0x08, (u16)attr->adsr1);
        }
        if (all || (mask & SPU_VOICE_ADSR_ADSR2)) {
            sh_spu_write_voice_reg(&g_spu, voice, 0x0A, (u16)attr->adsr2);
        }
        if (all || (mask & SPU_VOICE_LSAX)) {
            sh_spu_write_voice_reg(&g_spu, voice, 0x0E, (u16)((u32)attr->loop_addr >> 3));
        }
        if (all || (mask & SPU_VOICE_VOLL)) {
            u16 vol_left = (u16)attr->volume.left;
            u16 volmode_left = 0;
            if (all || (mask & SPU_VOICE_VOLMODEL)) {
                switch ((s16)attr->volmode.left) {
                case 1: volmode_left = 0x8000; break;
                case 2: volmode_left = 0x9000; break;
                case 3: volmode_left = 0xA000; break;
                case 4: volmode_left = 0xB000; break;
                case 5: volmode_left = 0xC000; break;
                case 6: volmode_left = 0xD000; break;
                case 7: volmode_left = 0xE000; break;
                case 0: vol_left = (u16)attr->volume.left; volmode_left = 0; break;
                default: vol_left = (u16)attr->volume.left; volmode_left = 0; break;
                }
            } else {
                vol_left = (u16)attr->volume.left;
                volmode_left = 0;
            }
            if (volmode_left != 0) {
                if ((s16)attr->volume.left >= 0x80) vol_left = 0x7F;
                else if ((s16)attr->volume.left < 0) vol_left = 0;
                else vol_left = (u16)attr->volume.left;
            }
            sh_spu_write_voice_reg(&g_spu, voice, 0x00, (u16)((vol_left & 0x7FFF) | volmode_left));
        }
        if (all || (mask & SPU_VOICE_VOLR)) {
            u16 vol_right = (u16)attr->volume.right;
            u16 volmode_right = 0;
            if (all || (mask & SPU_VOICE_VOLMODER)) {
                switch ((s16)attr->volmode.right) {
                case 1: volmode_right = 0x8000; break;
                case 2: volmode_right = 0x9000; break;
                case 3: volmode_right = 0xA000; break;
                case 4: volmode_right = 0xB000; break;
                case 5: volmode_right = 0xC000; break;
                case 6: volmode_right = 0xD000; break;
                case 7: volmode_right = 0xE000; break;
                case 0: vol_right = (u16)attr->volume.right; volmode_right = 0; break;
                default: vol_right = (u16)attr->volume.right; volmode_right = 0; break;
                }
            } else {
                vol_right = (u16)attr->volume.right;
                volmode_right = 0;
            }
            if (volmode_right != 0) {
                if ((s16)attr->volume.right > 0x7F) vol_right = 0x7F;
                else if ((s16)attr->volume.right < 0) vol_right = 0;
                else vol_right = (u16)attr->volume.right;
            }
            sh_spu_write_voice_reg(&g_spu, voice, 0x02, (u16)((vol_right & 0x7FFF) | volmode_right));
        }
        (void)pos;
    }
}

void SpuSetVoiceAttr(SpuVoiceAttr *attr)
{
    dbg_attr("SVA", attr);
    sh_set_voice_attr(attr);
}

void SpuSetKeyOnWithAttr(SpuVoiceAttr *attr)
{
    dbg_attr("KON", attr);
    sh_set_voice_attr(attr);
    SpuSetKey(SPU_ON, attr->voice);
}

void SpuGetVoiceAttr(SpuVoiceAttr *attr)
{
    for (u32 voice = 0; voice < SH_SPU_NUM_VOICES; voice++) {
        if (!((1u << voice) & attr->voice)) continue;
        attr->volume.left = sh_spu_read_voice_reg(&g_spu, voice, 0x00);
        attr->volume.right = sh_spu_read_voice_reg(&g_spu, voice, 0x02);
        attr->pitch = sh_spu_read_voice_reg(&g_spu, voice, 0x04);
        attr->adsr1 = (s16)sh_spu_read_voice_reg(&g_spu, voice, 0x08);
        attr->adsr2 = (s16)sh_spu_read_voice_reg(&g_spu, voice, 0x0A);
        attr->adsr_level = sh_spu_read_voice_reg(&g_spu, voice, 0x0C);
    }
}

u32 SpuSetReverbVoice(s32 on_off, u32 voice_bit)
{
    voice_bit &= 0xFFFFFF;
    if (on_off)
        g_spu.reverb_on_register |= voice_bit;
    else
        g_spu.reverb_on_register &= ~voice_bit;
    return g_spu.reverb_on_register;
}

u32 SpuGetReverbVoice(void)
{
    return g_spu.reverb_on_register;
}

s32 SpuSetReverbModeParam(SpuReverbAttr *attr)
{
    u32 mask = attr->mask;
    int all = (mask == 0);
    int mode_changed = 0;

    if (all || (mask & SPU_REV_MODE)) {
        u32 mode = (u32)attr->mode;
        if (mode >= SPU_REV_MODE_MAX)
            return -1;
        mode_changed = 1;
        g_reverb_mode = (int)mode;
        if (mode != 0) {
            for (u32 i = 0; i < 32; i++)
                sh_spu_write_reverb_reg(&g_spu, i, sh_rev_mode1[i]);
        } else {
            for (u32 i = 0; i < 32; i++)
                sh_spu_write_reverb_reg(&g_spu, i, 0);
        }
    }
    /* NOTE: depth handling per fft-decomp SpuSetReverbModeParam: when mode changed,
     * depths are zeroed; otherwise the masked depths are written.
     * vLOUT/vROUT are the reverb output volume registers (0x1F801D84/D86). */
    if (mode_changed) {
        g_spu.reverb_regs.vLOUT = 0;
        g_spu.reverb_regs.vROUT = 0;
        sh_spu_set_reverb_work_area_base(&g_spu, (u16)sh_rev_startaddr[g_reverb_mode]);
    } else {
        if (all || (mask & SPU_REV_DEPTHL))
            g_spu.reverb_regs.vLOUT = (u16)attr->depth.left;
        if (all || (mask & SPU_REV_DEPTHR))
            g_spu.reverb_regs.vROUT = (u16)attr->depth.right;
    }
    return 0;
}

void SpuSetReverb(s32 on_off)
{
    g_reverb_enabled = on_off ? 1 : 0;
    g_spu.cnt_reverb_master_enable = (u8)g_reverb_enabled;
}

void SpuSetCommonAttr(SpuCommonAttr *attr)
{
    /* VERBATIM semantics from SOTN decomp SpuSetCommonAttr (s_sca.c):
     * reg = (mvol & 0x7FFF) | mvolmode, mvolmode from the mode switch (0 for libsd). */
    if (attr->mask & (SPU_COMMON_MVOLL | SPU_COMMON_MVOLMODEL)) {
        u16 mvol_mode_left = 0;
        u16 vol_total_left = (u16)attr->mvol.left;
        if (attr->mask & SPU_COMMON_MVOLMODEL) {
            switch ((s16)attr->mvolmode.left) {
            case 1: mvol_mode_left = 0x8000; break;
            case 2: mvol_mode_left = 0x9000; break;
            case 3: mvol_mode_left = 0xA000; break;
            case 4: mvol_mode_left = 0xB000; break;
            case 5: mvol_mode_left = 0xC000; break;
            case 6: mvol_mode_left = 0xD000; break;
            case 7: mvol_mode_left = 0xE000; break;
            case 0: vol_total_left = (u16)attr->mvol.left; mvol_mode_left = 0; break;
            default: vol_total_left = (u16)attr->mvol.left; mvol_mode_left = 0; break;
            }
        } else {
            vol_total_left = (u16)attr->mvol.left;
            mvol_mode_left = 0;
        }
        if (mvol_mode_left != 0) {
            if ((s16)attr->mvol.left >= 0x80) vol_total_left = 0x7F;
            else if ((s16)attr->mvol.left < 0) vol_total_left = 0;
            else vol_total_left = (u16)attr->mvol.left;
        }
        vol_total_left &= 0x7FFF;
        sh_spu_write_main_volume(&g_spu, 0, (u16)(vol_total_left | mvol_mode_left));
    }
    if (attr->mask & (SPU_COMMON_MVOLR | SPU_COMMON_MVOLMODER)) {
        u16 mvol_mode_right = 0;
        u16 vol_total_right = (u16)attr->mvol.right;
        if (attr->mask & SPU_COMMON_MVOLMODER) {
            switch ((s16)attr->mvolmode.right) {
            case 1: mvol_mode_right = 0x8000; break;
            case 2: mvol_mode_right = 0x9000; break;
            case 3: mvol_mode_right = 0xA000; break;
            case 4: mvol_mode_right = 0xB000; break;
            case 5: mvol_mode_right = 0xC000; break;
            case 6: mvol_mode_right = 0xD000; break;
            case 7: mvol_mode_right = 0xE000; break;
            case 0: vol_total_right = (u16)attr->mvol.right; mvol_mode_right = 0; break;
            default: vol_total_right = (u16)attr->mvol.right; mvol_mode_right = 0; break;
            }
        } else {
            vol_total_right = (u16)attr->mvol.right;
            mvol_mode_right = 0;
        }
        if (mvol_mode_right != 0) {
            if ((s16)attr->mvol.right > 0x7F) vol_total_right = 0x7F;
            else if ((s16)attr->mvol.right < 0) vol_total_right = 0;
            else vol_total_right = (u16)attr->mvol.right;
        }
        vol_total_right &= 0x7FFF;
        sh_spu_write_main_volume(&g_spu, 1, (u16)(vol_total_right | mvol_mode_right));
    }
}

s32 SpuReserveReverbWorkArea(s32 on_off) { (void)on_off; return 0; }

void SpuClearReverbWorkArea(s32 mode)
{
    if ((u32)mode >= SPU_REV_MODE_MAX)
        return;
    u32 m, n;
    if (mode) {
        m = 8 * (u32)sh_rev_workareasize[mode];
        n = (0x7FFFFu - m) >> 1;
    } else {
        m = 32;
        n = 2097120;
    }
    /* clear m bytes (m>>1 halfwords) starting at halfword n */
    memset(&g_spu.ram[n * 2], 0, m);
}
