/* psyq/libsnd.h — minimal stub: VAB structures (verbatim field layout from
 * silent-hill-decomp include/psyq/libsnd.h). */
#ifndef STUB_LIBSND_H
#define STUB_LIBSND_H
#include "sh_types.h"

typedef struct VabHdr {
    s32           form;
    s32           ver;
    s32           id;
    u32           fsize;
    u16           reserved0;
    u16           ps;
    u16           ts;
    u16           vs;
    u8            mvol;
    u8            pan;
    u8            attr1;
    u8            attr2;
    u32           reserved1;
} VabHdr;

typedef struct ProgAtr {
    u8  tones;
    u8  mvol;
    u8  prior;
    u8  mode;
    u8  mpan;
    s8  reserved0;
    s16 attr;
    u32 reserved1;
    u32 reserved2;
} ProgAtr;

typedef struct VagAtr {
    u8   prior;
    u8   mode;
    u8   vol;
    u8   pan;
    u8   center;
    u8   shift;
    u8   min;
    u8   max;
    u8   vibW;
    u8   vibT;
    u8   porW;
    u8   porT;
    u8   pbmin;
    u8   pbmax;
    u8   reserved1;
    u8   reserved2;
    u16  adsr1;
    u16  adsr2;
    s16  prog;
    s16  vag;
    s16  reserved[4];
} VagAtr;

/* serial sound modes (SdSetSerialAttr) */
#define SS_SERIAL_A 0
#define SS_SERIAL_B 1
#define SS_MIX 0
#define SS_REV 1

#endif
