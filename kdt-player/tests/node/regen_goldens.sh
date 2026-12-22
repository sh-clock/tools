#!/bin/sh
# regen_goldens.sh — regenerate ALL goldens from the C harness (game code).
# Run after any harness/game-constant change; then re-run compare.js --all/--extra.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
H="$HERE/../harness/kdt_ref"
SND="${KDT_SND_DIR:-/home/z/my-project/PoC/input/SND}"
UP="${KDT_UPLOAD_DIR:-/home/z/my-project/upload}"
G="$HERE/../harness/golden"

# 40 regression goldens: plain 6-second BGM renders (layer set auto-detected)
for X in A2 B B2 C C2 D D2 E E2 F F2 G G2 H H2 I J J2 K K2 L M N O P Q R S T T2 U UFO V W2 X Y Z Z2 Z3 Z4; do
  "$H" "$SND/$X.KDT" "$SND/$X.VAB" 6 "$G/$X.wav" > /dev/null
done
echo "40 regression goldens done"

# session-7 extra goldens (exact JS-side durations — compare.js enforces length
# equality now, so the caps below are chosen to match the JS render lengths)
"$H" --finite "$SND/B2.KDT" "$SND/B2.VAB" 200 "$G/B2_full.wav" --set 3 > /dev/null
"$H" --finite "$SND/C.KDT"  "$SND/C.VAB"  200 "$G/C_full.wav"  --set 4 > /dev/null
"$H" --finite "$SND/T.KDT"  "$SND/T.VAB"  200 "$G/T_full.wav"  --set 29 > /dev/null
"$H" --finite "$SND/B2.KDT" "$SND/B2.VAB" 200 "$G/B2_full_authored.wav" --set 3 --authored > /dev/null
# loop-on streams: plain mode (the driver loops like the game; fixed seconds)
"$H" "$SND/B2.KDT" "$SND/B2.VAB" 170.05 "$G/B2_loopon.wav" --set 3 > /dev/null
# ambient bank (depth from the game table via --depth; 60 = MAP302 task 182)
"$H" --ambient "$UP/MAP302.VAB" 60 "$G/MAP302_amb.wav" --depth 60 > /dev/null
"$H" --ambient "$UP/MAP302.VAB" 60.05 "$G/MAP302_loopon.wav" --depth 60 --loopon > /dev/null
# capoff: loop-on streams cut at the cap with a key-off + release tail
# (mirrors renderFullTrack/renderAmbient capKeyOff — fulltrack.js)
"$H" --capoff "$SND/B2.KDT" "$SND/B2.VAB" 20 "$G/B2_capoff.wav" --set 3 > /dev/null
"$H" --ambient "$UP/MAP302.VAB" 15 "$G/MAP302_capoff.wav" --depth 60 --loopon --capoff > /dev/null
echo "extra goldens done"
ls -la "$G" | tail -8
