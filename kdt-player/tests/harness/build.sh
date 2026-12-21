#!/bin/sh
# Builds the golden-reference harness: the ACTUAL game driver C code (libsd from
# silent-hill-decomp, GPL-3.0) + a swanstation-derived SPU, driven by the retail
# boot/play sequence. Run it on KDT+VAB pairs to produce WAV goldens that the JS
# engine must match sample-for-sample (see ../node/compare.js).
#
# Requirements: gcc, the decomp's libsd sources (already vendored here, verbatim),
# and your own extracted game files.
set -e
gcc -O2 -std=gnu11 '-DSTATIC_ASSERT_SIZEOF(t,n)=' -w -o kdt_ref \
  main.c sh_spu.c libspu_shim.c libapi_shim.c \
  libsd/smf_mid.c libsd/smf_io.c libsd/smf_snd.c libsd/smf_main.c \
  -I. -Ipsyq -Icommon
echo "built ./kdt_ref — usage: ./kdt_ref <file.KDT> <file.VAB> <seconds> <out.wav>"
