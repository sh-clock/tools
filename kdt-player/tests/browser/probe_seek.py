#!/usr/bin/env python3
# probe_seek.py — instrument seek latency in-page precisely.
import http.server, socketserver, threading, sys, os, random
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
PORT = random.randint(9800, 9990)
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw): super().__init__(*a, directory=ROOT, **kw)
    def log_message(self, *a): pass
srv = socketserver.TCPServer(("127.0.0.1", PORT), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_context().new_page()
    errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.goto(f'http://127.0.0.1:{PORT}/index.html')
    pg.wait_for_timeout(600)
    pg.evaluate("async () => { const m = await import('./js/storage.js'); await m.storageWipe(); }")
    pg.reload(); pg.wait_for_timeout(600)
    pg.evaluate("""async () => {
        const grab = async (p, n) => { const r = await fetch(p); return new File([await r.arrayBuffer()], n); };
        const k = await grab('/tests/upload/B2.KDT', 'B2.KDT');
        const v = await grab('/tests/upload/B2.VAB', 'B2.VAB');
        const dt = new DataTransfer(); dt.items.add(k); dt.items.add(v);
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    }""")
    pg.wait_for_timeout(1200)
    pg.evaluate("document.querySelectorAll('#playlist .track')[0].click()")
    pg.wait_for_function("window.__state.player && window.__state.player.playing", timeout=8000)
    # play for a while, letting the pump build up
    pg.wait_for_timeout(5000)
    stats = pg.evaluate("""() => {
        const st = window.__state;
        const s = st.player.stream;
        const out = { rendered: s.renderedSeconds, frontier: s.frontier, chunks: s.chunks.length, pos: st.player.positionSeconds, playing: st.player.playing };
        // in-page seek timing (within rendered)
        const t = Math.max(1, Math.min(out.rendered - 3, 20));
        const t0 = performance.now();
        st.player.seek(t);
        out.seekMs = performance.now() - t0;
        out.seekTarget = t;
        return out;
    }""")
    print('state:', stats, 'errors:', errs[:2])
    pg.wait_for_timeout(300)
    # far seek timing
    stats2 = pg.evaluate("""() => {
        const st = window.__state;
        const pl = st.player, s = pl.stream;
        const before = { playing: pl.playing, stalled: pl.stalled, maxChunk: s._maxChunk, dur: pl.duration, srcs: pl._srcs.length, pause: pl._pausePos };
        const t0 = performance.now();
        pl.seek(70);
        const sync = performance.now() - t0;
        return { syncMs: sync, pos: pl.positionSeconds, stalled: pl.stalled, playing: pl.playing, after_max: s._maxChunk, before };
    }""")
    print('far seek:', stats2)
    pg.wait_for_timeout(4000)
    stats3 = pg.evaluate("() => ({pos: window.__state.player.positionSeconds, stalled: window.__state.player.stalled, rendered: window.__state.player.stream.renderedSeconds})")
    print('after 4s:', stats3)
    b.close()
srv.shutdown()
