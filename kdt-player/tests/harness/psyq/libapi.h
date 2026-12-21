/* psyq/libapi.h — minimal stub: root counter API (harness drives timing itself). */
#ifndef STUB_LIBAPI_H
#define STUB_LIBAPI_H
#include "sh_types.h"

#define RCntCNT0 0xF0000000
#define RCntCNT1 0xF1000000
#define RCntCNT2 0xF2000000

#define RCntMdOFF 0
#define RCntMdINTR 0x1000
#define RCntMdSC 0x2000
#define RCntMdSpED 0x4000
#define RCntMdCNT2CLK1 0x8000
#define RCntMdCNT2CLK8 0

s32 SetRCnt(u32 spec, u16 target, s32 mode);
void StartRCnt(u32 spec);
void StopRCnt(u32 spec);
void EnterCriticalSection(void);
void ExitCriticalSection(void);
s32 OpenEvent(u32 spec, s32 mode, s32 submode, bool (*func)(void));
s32 EnableEvent(s32 event);
s32 DisableEvent(s32 event);
s32 CloseEvent(s32 event);

#endif
