#ifndef HARNESS_GAME_H
#define HARNESS_GAME_H
#include "../common/common.h"
#include "../psyq/libspu.h"
/* game-side hooks used by libsd (nullsubs in retail for the audio path) */
void func_800485B0(s16 arg0, u8 arg1, u8 arg2, s16 arg3, s16 arg4);
void func_800485B8(s32 arg0, u8 arg1, u32 arg2);
void func_800485C0(s32 idx);
#endif
