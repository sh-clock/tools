#!/usr/bin/env python3
# verify_fixes.py — targeted verification of the 4 agent-F findings after the fixes.
import http.server, socketserver, threading, sys, os, random
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
PORT = random.randint(10000, 10500)
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw): super().__init__(*a, directory=ROOT, **kw)
    def log_message(self, *a): pass
srv = socketserver.TCPServer(("127.0.0.1", PORT), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
from playwright.sync_api import sync_playwright
ok = []
def check(name, cond, detail=''):
    print(('PASS ' if cond else 'FAIL ') + name + ' ' + str(detail), flush=True)
    ok.append(bool(cond))

with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_context().new_page()
    errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.on('console', lambda m: errs.append(m.text) if m.type == 'error' else None)
    pg.goto(f'http://127.0.0.1:{PORT}/index.html')
    pg.wait_for_timeout(600)
    pg.evaluate("async () => { const m = await import('./js/storage.js'); await m.storageWipe(); }")
    pg.reload(); pg.wait_for_timeout(700)

    pg.evaluate("""async () => {
        const grab = async (p, n) => { const r = await fetch(p); return new File([await r.arrayBuffer()], n); };
        const k = await grab('/tests/upload/B2.KDT', 'B2.KDT');
        const v = await grab('/tests/upload/B2.VAB', 'B2.VAB');
        const dt = new DataTransfer(); dt.items.add(k); dt.items.add(v);
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    }""")
    pg.wait_for_timeout(1200)

    # --- Fix 1: REAL double-click rename works and does not stick ---
    row = pg.locator('#playlist .track').first
    row.dblclick()
    pg.wait_for_timeout(250)
    has_input = pg.locator('#playlist input.rename').count()
    check('F1 real dblclick opens rename input', has_input == 1, f'inputs={has_input}')
    pg.locator('#playlist input.rename').fill('Real Name')
    pg.locator('#playlist input.rename').press('Enter')
    pg.wait_for_timeout(400)
    name = pg.evaluate("window.__state.playlists[window.__state.active].tracks[0].name")
    stuck = pg.evaluate("window.__state.renaming")
    check('F1 rename commits + not stuck', name == 'Real Name' and stuck == False, f'name={name} stuck={stuck}')
    # second rename attempt still possible
    row = pg.locator('#playlist .track').first
    row.dblclick()
    pg.wait_for_timeout(200)
    check('F1 second rename opens again', pg.locator('#playlist input.rename').count() == 1)
    pg.locator('#playlist input.rename').press('Escape')
    pg.wait_for_timeout(300)
    # --- Fix 2: Esc cancels (typed value NOT saved) ---
    name2 = pg.evaluate("window.__state.playlists[window.__state.active].tracks[0].name")
    check('F2 Esc cancels rename (name unchanged)', name2 == 'Real Name' and pg.evaluate('window.__state.renaming') == False, f'name={name2}')

    # --- Fix 3: idle/paused prerender proceeds ---
    pg.evaluate("document.querySelectorAll('#playlist .track')[0].click()")
    pg.wait_for_function("window.__state.player && window.__state.player.playing", timeout=8000)
    pg.wait_for_timeout(1500)
    pg.evaluate("window.__state.player.pause()")
    r0 = pg.evaluate("window.__state.player.stream.renderedSeconds")
    pg.wait_for_timeout(2600)
    r1 = pg.evaluate("window.__state.player.stream.renderedSeconds")
    check('F3 paused prerender advances', r1 > r0 + 8, f'{r0:.1f} -> {r1:.1f}s (2.6s wall)')

    # --- Fix 4: deleting the LAST playlist refreshes the UI ---
    # ensure only one playlist is left? we have 1; add none. Delete it.
    pg.on('dialog', lambda d: d.accept())
    pg.evaluate("document.querySelector('#plTabs .tab .tabdel').click()")
    pg.wait_for_timeout(800)
    n_rows = pg.locator('#playlist .track').count()
    active = pg.evaluate("window.__state.active")
    btn_disabled = pg.evaluate("document.getElementById('btnPlay').disabled")
    tab_count = pg.locator('#plTabs .tab').count()
    check('F4 last-playlist delete refreshes UI', n_rows == 0 and active == 0 and btn_disabled == True and tab_count >= 1,
          f'rows={n_rows} active={active} playDisabled={btn_disabled} tabs={tab_count}')
    check('zero errors', len(errs) == 0, str(errs[:2]))
    b.close()
srv.shutdown()
print('ALL FIX VERIFICATIONS PASSED' if all(ok) else 'FAILURES', flush=True)
sys.exit(0 if all(ok) else 1)
