#!/usr/bin/env python3
# smoke_streaming.py — quick probe: load app, drop B2+MAP302, play, measure
# seek latency, verify no console errors. (Full E2E comes later.)
import http.server, socketserver, threading, sys, time, json
import os

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
import random
PORT = random.randint(9200, 9800)

class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)
    def log_message(self, *a): pass

srv = socketserver.TCPServer(("127.0.0.1", PORT), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()

from playwright.sync_api import sync_playwright

UPLOAD = '/home/z/my-project/upload'
results = []
def check(name, ok, detail=''):
    line = f"{'PASS' if ok else 'FAIL'} {name} {detail}"
    print(line, flush=True)
    results.append(ok)

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context()
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append(f"{m.text} [{m.location}]") if m.type == 'error' else None)
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_timeout(800)

    # storage wiped for a clean slate
    page.evaluate("async () => { const m = await import('./js/storage.js'); await m.storageWipe(); }")
    page.reload()
    page.wait_for_timeout(800)
    check('page loads, zero errors', len(errors) == 0, str(errors[:3]))

    # drop B2 + MAP302.VAB (lone VAB → ambient track)
    page.evaluate("""async () => {
        // fetch files via the test server's absolute paths (allowed: same origin)
        const grab = async (p, n) => { const r = await fetch(p); return new File([await r.arrayBuffer()], n); };
        const b2k = await grab('/tests/upload/B2.KDT', 'B2.KDT');
        const b2v = await grab('/tests/upload/B2.VAB', 'B2.VAB');
        const map = await grab('/tests/upload/MAP302.VAB', 'MAP302.VAB');
        const dt = new DataTransfer();
        dt.items.add(b2k); dt.items.add(b2v); dt.items.add(map);
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    }""")
    page.wait_for_timeout(1500)
    n = page.evaluate("window.__state.playlists[window.__state.active].tracks.length")
    check('added 2 tracks (kdt pair + lone vab)', n == 2, f'got {n}')

    # play the KDT track
    t0 = time.time()
    page.evaluate("window.__state && document.querySelectorAll('#playlist .track')[0].click()")
    page.wait_for_function("window.__state.player && window.__state.player.playing", timeout=8000)
    t_play = time.time() - t0
    check('B2 playing fast', t_play < 3.0, f'({t_play:.2f}s to audio start)')
    page.wait_for_timeout(2500)
    pos = page.evaluate("window.__state.player.positionSeconds")
    check('playhead advancing', pos > 1.0, f'pos={pos:.2f}')

    # seek within rendered: should be instant
    page.wait_for_timeout(4000)  # let the prerender build up
    rendered = page.evaluate("window.__state.player.stream.renderedSeconds")
    target = min(rendered - 1, 30)
    res = page.evaluate("() => { const t0 = performance.now(); const p = window.__state.player; p.seek(" + __import__('json').dumps(target) + "); const pos = p.positionSeconds; return { ms: performance.now() - t0, pos, playing: p.playing, stalled: p.stalled }; }")
    check('seek within rendered instant', res['ms'] < 100 and res['playing'] and not res['stalled'] and -0.1 <= res['pos'] - target <= 0.25,
          'in-page=%.1fms pos=%.2f target=%.2f' % (res['ms'], res['pos'], target))

    # seek beyond frontier (fresh track far ahead) — stall then resume
    page.evaluate("window.__state.player.stream && window.__state.player.seek(70)")
    page.wait_for_timeout(3000)
    pos3 = page.evaluate("window.__state.player.positionSeconds")
    check('far seek caught up', pos3 > 60, f'pos={pos3:.2f}')

    # switch to the VAB track (ambient)
    page.evaluate("document.querySelectorAll('#playlist .track')[1].click()")
    page.wait_for_function("window.__state.player && window.__state.player.stream && window.__state.player.stream.kind === 'vab' && window.__state.player.playing", timeout=8000)
    check('MAP302 ambient playing', True)
    pk = page.evaluate("window.__state.player.stream.vabPlan.keyOns.length")
    check('room plan keyed 2 drones', pk == 2, f'keyed={pk}')
    page.wait_for_timeout(1500)
    posv = page.evaluate("window.__state.player.positionSeconds")
    check('ambient advancing', posv > 0.5, f'pos={posv:.2f}')

    # rename a track
    page.evaluate("""() => {
        const row = document.querySelectorAll('#playlist .track')[0];
        row.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
    }""")
    page.wait_for_timeout(300)
    has_input = page.evaluate("!!document.querySelector('#playlist .tname input.rename, #playlist input.rename')")
    if has_input:
        page.evaluate("""() => {
            const inp = document.querySelector('#playlist input.rename');
            inp.value = 'Renamed B2';
            inp.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
        }""")
        page.wait_for_timeout(500)
    name1 = page.evaluate("window.__state.playlists[window.__state.active].tracks[0].name")
    check('track renamed', name1 == 'Renamed B2', f'name={name1}')

    # persistence: reload, tracks restored
    page.reload()
    page.wait_for_timeout(1500)
    n2 = page.evaluate("window.__state.playlists[window.__state.active].tracks.length")
    name2 = page.evaluate("window.__state.playlists[window.__state.active].tracks[0] && window.__state.playlists[window.__state.active].tracks[0].name")
    check('persisted across reload', n2 == 2 and name2 == 'Renamed B2', f'n={n2} name={name2}')

    check('zero page errors at end', len(errors) == 0, str(errors[:3]))
    browser.close()

srv.shutdown()
ok = all(results)
print('ALL SMOKE PASSED' if ok else 'SMOKE FAILURES', flush=True)
sys.exit(0 if ok else 1)
