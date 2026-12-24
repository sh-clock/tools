#!/usr/bin/env python3
"""vizzoom_test.py — piano-roll zoom/pan browser tests.

Drives the REAL index.html in headless Chromium (same harness as
e2e_playwright.py) against window.__viz loaded with a SYNTHETIC song
(200 note pairs over 120 s) — no audio files needed.

Covers:
  A. initial state: not zoomed
  B. zoom() API: factor x anchor (anchor keeps its on-screen x), clamps,
     zoom out past the whole song -> overview again
  C. zoomPan() + edge clamping
  D. real wheel on the canvas -> zoom (ctrl+wheel = finer pinch factor)
  E. dblclick -> zoomReset
  F. bitmap rebuild debounced to once per frame (5 rapid wheels -> 1 build)
  G. window follows the playhead while playing (render t -> t+n recenters),
     but NOT while the playhead stays inside the middle 80%
  H. drag to pan (real mouse, pointer capture), grab/grabbing cursors
  I. setSong() preserves the zoom window (clamped to the new duration)
  J. zoom/pan NEVER touches the audio pipeline (no player/ctx/stream change
     before/after every interaction) + zero page/console errors

Usage: python3 tests/browser/vizzoom_test.py [port]
"""
import functools
import http.server
import pathlib
import socket
import sys
import threading

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent   # kdt-player/

FAILURES = []


def check(cond, label, detail=''):
    if cond:
        print(f'PASS {label}' + (f' ({detail})' if detail else ''))
    else:
        print(f'FAIL {label}: {detail}')
        FAILURES.append(label)


