/* psyq/libspu.h — minimal stub for the libsd reference harness.
 * Types match PsyQ SDK definitions (verified vs decomp include/psyq/libspu.h). */
#ifndef STUB_LIBSPU_H
#define STUB_LIBSPU_H

#include "sh_types.h"

typedef struct SpuVoiceAttr {
    u32 mask;
    u32 voice;             /* voice bitmask */
    s32 volume_mode;
    struct { s32 left, right; } volume;
    struct { s32 left, right; } volmode;
    s32 pitch;
    s32 note;
    s32 sample_note;
    s32 addr;
    s32 loop_addr;
    s32 a_mode, s_mode, r_mode;
    s32 ar, dr, sr, rr, sl;
    s16 adsr1, adsr2;
    s32 adsr_level;
} SpuVoiceAttr;

typedef struct SpuReverbAttr {
    u32 mask;
    s32 mode;
    struct { s32 left, right; } depth;
    s32 delay;
    s32 feedback;
} SpuReverbAttr;

typedef struct SpuCommonAttr {
    u32 mask;
    struct {
        struct { s32 left, right; } volume;
        s32 mix, reverb;
    } cd, ext;
    struct { s32 left, right; } mvol;
    struct { s32 left, right; } mvolmode;
} SpuCommonAttr;

#define SPU_ON  1
#define SPU_OFF 0

/* key status */
#define SPU_OFF        0
#define SPU_ON         1
#define SPU_OFF_ENV_ON 2
#define SPU_ON_ENV_OFF 3

/* voice attr masks (libsd uses these) */
#define SPU_VOICE_VOLL   (0x01L << 0)
#define SPU_VOICE_VOLR   (0x01L << 1)
#define SPU_VOICE_VOLMODEL (0x01L << 2)
#define SPU_VOICE_VOLMODER (0x01L << 3)
#define SPU_VOICE_PITCH  (0x01L << 4)
#define SPU_VOICE_NOTE   (0x01L << 5)
#define SPU_VOICE_SAMPLE_NOTE (0x01L << 6)
#define SPU_VOICE_WDSA   (0x01L << 7)
#define SPU_VOICE_ADSR_AMODE (0x01L << 8)
#define SPU_VOICE_ADSR_SMODE (0x01L << 9)
#define SPU_VOICE_ADSR_RMODE (0x01L << 10)
#define SPU_VOICE_ADSR_AR (0x01L << 11)
#define SPU_VOICE_ADSR_DR (0x01L << 12)
#define SPU_VOICE_ADSR_SR (0x01L << 13)
#define SPU_VOICE_ADSR_RR (0x01L << 14)
#define SPU_VOICE_ADSR_SL (0x01L << 15)
#define SPU_VOICE_LSAX  (0x01L << 16)
#define SPU_VOICE_ADSR_ADSR1 (0x01L << 17)
#define SPU_VOICE_ADSR_ADSR2 (0x01L << 18)

/* reverb attr masks */
#define SPU_REV_MODE    (0x01 << 0)
#define SPU_REV_DEPTHL  (0x01 << 1)
#define SPU_REV_DEPTHR  (0x01 << 2)
#define SPU_REV_DELAYTIME (0x01 << 3)
#define SPU_REV_FEEDBACK (0x01 << 4)

/* reverb modes */
#define SPU_REV_MODE_OFF     0
#define SPU_REV_MODE_ROOM    1
#define SPU_REV_MODE_STUDIO_A 2
#define SPU_REV_MODE_STUDIO_B 3
#define SPU_REV_MODE_STUDIO_C 4
#define SPU_REV_MODE_HALL    5
#define SPU_REV_MODE_SPACE   6
#define SPU_REV_MODE_ECHO    7
#define SPU_REV_MODE_DELAY   8
#define SPU_REV_MODE_PIPE    9
#define SPU_REV_MODE_MAX     10

/* common attr masks (SdSetMVol) */
#define SPU_COMMON_MVOLL (0x01L << 0)
#define SPU_COMMON_MVOLR (0x01L << 1)
#define SPU_COMMON_MVOLMODEL (0x01L << 2)
#define SPU_COMMON_MVOLMODER (0x01L << 3)
#define SPU_COMMON_CDVOLL (0x01L << 4)
#define SPU_COMMON_CDVOLR (0x01L << 5)
#define SPU_COMMON_CDMIX (0x01L << 6)
#define SPU_COMMON_CDREV (0x01L << 7)
#define SPU_COMMON_EXTVOLL (0x01L << 8)
#define SPU_COMMON_EXTVOLR (0x01L << 9)
#define SPU_COMMON_EXTMIX (0x01L << 10)
#define SPU_COMMON_EXTREV (0x01L << 11)

long SpuInit(void);
void SpuQuit(void);
void SpuInitMalloc(s32 num, void *rec);
u32 SpuWrite(u8 *addr, u32 size);
s32 SpuIsTransferCompleted(s32 mode);
void SpuSetTransferStartAddr(u32 addr);
void SpuSetTransferMode(s32 mode);
void SpuSetKey(s32 on_off, u32 voice_bit);
s32 SpuGetKeyStatus(u32 voice_bit);
void SpuSetVoiceAttr(SpuVoiceAttr *attr);
void SpuSetKeyOnWithAttr(SpuVoiceAttr *attr);
void SpuGetVoiceAttr(SpuVoiceAttr *attr);
u32 SpuSetReverbVoice(s32 on_off, u32 voice_bit);
u32 SpuGetReverbVoice(void);
s32 SpuSetReverbModeParam(SpuReverbAttr *attr);
void SpuSetReverb(s32 on_off);
void SpuSetCommonAttr(SpuCommonAttr *attr);
s32 SpuReserveReverbWorkArea(s32 on_off);
void SpuClearReverbWorkArea(s32 mode);

#endif
