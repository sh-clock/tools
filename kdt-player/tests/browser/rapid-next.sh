#!/usr/bin/env bash
# rapid-next.sh — browser regression test for the two session-5 race fixes
# (WORKLOG "modern destroy mid-load race" and "HW layer toggles dead during
# playback"). Node cannot exercise the AudioWorklet path, so this drives the
# REAL page in a headless browser via agent-browser (trusted input events ->
# real user activation, unlike synthetic el.click()).
#
# Requirements (fail LOUD when missing, like the flac CLI):
#   - agent-browser on PATH
#   - demo pairs at $KDT_UPLOAD_DIR (default /home/z/my-project/upload):
#     B2.KDT+B2.VAB, C.KDT+C.VAB, T.KDT+T.VAB
#
# Usage: bash tests/browser/rapid-next.sh [port]
set -u
PORT="${1:-8905}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"   # kdt-player/
UP="${KDT_UPLOAD_DIR:-/home/z/my-project/upload}"

fail() { echo "FAIL: $*" >&2; exit 1; }
command -v agent-browser >/dev/null || fail "agent-browser not on PATH"
for f in B2.KDT B2.VAB C.KDT C.VAB T.KDT T.VAB; do
  [ -f "$UP/$f" ] || fail "demo file missing: $UP/$f"
done
DEMO_LINK="$ROOT/upload-demo"
ln -sfn "$UP" "$DEMO_LINK"
trap 'rm -f "$DEMO_LINK"; kill "${SRV:-}" 2>/dev/null; agent-browser close >/dev/null 2>&1' EXIT

python3 -m http.server "$PORT" --directory "$ROOT" >/dev/null 2>&1 &
SRV=$!
sleep 1
curl -sf "http://localhost:$PORT/index.html" >/dev/null || fail "server did not come up"

agent-browser open "http://localhost:$PORT/index.html" >/dev/null || fail "open"
agent-browser wait --load networkidle >/dev/null

# load the three demo pairs through the real file input
LOADED=$(agent-browser eval "
(async () => {
  const pairs = ['B2.KDT','B2.VAB','C.KDT','C.VAB','T.KDT','T.VAB'];
  const dt = new DataTransfer();
  for (const f of pairs) {
    const buf = await (await fetch('/upload-demo/' + f)).arrayBuffer();
    dt.items.add(new File([buf], f));
  }
  document.querySelector('#fileInput').files = dt.files;
  document.querySelector('#fileInput').dispatchEvent(new Event('change', {bubbles:true}));
  await new Promise(r => setTimeout(r, 500));
  return 'loaded ' + window.__state.playlist.length;
})()")
echo "$LOADED" | grep -q "loaded 3" || fail "demo pairs did not load ($LOADED)"

agent-browser errors --clear >/dev/null

# ---- part 1: live HW layer toggles (B2: ch1-5 = Layer 2) ----
agent-browser find role button click --name "Hardware" >/dev/null
agent-browser find text "B2" click >/dev/null
agent-browser find role button click --name "▶" >/dev/null
sleep 2
BEFORE=$(agent-browser eval "window.__state.engine.layerConfig.mask")
[ "$BEFORE" = "127" ] || fail "precondition: B2 must start with all layers on (mask $BEFORE)"
REF=$(agent-browser snapshot -i | grep 'Layer 2' | grep -o 'ref=e[0-9]*' | head -1 | sed 's/^ref=/@/')
[ -n "$REF" ] || fail "Layer 2 checkbox not found"
agent-browser uncheck "$REF" >/dev/null
sleep 0.6
AFTER=$(agent-browser eval "
(() => {
  const s = window.__state;
  const cc7 = [];
  const drv = s.engine.libsd;
  for (let ch = 0; ch < 16; ch++) cc7.push(drv.smf_midi[ch] ? drv.smf_midi[ch].mvol_3 : -1);
  return JSON.stringify({mask: s.engine.layerConfig.mask, cc7});
})()")
echo "$AFTER" | grep -q 'mask[^0-9]*125' || fail "layer toggle: mask not refreshed ($BEFORE -> $AFTER)"
echo "$AFTER" | grep -q 'cc7[^0-9]*.0,0,0,0,0,0,127,127,127,127' || fail "layer toggle: ch1-5 not muted ($AFTER)"
agent-browser check "$REF" >/dev/null
sleep 0.6
BACK=$(agent-browser eval "window.__state.engine.layerConfig.mask")
[ "$BACK" = "127" ] || fail "layer toggle restore failed ($BACK)"
agent-browser find role button click --name "⏹" >/dev/null

# ---- part 2: rapid next in modern mode (the destroy race) ----
agent-browser find role button click --name "Modern" >/dev/null
agent-browser find role button click --name "▶" >/dev/null
sleep 2
for i in 1 2 3 4 5 6; do agent-browser find role button click --name "⏭" >/dev/null; done
sleep 3
ERRS=$(agent-browser errors)
[ -z "$ERRS" ] || fail "page errors after rapid next: $ERRS"
STATE=$(agent-browser eval "JSON.stringify({playing: window.__state.playing, time: document.querySelector('#timeNow').textContent, ctx: window.__state.audioCtx.state})")
echo "$STATE" | grep -q 'playing[^a-z]*true' || fail "not playing after rapid next: $STATE"
echo "$STATE" | grep -q 'ctx[^a-z]*running' || fail "audio context not running: $STATE"
echo "$STATE" | grep -q 'time[^a-z]*0:0[2-9]' || fail "sequencer clock frozen: $STATE"

echo "PASS: rapid-next browser regression (destroy race + live layer toggles)"