def main():
    if len(sys.argv) > 1:
        port = int(sys.argv[1])
    else:
        s = socket.socket()
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
        s.close()

    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', port), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    errors = []
    console_errors = []

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
        page.goto(f'http://127.0.0.1:{port}/index.html')
        page.wait_for_load_state('networkidle')
        page.wait_for_function("() => window.__viz && window.__state")
        # IndexedDB persistence (js/storage.js): wipe it so the page starts
        # EMPTY — restored playlists/tracks would break the audio-untouched
        # precondition checked before/after every interaction below
        page.wait_for_timeout(400)
        page.evaluate("async () => { const m = await import('./js/storage.js'); await m.storageWipe(); }")
        page.reload()
        page.wait_for_load_state('networkidle')
        page.wait_for_function("() => window.__viz && window.__state"
                               " && window.__state.playlists.length === 1"
                               " && window.__state.playlists[0].tracks.length === 0")

        # ------------------------------------------------------------ helpers
        def viz():
            return page.evaluate("""() => ({zoomed: window.__viz.zoomed,
                                            zoomSec: window.__viz.zoomSec,
                                            center: window.__viz.zoomCenterSec,
                                            cursor: document.getElementById('vizRoll').style.cursor})""")

        def audio(tag):
            # zoom/pan must never create/stop/seek the player (streaming state
            # model: player/ctx null, no cached streams, empty active playlist)
            st = page.evaluate("""() => ({player: window.__state.player !== null,
                                          ctx: window.__state.ctx !== null,
                                          streams: window.__state.streams.size,
                                          tracks: (window.__state.playlists[window.__state.active] ||
                                                   {tracks: []}).tracks.length,
                                          current: window.__state.current})""")
            ok = (not st['player'] and not st['ctx'] and st['streams'] == 0
                  and st['tracks'] == 0 and st['current'] == -1)
            check(ok, f'{tag}: audio untouched', str(st))

        def step(label, fn):
            audio(label + ' pre')
            fn()
            audio(label + ' post')

        # ------------------------------------------------------------ A
        def a_initial():
            st = viz()
            check(st['zoomed'] is False, 'A: initial state not zoomed', str(st))
            page.evaluate("""() => {
              // synthetic song: 200 note pairs spread over 120 s
              const events = [];
              for (let i = 0; i < 200; i++) {
                const t = i * 0.6, ch = i % 16, note = 36 + (i % 48);
                events.push({ t: 'on',  time: t,        chan: ch, note, volL: 900, volR: 900 });
                events.push({ t: 'off', time: t + 0.45, chan: ch, note, volL: 0,   volR: 0 });
              }
              window.__testEvents = events;
              window.__viz.setSong({ events, duration: 120, snapshots: [] });
              window.__viz.render(0);
            }""")
            st = viz()
            check(st['zoomed'] is False, 'A: synthetic song loaded, still not zoomed', str(st))

        step('A', a_initial)

        # ------------------------------------------------------------ B
        def b_zoom_api():
            page.evaluate("() => window.__viz.zoom(0.5, 60)")
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - 60) < 0.1,
                  'B1a: zoom(0.5, 60) -> 60s window', str(st))
            page.evaluate("() => window.__viz.zoom(0.5, 60)")
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - 30) < 0.1 and abs(st['center'] - 60) < 0.1,
                  'B1b: zoom(0.5, 60) x2 -> 30s window', str(st))
            page.evaluate("() => window.__viz.zoom(2, 60)")
            page.evaluate("() => window.__viz.zoom(2, 60)")
            st = viz()
            check(st['zoomed'] is False, 'B2: zoom out past the whole song -> not zoomed', str(st))

        step('B', b_zoom_api)

        # ------------------------------------------------------------ C
        def c_pan():
            # anchor away from the center: 30s at x=0.25 of the 120s overview
            page.evaluate("() => window.__viz.zoom(10 / 120, 30)")
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - 10) < 0.1 and abs(st['center'] - 32.5) < 0.1,
                  'C1: zoom to 10s anchored at 30 keeps the anchor x (center 32.5)', str(st))
            page.evaluate("() => window.__viz.zoomPan(5)")
            st = viz()
            check(st['zoomed'] and abs(st['center'] - 37.5) < 0.1,
                  'C2: zoomPan(5) -> center +5', str(st))
            page.evaluate("() => window.__viz.zoomPan(1000)")
            st = viz()
            check(abs(st['center'] - 115) < 0.1,
                  'C3: pan clamped at the song end (120 - 10/2)', str(st))
            page.evaluate("() => window.__viz.zoomPan(-1000)")
            st = viz()
            check(abs(st['center'] - 5) < 0.1,
                  'C4: pan clamped at the song start', str(st))

        step('C', c_pan)

        # ------------------------------------------------------------ D + E
        box = None
        cx = cy = 0

        def d_wheel():
            nonlocal box, cx, cy
            st = viz()
            check(st['cursor'] == 'grab', 'D1: cursor grab while zoomed', str(st))
            box = page.locator('#vizRoll').bounding_box()
            cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
            page.mouse.dblclick(cx, cy)
            st = viz()
            check(st['zoomed'] is False and st['cursor'] == '',
                  'D2: dblclick -> reset + default cursor', str(st))
            page.mouse.move(cx, cy)
            page.mouse.wheel(0, -120)
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - 120 / 1.15) < 0.1,
                  'D3: wheel up on the canvas -> zoomed (120/1.15)', str(st))
            page.keyboard.down('Control')
            page.mouse.wheel(0, -120)
            page.keyboard.up('Control')
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - (120 / 1.15) / 1.05) < 0.1,
                  'D4: ctrl+wheel (pinch) uses the finer 1.05 factor', str(st))
            page.mouse.dblclick(cx, cy)
            st = viz()
            check(st['zoomed'] is False, 'D5: dblclick after wheel zoom -> reset', str(st))

        step('D', d_wheel)

        # ------------------------------------------------------------ F
        def f_debounce():
            page.evaluate("""() => {
              window.__builds = 0;
              const v = window.__viz;
              const orig = v._buildRollBitmap.bind(v);
              v._buildRollBitmap = function () { window.__builds++; return orig(); };
              v.render(0);   // build the whole-song bitmap first
            }""")
            b0 = page.evaluate("() => window.__builds")
            page.evaluate("""() => {
              const c = document.getElementById('vizRoll');
              const r = c.getBoundingClientRect();
              for (let i = 0; i < 5; i++)
                c.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true,
                  clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
            }""")
            check(page.evaluate("() => window.__viz.zoomed"), 'F1: 5 rapid wheels -> zoomed')
            page.evaluate("() => window.__viz.render(0)")
            b1 = page.evaluate("() => window.__builds")
            check(b1 - b0 == 1, 'F2: bitmap rebuilt once per frame (5 wheels -> 1 build)',
                  f'{b0} -> {b1}')

        step('F', f_debounce)

        # ------------------------------------------------------------ G
        def g_follow():
            page.evaluate("() => { const v = window.__viz; v.zoomReset(); v.zoom(10 / 120, 0); }")
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - 10) < 0.1 and abs(st['center'] - 5) < 0.1,
                  'G1: 10s window at the song start', str(st))
            page.evaluate("() => { window.__viz.render(0); window.__viz.render(50); }")
            st = viz()
            check(st['zoomed'] and abs(st['center'] - 50) < 0.1,
                  'G2: window follows the playhead (render 0 -> 50 recenters to 50)', str(st))
            page.evaluate("() => window.__viz.render(50.5)")
            st = viz()
            check(abs(st['center'] - 50) < 0.1,
                  'G3: no recenter while the playhead stays inside the middle 80%', str(st))
            # pixel audit of the zoomed render: 10s window [45,55], playhead 50
            page.evaluate("() => window.__viz.render(50)")
            px = page.evaluate("""() => {
              const c = document.getElementById('vizRoll');
              const w = c.width, h = c.height;
              const img = c.getContext('2d').getImageData(0, 0, w, h).data;
              const near = (i, q, t) => Math.abs(img[i]-q[0]) < t &&
                Math.abs(img[i+1]-q[1]) < t && Math.abs(img[i+2]-q[2]) < t;
              const BG = [23, 19, 11], PH = [247, 189, 72];
              const phByCol = new Array(w).fill(0);
              let nonbg = 0;
              for (let y = 0; y < h; y++)
                for (let x = 0; x < w; x++) {
                  const i = (y * w + x) * 4;
                  if (near(i, PH, 60)) phByCol[x]++;
                  if (!near(i, BG, 40)) nonbg++;
                }
              let phCol = -1, phN = 0;
              for (let x = 0; x < w; x++) if (phByCol[x] > phN) { phN = phByCol[x]; phCol = x; }
              return {bitmap: !!window.__viz._rollBitmap,
                      phRatio: phCol >= 0 ? (phCol + 0.5) / w : null, phN, nonbg};
            }""")
            check(px['bitmap'] and px['phRatio'] is not None and abs(px['phRatio'] - 0.5) < 0.02
                  and px['phN'] > 0.5 * page.evaluate("() => document.getElementById('vizRoll').height")
                  and px['nonbg'] > 800,
                  'G4: zoomed bitmap draws the window (playhead at 50% of [45,55], notes present)', str(px))

        step('G', g_follow)

        # ------------------------------------------------------------ H
        def h_drag():
            page.evaluate("() => { const v = window.__viz; v.zoomReset(); v.zoom(10 / 120, 60); }")
            st = viz()
            before, win = st['center'], st['zoomSec']
            page.mouse.move(cx, cy)
            page.mouse.down()
            cur = page.evaluate("() => document.getElementById('vizRoll').style.cursor")
            check(cur == 'grabbing', 'H1: dragging cursor grabbing', cur)
            page.mouse.move(cx - 100, cy, steps=5)
            page.mouse.up()
            st = viz()
            expected = before + (100.0 / box['width']) * win
            check(st['zoomed'] and abs(st['center'] - expected) < 0.2,
                  'H2: drag pans by -(dx/W)*windowSec',
                  f"expected~{expected:.3f} got {st['center']:.3f} W={box['width']:.0f}")
            cur = page.evaluate("() => document.getElementById('vizRoll').style.cursor")
            check(cur == 'grab', 'H3: cursor back to grab after the drag', cur)

        step('H', h_drag)

        # ------------------------------------------------------------ I
        def i_setsong():
            # anchor at the overview center, then pan exactly -10 -> center 50
            page.evaluate("() => { const v = window.__viz; v.zoomReset(); v.zoom(10 / 120, 60); v.zoomPan(-10); }")
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - 10) < 0.1 and abs(st['center'] - 50) < 0.1,
                  'I1: setup 10s window centered at 50', str(st))
            page.evaluate("() => window.__viz.setSong({ events: window.__testEvents, duration: 60, snapshots: [] })")
            st = viz()
            check(st['zoomed'] and abs(st['zoomSec'] - 10) < 0.1 and abs(st['center'] - 50) < 0.1,
                  'I2: setSong(60s) preserves the zoom window (clamped)', str(st))
            page.evaluate("() => window.__viz.setSong({ events: window.__testEvents, duration: 5, snapshots: [] })")
            st = viz()
            check(st['zoomed'] is False,
                  'I3: setSong shorter than the window -> reset to overview', str(st))
            page.evaluate("() => window.__viz.setSong({ events: window.__testEvents, duration: 120, snapshots: [] })")
            st = viz()
            dur = page.evaluate("() => window.__viz.duration")
            check(st['zoomed'] is False and abs(dur - 120) < 1e-6,
                  'I4: fresh whole-song view at 120s', str(st))

        step('I', i_setsong)

        # ------------------------------------------------------------ J
        check(not errors, 'J1: zero page errors', ' | '.join(errors[:5]))
        check(not console_errors, 'J2: zero console errors', ' | '.join(console_errors[:5]))

        browser.close()

    httpd.shutdown()

    print()
    if FAILURES:
        print(f'{len(FAILURES)} FAILURES: {FAILURES}')
        sys.exit(1)
    print('ALL viz zoom tests PASSED')


if __name__ == '__main__':
    main()
