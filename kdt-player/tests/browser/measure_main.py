#!/usr/bin/env python3
# measure_main.py — independent latency measurements of the CURRENT main build
# (the audited parallel implementation), for the final user report.
import http.server, socketserver, threading, sys, os, random, json
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
PORT = random.randint(17000, 17500)
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw): super().__init__(*a, directory=ROOT, **kw)
    def log_message(self, *a): pass
srv = socketserver.TCPServer(("127.0.0.1", PORT), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
from playwright.sync_api import sync_playwright
UP = '/home/z/my-project/upload'
results = {}
def grab(name):
    import base64
    with open(f'{UP}/{name}', 'rb') as f:
        return f.read()
# serve uploads via a tiny endpoint
class H2(H):
    def do_GET(self):
        if self.path.startswith('/up/'):
            name = self.path[4:]
            data = grab(name)
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            super().do_GET()
srv.shutdown()
srv.socket.close()
srv = socketserver.TCPServer(("127.0.0.1", PORT), H2)
threading.Thread(target=srv.serve_forever, daemon=True).start()

with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_context().new_page()
    errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' else None)
    pg.goto(f'http://127.0.0.1:{PORT}/index.html')
    pg.wait_for_selector('#dropzone', state='attached', timeout=15000)
    # clean state
    pg.evaluate("async () => { if (indexedDB.databases) { for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name); } }")
    pg.reload()
    pg.wait_for_selector('#dropzone', state='attached', timeout=15000)
    pg.wait_for_timeout(900)

    # drop B2 pair + MAP302.VAB
    pg.evaluate("""async () => {
        const grab = async (p, n) => { const r = await fetch(p); return new File([await r.arrayBuffer()], n); };
        const k = await grab('/up/B2.KDT', 'B2.KDT');
        const v = await grab('/up/B2.VAB', 'B2.VAB');
        const m = await grab('/up/MAP302.VAB', 'MAP302.VAB');
        const dt = new DataTransfer(); dt.items.add(k); dt.items.add(v); dt.items.add(m);
        document.querySelector('#dropzone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    }""")
    pg.wait_for_timeout(1800)
    results['rows'] = pg.evaluate("document.querySelectorAll('#playlist .track').length")

    # 1. click-to-audio latency (trusted click to unlock audio)
    import time
    t0 = time.time()
    pg.locator('#playlist .track').first.click()
    try:
        pg.wait_for_function("window.__state.player && window.__state.player.playing", timeout=10000)
        results['click_to_audio_s'] = round(time.time() - t0, 2)
    except Exception as e:
        results['click_to_audio_s'] = 'TIMEOUT'
    pg.wait_for_timeout(2500)

    # state introspection — figure out their state shape
    shape = pg.evaluate("""() => {
        const w = window;
        const keys = Object.keys(w).filter(k => k.startsWith('__'));
        return { keys, appKeys: w.__app ? Object.keys(w.__app) : null };
    }""")
    results['introspection'] = shape
    # 2. within-render seek via the slider input event
    seek = pg.evaluate("""() => {
        const s = document.querySelector('#seek');
        if (!s) return {err: 'no slider'};
        const t0 = performance.now();
        s.value = 300;
        s.dispatchEvent(new Event('input', {bubbles: true}));
        return { ms: performance.now() - t0 };
    }""")
    results['slider_input_ms'] = seek.get('ms', seek)
    pg.wait_for_timeout(1200)
    # 3. wait for render completion then measure a completed-render seek
    pg.wait_for_timeout(6000)
    done = pg.evaluate("""() => {
        const out = {};
        // find any state exposure
        for (const k of Object.keys(window)) {
            if (k.startsWith('__')) { out[k] = typeof window[k]; }
        }
        return out;
    }""")
    results['windows'] = done
    results['errors'] = errs[:5]
    b.close()
srv.shutdown()
print(json.dumps(results, indent=1))
