#!/usr/bin/env python3
# vlm_main.py — capture the current main build's states for VLM visual audit.
import http.server, socketserver, threading, sys, os, random
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
PORT = random.randint(18000, 18500)
UP = '/home/z/my-project/upload'
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw): super().__init__(*a, directory=ROOT, **kw)
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path.startswith('/up/'):
            data = open(f'{UP}/{self.path[4:]}', 'rb').read()
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        super().do_GET()
srv = socketserver.TCPServer(("127.0.0.1", PORT), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
from playwright.sync_api import sync_playwright
OUT = os.path.join(os.path.dirname(__file__), 'vlm-main')
os.makedirs(OUT, exist_ok=True)
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_context(viewport={'width': 1440, 'height': 900}).new_page()
    errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.on('dialog', lambda d: d.accept())
    pg.goto(f'http://127.0.0.1:{PORT}/index.html')
    pg.wait_for_selector('#dropzone', state='attached', timeout=15000)
    pg.wait_for_timeout(800)
    pg.evaluate("async () => { if (indexedDB.databases) { for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name); } }")
    pg.reload()
    pg.wait_for_selector('#dropzone', state='attached', timeout=15000)
    pg.wait_for_timeout(1000)
    pg.screenshot(path=f'{OUT}/1-empty.png')

    pg.evaluate("""async () => {
        const grab = async (p, n) => { const r = await fetch(p); return new File([await r.arrayBuffer()], n); };
        const k = await grab('/up/B2.KDT', 'B2.KDT');
        const v = await grab('/up/B2.VAB', 'B2.VAB');
        const c1 = await grab('/up/C.KDT', 'C.KDT');
        const c2 = await grab('/up/C.VAB', 'C.VAB');
        const m = await grab('/up/MAP302.VAB', 'MAP302.VAB');
        const dt = new DataTransfer();
        dt.items.add(k); dt.items.add(v); dt.items.add(c1); dt.items.add(c2); dt.items.add(m);
        document.querySelector('#dropzone').dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt}));
    }""")
    pg.wait_for_timeout(2000)
    pg.screenshot(path=f'{OUT}/2-playlist.png')

    pg.locator('#playlist .track').first.click()
    try:
        pg.wait_for_function("window.__state.player && window.__state.player.playing", timeout=10000)
    except Exception:
        pass
    pg.wait_for_timeout(4000)
    pg.screenshot(path=f'{OUT}/3-playing-kdt.png')

    # ambient track
    n = pg.evaluate("document.querySelectorAll('#playlist .track').length")
    pg.locator(f'#playlist .track:nth-of-type({n})').click()
    try:
        pg.wait_for_function("window.__state.player && window.__state.player.playing", timeout=10000)
    except Exception:
        pass
    pg.wait_for_timeout(2500)
    pg.screenshot(path=f'{OUT}/4-ambient.png')

    # zoom buttons + wheel
    pg.locator('#playlist .track').first.click()
    try:
        pg.wait_for_function("window.__state.player && window.__state.player.playing", timeout=10000)
    except Exception:
        pass
    pg.wait_for_timeout(2500)
    pg.click('#zoomIn'); pg.wait_for_timeout(150); pg.click('#zoomIn')
    pg.locator('#vizRoll').hover()
    pg.mouse.wheel(0, -400)
    pg.wait_for_timeout(400)
    pg.screenshot(path=f'{OUT}/5-viz-zoomed.png')

    # playlist add + rename
    pg.click('#plAdd'); pg.wait_for_timeout(400)
    pg.screenshot(path=f'{OUT}/6-two-playlists.png')
    print('errors:', errs)
    b.close()
srv.shutdown()
print('captured')
