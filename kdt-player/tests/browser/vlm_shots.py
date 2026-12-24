#!/usr/bin/env python3
# vlm_shots.py — capture app states for visual (VLM) inspection.
import http.server, socketserver, threading, sys, os, random
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
PORT = random.randint(11000, 11500)
OUT = os.path.abspath(os.path.join(os.path.dirname(__file__), 'vlm'))
os.makedirs(OUT, exist_ok=True)
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw): super().__init__(*a, directory=ROOT, **kw)
    def log_message(self, *a): pass
srv = socketserver.TCPServer(("127.0.0.1", PORT), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_context(viewport={'width': 1440, 'height': 900})
    pg.on('dialog', lambda d: d.accept())
    page = pg.new_page()
    errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_timeout(600)
    page.evaluate("async () => { const m = await import('./js/storage.js'); await m.storageWipe(); }")
    page.reload(); page.wait_for_timeout(700)
    page.screenshot(path=f'{OUT}/1-empty.png')

    page.evaluate("""async () => {
        const grab = async (p, n) => { const r = await fetch(p); return new File([await r.arrayBuffer()], n); };
        const k = await grab('/tests/upload/B2.KDT', 'B2.KDT');
        const v = await grab('/tests/upload/B2.VAB', 'B2.VAB');
        const c1 = await grab('/tests/upload/C.KDT', 'C.KDT');
        const c2 = await grab('/tests/upload/C.VAB', 'C.VAB');
        const m = await grab('/tests/upload/MAP302.VAB', 'MAP302.VAB');
        const dt = new DataTransfer();
        dt.items.add(k); dt.items.add(v); dt.items.add(c1); dt.items.add(c2); dt.items.add(m);
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    }""")
    page.wait_for_timeout(1500)
    page.screenshot(path=f'{OUT}/2-playlist.png')

    # play B2 and let viz + transport populate
    page.evaluate("document.querySelectorAll('#playlist .track')[0].click()")
    page.wait_for_function("window.__state.player && window.__state.player.playing", timeout=8000)
    page.wait_for_timeout(4000)
    page.screenshot(path=f'{OUT}/3-playing.png')

    # VAB ambient track
    page.evaluate("document.querySelectorAll('#playlist .track')[2].click()")
    page.wait_for_function("window.__state.player && window.__state.player.stream && window.__state.player.stream.kind === 'vab' && window.__state.player.playing", timeout=8000)
    page.wait_for_timeout(2500)
    page.screenshot(path=f'{OUT}/4-vab-ambient.png')

    # zoomed viz (wheel on the roll canvas)
    page.evaluate("document.querySelectorAll('#playlist .track')[0].click()")
    page.wait_for_function("window.__state.player && window.__state.player.playing", timeout=8000)
    page.wait_for_timeout(2500)
    canvas = page.locator('#vizRoll')
    canvas.hover()
    page.mouse.wheel(0, -600)
    page.wait_for_timeout(300)
    page.mouse.wheel(0, -600)
    page.wait_for_timeout(400)
    page.screenshot(path=f'{OUT}/5-viz-zoomed.png')

    # rename input open
    page.locator('#playlist .track').first.dblclick()
    page.wait_for_timeout(250)
    page.screenshot(path=f'{OUT}/6-rename.png')

    # second playlist tab
    page.evaluate("document.querySelector('#plTabs .tab.add').click()")
    page.wait_for_timeout(500)
    page.screenshot(path=f'{OUT}/7-two-playlists.png')

    print('errors:', errs)
    b.close()
srv.shutdown()
print('shots done')
