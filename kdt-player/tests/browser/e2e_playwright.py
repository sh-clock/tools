#!/usr/bin/env python3
"""e2e_playwright.py — browser E2E regression suite (session 6 rewrite).

Drives the REAL page in headless Chromium via Playwright (trusted input events
=> real user activation; synthetic el.click() does not unlock the AudioContext
in headless Chrome — verified with agent-browser earlier).

Covers the session-6 user directives:
  A. drop .kdt + .vab -> EXACTLY ONE playlist track (old bug: the same drop
     event was handled twice -> two tracks)
  B. play on click, seek, pause/resume, next/prev
  C. mode switch (hardware <-> modern) and layer toggles mid-playback
  D. rapid next() DURING a render (supersede) — no errors, consistent state
  E. export: full-track WAV (duration == track duration, NOT a seconds cap),
     first-N-seconds scope, MIDI export
  F. zero page errors / console errors throughout

Usage: python3 tests/browser/e2e_playwright.py [port]
Env:   KDT_UPLOAD_DIR (default /home/z/my-project/upload) with B2/C/T pairs.
"""
import functools
import http.server
import os
import pathlib
import shutil
import socket
import sys
import threading
import time

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent   # kdt-player/
UP = pathlib.Path(os.environ.get('KDT_UPLOAD_DIR', '/home/z/my-project/upload'))

FAILURES = []


def check(cond, label, detail=''):
    if cond:
        print(f'PASS {label}' + (f' ({detail})' if detail else ''))
    else:
        print(f'FAIL {label}: {detail}')
        FAILURES.append(label)


