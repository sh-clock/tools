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

## Standalone-VAB ambient harness (`vab_ref`)

`vab_main.c` replicates the game's ambient VAB path (no KDT): bank 2 at SPU
`D_800A9FDC[2] = 0x27630`, the per-file reverb depth from
`g_Sd_ReverbDepths[task-170]` (matched by file stem; unknown files keep the
boot depth 20), and tones keyed through the game's SFX chain
(`Sd_SfxPlay` full-volume → `SdUtKeyOnV`, note = clamp(center, min, max)).

```sh
gcc -O2 -std=gnu11 '-DSTATIC_ASSERT_SIZEOF(t,n)=' -w -o vab_ref \
  vab_main.c sh_spu.c libspu_shim.c libapi_shim.c \
  libsd/smf_mid.c libsd/smf_io.c libsd/smf_snd.c libsd/smf_main.c \
  -I. -Ipsyq -Icommon
./vab_ref /path/to/MAP302.VAB 12 golden/MAP302_room.wav --mode room
node ../node/vabEngine.test.mjs    # 7/7 byte-identical vs the JS engine
```

*Room* mode keys only the tones whose VAG contains an internal infinite loop
(e.g. `MAP302.VAB`: VAG 12 via p0/t4 — the very tone the room's `Sfx_Unk1523`
script triggers — and VAG 9 via p0/t12); *Bank* mode keys every non-empty
audible tone in bank order with the game's 24-voice drop. Note the golden's
own shape: a looping VAG sounds exactly as long as its tone ADSR allows — the
MAP302 drones decay in ~1.2 s on the real SPU (single-key-on truth), while
sustaining tones (rain-type ADSRs) hold indefinitely.

## Why the stub headers?

The decomp sources include PsyQ SDK headers (`psyq/`) and game headers
(`bodyprog/`, `common/`) which the driver code needs. The size-assert macros are
neutralized at compile time (`-DSTATIC_ASSERT_SIZEOF(t,n)=`) because the structs
use the PS1 32-bit ABI (4-byte pointers) while the harness builds on 64-bit hosts —
only pointer-bearing structs are affected, and the harness never relies on their
byte layout.
