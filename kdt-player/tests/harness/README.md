# Byte-identity verification harness

This harness compiles the **actual game sound-driver C code** — `libsd` from the
[silent-hill-decomp](https://github.com/shdecompilations/silent-hill-decomp) project
(GPL-3.0, vendored verbatim in `libsd/`) — together with a PlayStation SPU
ported from [swanstation](https://github.com/libretro/swanstation) (GPL-3.0,
`sh_spu.c`), and drives it through the exact retail boot/play sequence
(`main.c`: `SD_Init` → `SD_InitStruct` → VAB load @ SPU 0x58F50 → `SdSeqOpen`
→ `SdSeqPlay` → RCNT2 ticks @ 577.8704 Hz).

The output WAV is the **golden reference**: the JavaScript engine
(`../../js/core/`) must produce a sample-for-sample identical render.

## Reproducing

```sh
./build.sh
# for every song (files extracted from your own game disc):
./kdt_ref /path/to/C.KDT /path/to/C.VAB 6 golden/C.wav
# then compare the JS engine against the goldens:
cd ../node && node compare.js --all
# (set KDT_SND_DIR=/path/to/SND and GOLD_DIR=... for custom locations)
```

Result for the full Silent Hill soundtrack (40 songs): **40/40 byte-identical**.

## Why the stub headers?

The decomp sources include PsyQ SDK headers (`psyq/`) and game headers
(`bodyprog/`, `common/`) which the driver code needs. The size-assert macros are
neutralized at compile time (`-DSTATIC_ASSERT_SIZEOF(t,n)=`) because the structs
use the PS1 32-bit ABI (4-byte pointers) while the harness builds on 64-bit hosts —
only pointer-bearing structs are affected, and the harness never relies on their
byte layout.