def main():
    # default: pick a free ephemeral port (a lingering socket from a previous
    # run must not break the suite)
    if len(sys.argv) > 1:
        port = int(sys.argv[1])
    else:
        s = socket.socket()
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
        s.close()
    for f in ('B2.KDT', 'B2.VAB', 'C.KDT', 'C.VAB', 'T.KDT', 'T.VAB'):
        if not (UP / f).exists():
            print(f'FAIL demo file missing: {UP / f}')
            sys.exit(1)

    demo_link = ROOT / 'upload-demo'
    if demo_link.is_symlink() or demo_link.exists():
        demo_link.unlink()
    demo_link.symlink_to(UP, target_is_directory=True)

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

        def ev(expr):
            return page.evaluate(expr)

        def wait_playing(timeout=90000, label='playback'):
            t0 = time.time()
            while time.time() - t0 < timeout / 1000:
                st = ev("() => ({playing: window.__state.player && window.__state.player.playing,"
                        " pos: window.__state.player ? window.__state.player.positionSeconds : 0,"
                        " dur: window.__state.player ? window.__state.player.duration : 0,"
                        " rendering: window.__state.rendering})")
                if st['playing'] and not st['rendering']:
                    return st
                time.sleep(0.5)
            return None

        # ------------------------------------------------------------ A
        page.evaluate("""async () => {
          const dt = new DataTransfer();
          for (const f of ['B2.KDT','B2.VAB']) {
            const r = await fetch('/upload-demo/' + f);
            if (!r.ok) throw new Error('fetch ' + f + ' ' + r.status);
            dt.items.add(new File([await r.arrayBuffer()], f));
          }
          // a REAL drop event on the dropzone — this used to be handled twice
          // (dropzone handler + window handler) producing TWO tracks
          document.querySelector('#dropzone')
            .dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt}));
          await new Promise(r => setTimeout(r, 400));
        }""")
        names = ev("() => window.__state.playlist.map(t=>t.name).join(',')")
        check(ev("() => window.__state.playlist.length") == 1 and names == 'B2',
              'A: drop B2 pair -> exactly ONE track', f'count={ev("() => window.__state.playlist.length")} names={names}')

        page.evaluate("""async () => {
          const dt = new DataTransfer();
          for (const f of ['C.KDT','C.VAB','T.KDT','T.VAB']) {
            const r = await fetch('/upload-demo/' + f);
            dt.items.add(new File([await r.arrayBuffer()], f));
          }
          document.querySelector('#fileInput').files = dt.files;
          document.querySelector('#fileInput').dispatchEvent(new Event('change', {bubbles:true}));
          await new Promise(r => setTimeout(r, 400));
        }""")
        check(ev("() => window.__state.playlist.length") == 3, 'A: add C+T -> 3 tracks',
              f"count={ev('() => window.__state.playlist.length')}")

        # ------------------------------------------------------------ B
        page.click('#playlist .track:nth-of-type(1) .tname')   # play on click
        st = wait_playing(90000, 'B1')
        check(st is not None, 'B1: click-to-play starts playback', str(st))
        page.wait_for_function("() => window.__state.player.positionSeconds > 2", timeout=30000)
        check(True, 'B2: position advances', f"pos={ev('() => window.__state.player.positionSeconds.toFixed(2)')}")

        # seek
        page.evaluate("""() => {
          const seek = document.querySelector('#seek');
          seek.value = 500;
          seek.dispatchEvent(new Event('input', {bubbles:true}));
        }""")
        try:
            page.wait_for_function(
                "() => Math.abs(window.__state.player.positionSeconds - window.__state.player.duration/2) < 1.5",
                timeout=15000)
            check(True, 'B3: seek to ~50%',
                  f"pos={ev('() => window.__state.player.positionSeconds.toFixed(2)')} / "
                  f"{ev('() => window.__state.player.duration.toFixed(1)')}")
        except Exception as e:
            check(False, 'B3: seek', str(e))

        # pause / resume
        page.click('#btnPlay')
        page.wait_for_function("() => !window.__state.player.playing", timeout=10000)
        p1 = ev("() => window.__state.player.positionSeconds")
        time.sleep(1.2)
        p2 = ev("() => window.__state.player.positionSeconds")
        check(abs(p1 - p2) < 1e-6, 'B4a: pause freezes position', f'{p1:.2f} -> {p2:.2f}')
        page.click('#btnPlay')
        page.wait_for_function("() => window.__state.player.playing", timeout=10000)
        time.sleep(1.5)
        p3 = ev("() => window.__state.player.positionSeconds")
        check(p3 > p2 + 0.2, 'B4b: resume continues', f'{p2:.2f} -> {p3:.2f}')

        # next / prev
        page.click('#btnNext')
        st = wait_playing(120000, 'B5-next')
        dbg = ev("() => ({rendering: window.__state.rendering, gen: window.__state.gen,"
                 " gen2: window.__state.renderingGen, cur: window.__state.current,"
                 " prevDis: document.querySelector('#btnPrev').disabled,"
                 " name: window.__state.playlist[window.__state.current].name,"
                 " dur: window.__state.player ? window.__state.player.duration : 0})")
        print(f'  [B5 debug after next] {dbg}')
        check(st is not None and not dbg['prevDis'], 'B5a: next plays the next track', str(dbg))
        page.click('#btnPrev')
        st2 = wait_playing(120000, 'B5-prev')
        dbg2 = ev("() => window.__state.playlist[window.__state.current].name")
        check(st2 is not None, 'B5b: prev plays', str(dbg2))

        # B6: playlist drag-reorder (restored in round 3 — row.draggable)
        before = ev("() => window.__state.playlist.map(t=>t.name).join(',') + '|' + window.__state.current + '|' + document.querySelector('#trackTitle').textContent")
        b_names, b_cur, b_title = before.split('|')
        try:
            page.drag_and_drop('#playlist .track:nth-of-type(1)', '#playlist .track:nth-of-type(3)')
            time.sleep(0.3)
            after = ev("() => window.__state.playlist.map(t=>t.name).join(',') + '|' + window.__state.current + '|' + document.querySelector('#trackTitle').textContent")
            a_names, a_cur, a_title = after.split('|')
            check(a_names != b_names, 'B6a: drag-reorder changed the order', f'{b_names} -> {a_names}')
            # the selected track must remain selected across the reorder
            check(a_title == b_title,
                  'B6b: the selected track stays selected across the reorder', f'{b_title} -> {a_title}')
            # put it back
            page.drag_and_drop('#playlist .track:nth-of-type(3)', '#playlist .track:nth-of-type(1)')
            time.sleep(0.3)
        except Exception as e:
            check(False, 'B6: drag-reorder', str(e))

        # B7: a FILE drop onto a playlist ROW is an add, not a swallowed event
        n_before = ev("() => window.__state.playlist.length")
        page.evaluate("""async () => {
          const dt = new DataTransfer();
          for (const f of ['B2.KDT','B2.VAB']) {
            const r = await fetch('/upload-demo/' + f);
            dt.items.add(new File([await r.arrayBuffer()], f));
          }
          document.querySelector('#playlist .track')
            .dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt}));
          await new Promise(r => setTimeout(r, 500));
        }""")
        check(ev("() => window.__state.playlist.length") == n_before + 1,
              'B7: file drop on a playlist row adds the track',
              f'{n_before} -> {ev("() => window.__state.playlist.length")}')

        # ------------------------------------------------------------ C
        page.click('#modeModern')
        st = wait_playing(150000, 'C1')
        mode_info = ev("() => ({mode: window.__state.mode, cache: window.__state.cache ? window.__state.cache.key.split('|')[0] : 'none'})")
        check(st is not None and mode_info['mode'] == 'modern' and mode_info['cache'] == 'modern',
              'C1: mode switch to modern mid-play', str(mode_info))

        # layer toggle mid-play
        nboxes = ev("() => document.querySelectorAll('#layerPanel input[data-layer]').length")
        if nboxes:
            page.evaluate("""() => {
              const b = document.querySelector('#layerPanel input[data-layer]');
              b.checked = false;
              b.dispatchEvent(new Event('change', {bubbles:true}));
            }""")
            st = wait_playing(150000, 'C2')
            mask = ev("() => window.__state.layerMask")
            check(st is not None, 'C2: layer toggle mid-play re-renders and continues', f'mask=0x{mask:x}')
            page.evaluate("""() => {
              const b = document.querySelector('#layerPanel input[data-layer]');
              b.checked = true;
              b.dispatchEvent(new Event('change', {bubbles:true}));
            }""")
            time.sleep(1)
        else:
            check(False, 'C2: no layer checkboxes', f'count={nboxes}')

        # C3: mode change WHILE PAUSED must re-render — resume must play the NEW
        # engine's buffer, not the old one (audit round 1, MAJOR)
        page.click('#btnPlay')            # pause
        page.wait_for_function("() => !window.__state.player.playing", timeout=10000)
        time.sleep(0.3)                   # let the freeze settle (audit round 3: no race)
        pre = ev("() => window.__state.player.positionSeconds")
        check(pre > 0.2, 'C3a: paused at a measurable position', f'pos={pre:.2f}')
        page.click('#modeHw')              # modern -> hw while paused
        page.wait_for_function(
            "() => !window.__state.rendering && window.__state.cache !== null && window.__state.cache.key.split('|')[0] === 'hw'",
            timeout=150000)
        paused_pos = ev("() => window.__state.player.positionSeconds")
        check(abs(paused_pos - pre) < 0.35, 'C3a: paused re-render kept the paused position',
              f'pre={pre:.2f} post={paused_pos:.2f}')
        page.click('#btnPlay')            # resume
        page.wait_for_function("() => window.__state.player.playing", timeout=10000)
        time.sleep(1.2)
        resumed = ev("() => ({pos: window.__state.player.positionSeconds, mode: window.__state.mode,"
                     " engine: window.__state.cache.key.split('|')[0],"
                     " playing: window.__state.player.playing,"
                     " pcmIdentity: window.__state.player.pcm === window.__state.cache.rendered.pcm})")
        check(resumed['playing'] and resumed['engine'] == 'hw' and resumed['pos'] > paused_pos
              and resumed['pcmIdentity'],
              'C3b: resume after paused mode switch plays the NEW engine (pcm identity verified)', str(resumed))
        page.click('#modeModern')         # back to modern for the remaining sections

        # ------------------------------------------------------------ D
        for _ in range(5):
            page.click('#btnNext', no_wait_after=True)
            time.sleep(0.35)
        st = wait_playing(240000, 'D')
        dbgD = ev("() => ({name: window.__state.playlist[window.__state.current].name,"
                  " pos: window.__state.player.positionSeconds,"
                  " rendering: window.__state.rendering})")
        check(st is not None and not dbgD['rendering'], 'D: rapid next during render settles', str(dbgD))

        # ------------------------------------------------------------ E
        page.evaluate("""() => {
          window.__dl = null;
          const orig = URL.createObjectURL.bind(URL);
          URL.createObjectURL = (b) => { window.__dl = b; return orig(b); };
        }""")

        # E1 full-track WAV (Length=Full track is the default)
        page.select_option('#expFormat', 'wav')
        page.click('#btnExport')
        info = page.evaluate("""async () => {
          const t0 = Date.now();
          while (!window.__dl && Date.now() - t0 < 90000) await new Promise(r => setTimeout(r, 500));
          if (!window.__dl) return {err: 'no download'};
          const ab = await window.__dl.arrayBuffer();
          const dv = new DataView(ab);
          if (dv.getUint32(0, false) !== 0x52494646) return {err: 'not RIFF'};
          const frames = (ab.byteLength - 44) / 4;
          window.__dl = null;
          return {dur: frames / 44100, want: window.__state.player.duration};
        }""")
        ok = 'err' not in info and abs(info.get('dur', -1) - info.get('want', -2)) < 1.0
        check(ok, 'E1: full-track WAV duration == track duration', str(info))

        # E2 first-N-seconds
        page.select_option('#expScope', 'first')
        page.fill('#expDur', '5')
        page.click('#btnExport')
        info2 = page.evaluate("""async () => {
          const t0 = Date.now();
          while (!window.__dl && Date.now() - t0 < 60000) await new Promise(r => setTimeout(r, 400));
          if (!window.__dl) return {err: 'no download'};
          const ab = await window.__dl.arrayBuffer();
          window.__dl = null;
          return {frames: (ab.byteLength - 44) / 4};
        }""")
        ok2 = 'err' not in info2 and abs(info2.get('frames', 0) / 44100 - 5) < 0.1
        check(ok2, 'E2: first-5s WAV', str(info2))

        # E3 MIDI
        page.select_option('#expFormat', 'mid')
        page.click('#btnExport')
        try:
            page.wait_for_function("() => /exported/.test(document.querySelector('#exportStatus').textContent)",
                                   timeout=30000)
            check(True, 'E3: MIDI export', ev("() => document.querySelector('#exportStatus').textContent"))
        except Exception as e:
            check(False, 'E3: MIDI export', str(e))

        # screenshot for the visual audit
        shots = HERE / 'shots'
        shots.mkdir(exist_ok=True)
        page.screenshot(path=str(shots / 'player-playing.png'), full_page=True)

        # ------------------------------------------------------------ F
        check(not errors, 'F: zero page errors', ' | '.join(errors[:5]))
        check(not console_errors, 'F: zero console errors', ' | '.join(console_errors[:5]))

        browser.close()

    httpd.shutdown()
    if demo_link.is_symlink():
        demo_link.unlink()

    print()
    if FAILURES:
        print(f'{len(FAILURES)} FAILURES: {FAILURES}')
        sys.exit(1)
    print('ALL browser E2E tests PASSED')


if __name__ == '__main__':
    main()
