/* libapi_shim.c — root counter / event stubs; the harness drives timing itself. */
#include "psyq/libapi.h"

s32 SetRCnt(u32 spec, u16 target, s32 mode) { (void)spec; (void)target; (void)mode; return 1; }
void StartRCnt(u32 spec) { (void)spec; }
void StopRCnt(u32 spec) { (void)spec; }
void EnterCriticalSection(void) {}
void ExitCriticalSection(void) {}
s32 OpenEvent(u32 spec, s32 mode, s32 submode, bool (*func)(void))
{ (void)spec; (void)mode; (void)submode; (void)func; return 1; }
s32 EnableEvent(s32 event) { (void)event; return 1; }
s32 DisableEvent(s32 event) { (void)event; return 1; }
s32 CloseEvent(s32 event) { (void)event; return 1; }
