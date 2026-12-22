#!/usr/bin/env python3
"""e2e_playwright.py — browser E2E regression suite (session-7 rewrite).

Drives the REAL page in headless Chromium via Playwright (trusted input events
=> real user activation; synthetic el.click() does not unlock the AudioContext
in headless Chrome — verified with agent-browser in session 6).

App shape (session 7): window.__state = {lib, currentId, mode, loop, player, …};
playlist = state.lib.currentPlaylist().items -> state.lib.files; controls
#plSelect/#plAdd/#plRename/#plDel, #btnLoop, #zoomIn/#zoomOut/#zoomFit.

Covers the session-7 user directives + prior regressions:
  A.  drop .KDT + .VAB -> EXACTLY ONE playlist track
  B.  seek indicator starts advancing within ~2 s of the play click
      (START_LEAD streaming design), golden durations (B2 83.0 / C 110.8 /
      T 96.2 / MAP302 17.03 s — byte-identical harness goldens)
  C.  seek / pause-freeze / resume / prev-seek on a completed render
  D.  track rename (dblclick inline editor) persists across reload
  E.  IndexedDB restore: tracks, names, playlist and last selection survive
      a page reload
  F.  sequential playback: next() to an UNCACHED track plays the NEW track
      (player reset) and the natural end auto-advances
  G.  rapid next() DURING a render (supersede) — settles, correct track
  H.  loop toggle (∞) mid-session: streaming loop keeps rendering/playing;
      loop-off returns to the finite render
  I.  lone MAP302.VAB drop -> ONE playing ambient track (game ambient path)
  J.  viz zoom while playing NEVER pauses playback
  K.  multi-playlist CRUD: create / rename (prompt dialog) / switch / delete,
      file records refcounted away with their playlist
  L.  no banned verbose strings in the DOM (session-7 copy cleanup)
  M.  zero page errors / console errors throughout

Usage:
  python3 tests/browser/e2e_playwright.py [port]        # self-serve (default 8901)
  python3 tests/browser/e2e_playwright.py --url URL     # external server
Env: KDT_POC_DIR    (default /home/z/my-project/PoC/input/SND)  B2/C/T pairs
     KDT_UPLOAD_DIR (default /home/z/my-project/upload)         MAP302.VAB
"""
import base64
import json
import functools
import http.server
import os
import pathlib
import socket
import sys
import threading
import time

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent                      # kdt-player/
POC = pathlib.Path(os.environ.get('KDT_POC_DIR', '/home/z/my-project/PoC/input/SND'))
UP = pathlib.Path(os.environ.get('KDT_UPLOAD_DIR', '/home/z/my-project/upload'))

# byte-identical harness goldens (tests/harness/golden/*_full.wav), seconds
GOLDEN = {'B2': 83.0, 'C': 110.8, 'T': 96.2, 'MAP302': 751170 / 44100}

# session-7 copy cleanup: these verbose strings must NOT appear in the DOM
BANNED_STRINGS = [
    'tickdiv',                                   # old trackMeta noise
    'KB VAB',
    'tracks ·',
    'channels play as authored',                 # old layer-panel essays
    'every channel at its authored volume',
    'no layer map',
    'Byte-identical PlayStation SPU emulation',  # old long tooltips
    'Same driver, modern float synthesis',
    'no console effects',
]

FAILURES = []


def check(cond, label, detail=''):
    if cond:
        print(f'PASS {label}' + (f' ({detail})' if detail else ''))
    else:
        print(f'FAIL {label}: {detail}')
        FAILURES.append(label)


def main():
    url = None
    port = 8901
    args = sys.argv[1:]
    if '--url' in args:
        url = args[args.index('--url') + 1]
    elif args:
        port = int(args[0])

    demo = {}
    for name in ('B2.KDT', 'B2.VAB', 'C.KDT', 'C.VAB', 'T.KDT', 'T.VAB'):
        p = POC / name
        if not p.exists():
            print(f'FAIL demo file missing: {p}')
            sys.exit(1)
        demo[name] = base64.b64encode(p.read_bytes()).decode()
    p = UP / 'MAP302.VAB'
    if not p.exists():
        print(f'FAIL demo file missing: {p}')
        sys.exit(1)
    demo['MAP302.VAB'] = base64.b64encode(p.read_bytes()).decode()

    httpd = None
    if url is None:
        if port == 0:
            s = socket.socket()
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
            s.close()
        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
        httpd = http.server.ThreadingHTTPServer(('127.0.0.1', port), handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        url = f'http://127.0.0.1:{port}/index.html'

    errors = []
    console_errors = []

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
        # demo files via add_init_script: re-installed on EVERY navigation, so
        # reload_fresh_db()/reload_keep_db() cannot wipe them (the old one-shot
        # page.evaluate died on the first reload and every drop after it threw)
        page.add_init_script(f"window.__demoFiles = {json.dumps(demo)};")
        page.goto(url)
        try:
            page.wait_for_function("() => window.__state && window.__state.lib", timeout=20000)
        except Exception:
            print('FATAL: the app did not boot (window.__state never appeared).')
            print('  page errors :', errors[:5])
            print('  console     :', console_errors[:8])
            browser.close()
            if httpd:
                httpd.shutdown()
            sys.exit(1)

        # demo files into the page — no server-side fixtures needed (injected
        # via add_init_script above; the evaluate here is only a no-op keepalive)
        def ev(expr):
            return page.evaluate(expr)

        def reload_fresh_db():
            """Wipe IndexedDB and reload -> a pristine app + fresh player
            (also exercises the IDB-open path on every boot)."""
            page.evaluate("""() => new Promise((res) => {
                const r = indexedDB.deleteDatabase('kdt-player');
                r.onsuccess = r.onerror = r.onblocked = () => res();
            })""")
            page.reload()
            page.wait_for_function("() => window.__state && window.__state.lib", timeout=20000)

        def reload_keep_db():
            page.reload()
            page.wait_for_function("() => window.__state && window.__state.lib", timeout=20000)

        def drop(files):
            """Drop files on the dropzone (real DragEvent, bubbles to the
            window handler — the ONE add path)."""
            page.evaluate("""async (files) => {
                const dt = new DataTransfer();
                for (const f of files) {
                    const b64 = window.__demoFiles[f];
                    const bin = atob(b64);
                    const u8 = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                    dt.items.add(new File([u8], f));
                }
                document.querySelector('#dropzone')
                    .dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt}));
                await new Promise(r => setTimeout(r, 500));
            }""", files)

        def audible():
            """Real signal flowing through the analyser (not just the clock):
            max frequency-bin magnitude and time-domain peak."""
            return page.evaluate("""() => {
                const an = window.__state.player && window.__state.player.analyser;
                if (!an) return null;
                const f = new Uint8Array(an.frequencyBinCount);
                an.getByteFrequencyData(f);
                const t = new Uint8Array(an.fftSize);
                an.getByteTimeDomainData(t);
                let fm = 0, tm = 0;
                for (const v of f) fm = Math.max(fm, v);
                for (const v of t) tm = Math.max(tm, Math.abs(v - 128));
                return { fm, tm };
            }""")

        def click_row(n):
            # TRUSTED click (CDP input): unlocks the AudioContext in headless
            # Chrome; synthetic dispatchEvent clicks do not.
            page.click(f'#playlist .track:nth-of-type({n})')

        def st(expr):
            return page.evaluate(expr)

        def track_names():
            return ev("""() => window.__state.lib.currentPlaylist().items
                .map(id => window.__state.lib.files.get(id).name)""")

        def wait_complete(timeout=150000):
            page.wait_for_function(
                "() => !window.__state.rendering && window.__state.player.complete",
                timeout=timeout)

        # fresh origin state for a deterministic run
        reload_fresh_db()

        # ------------------------------------------------------------ A
        drop(['B2.KDT', 'B2.VAB'])
        names = track_names()
        check(len(names) == 1 and names == ['B2'],
              'A: drop B2 pair -> exactly ONE track', f'names={names}')
        drop(['C.KDT', 'C.VAB', 'T.KDT', 'T.VAB'])
        check(len(track_names()) == 3, 'A: add C+T -> 3 tracks',
              f'names={track_names()}')

        # ------------------------------------------------------------ B
        t_click = time.time()
        click_row(1)
        try:
            page.wait_for_function(
                "() => window.__state.player.playing && window.__state.player.positionSeconds > 0.15",
                timeout=20000)
            lat = time.time() - t_click
            check(lat <= 2.0, 'B1: seek indicator advancing within ~2 s of the play click',
                  f'{lat:.2f}s')
        except Exception:
            check(False, 'B1: seek indicator advancing within ~2 s of the play click',
                  f"playing={ev('() => window.__state.player.playing')} after {time.time()-t_click:.1f}s")
        # poll: the analyser needs actual audio (B2's opening bars are quiet)
        aud = None
        for _ in range(20):
            aud = audible()
            if aud and aud['fm'] > 20 and aud['tm'] >= 4:
                break
            time.sleep(0.4)
        check(aud and aud['fm'] > 20 and aud['tm'] >= 4,
              'B1b: BGM is AUDIBLE (analyser signal, not just the clock)', str(aud))
        wait_complete()
        dur = ev("() => window.__state.player.duration")
        check(abs(dur - GOLDEN['B2']) < 0.5, 'B2: B2 full render == golden duration',
              f'{dur:.2f}s vs {GOLDEN["B2"]:.2f}s')

        # ------------------------------------------------------------ C
        page.evaluate("""() => {
            const s = document.querySelector('#seek');
            s.value = 500;
            s.dispatchEvent(new Event('input', {bubbles:true}));
        }""")
        try:
            page.wait_for_function(
                "() => Math.abs(window.__state.player.positionSeconds - window.__state.player.duration/2) < 1.5",
                timeout=15000)
            check(True, 'C1: seek to ~50%',
                  f"pos={ev('() => window.__state.player.positionSeconds.toFixed(1)')}")
        except Exception as e:
            check(False, 'C1: seek to ~50%', str(e)[:120])
        page.click('#btnPlay')
        page.wait_for_function("() => !window.__state.player.playing", timeout=10000)
        p1 = ev("() => window.__state.player.positionSeconds")
        time.sleep(1.2)
        p2 = ev("() => window.__state.player.positionSeconds")
        check(abs(p1 - p2) < 1e-6, 'C2: pause freezes position', f'{p1:.2f} -> {p2:.2f}')
        page.click('#btnPlay')
        page.wait_for_function("() => window.__state.player.playing", timeout=10000)
        time.sleep(1.2)
        p3 = ev("() => window.__state.player.positionSeconds")
        check(p3 > p2 + 0.2, 'C3: resume continues', f'{p2:.2f} -> {p3:.2f}')
        page.click('#btnPrev')                       # pos>3 -> seek(0)
        time.sleep(0.8)
        check(ev("() => window.__state.player.positionSeconds") < 1.5,
              'C4: prev at pos>3 seeks back to 0',
              f"{ev('() => window.__state.player.positionSeconds.toFixed(2)')}")


        # ------------------------------------------------------------ D+E
        # rename path 1: TRUSTED dblclick on the name (works now that state
        # changes never rebuild the row — a rebuild between the two presses
        # suppresses Chromium's dblclick dispatch; see updateRowClasses)
        page.dblclick('#playlist .track:nth-of-type(1) .tname')
        ok_input = ev("() => !!document.querySelector('#playlist input.renaming')")
        page.fill('#playlist input.renaming', 'Beta Two')
        page.press('#playlist input.renaming', 'Enter')
        time.sleep(0.8)
        renamed = ev("() => window.__state.lib.files.get(window.__state.currentId).name")
        check(ok_input and renamed == 'Beta Two', 'D1: dblclick rename commits',
              f'input={ok_input} name={renamed!r}')
        # rename path 2: the ✎ button (discoverable alternative)
        page.click('#playlist .track:nth-of-type(1) .tren')
        ok_input2 = ev("() => !!document.querySelector('#playlist input.renaming')")
        page.fill('#playlist input.renaming', 'B2 Renamed')
        page.press('#playlist input.renaming', 'Enter')
        time.sleep(0.8)
        renamed2 = ev("() => window.__state.lib.files.get(window.__state.currentId).name")
        check(ok_input2 and renamed2 == 'B2 Renamed', 'D2: ✎-button rename commits',
              f'input={ok_input2} name={renamed2!r}')
        # rename cancel: Escape leaves the name untouched
        page.dblclick('#playlist .track:nth-of-type(1) .tname')
        page.press('#playlist input.renaming', 'Escape')
        time.sleep(0.3)
        still = ev("() => window.__state.lib.files.get(window.__state.currentId).name")
        check(still == 'B2 Renamed' and not ev("() => !!document.querySelector('#playlist input.renaming')"),
              'D3: Escape cancels the rename', f'name={still!r}')
        # reorder via the GRIP (draggable rows suppressed dblclick; the grip is
        # the drag source now) — drag row 1 (B2 Renamed) onto row 3 (T)
        before = track_names()
        page.drag_and_drop('#playlist .track:nth-of-type(1) .grip',
                           '#playlist .track:nth-of-type(3)', target_position={'x': 40, 'y': 8})
        time.sleep(0.6)
        after = track_names()
        check(before[0] == 'B2 Renamed' and after == [before[1], before[2], before[0]],
              'D4: grip drag reorders the playlist', f'{before} -> {after}')
        # reload -> IndexedDB restore
        reload_keep_db()
        after = ev("""() => ({
            names: window.__state.lib.currentPlaylist().items
                .map(id => window.__state.lib.files.get(id).name),
            sel: window.__state.lib.files.get(window.__state.currentId).name,
            title: document.querySelector('#trackTitle').textContent,
            pls: window.__state.lib.playlists.length})""")
        check(after['names'] == ['C', 'T', 'B2 Renamed'],
              'E1: IndexedDB restore — tracks + renamed name + reorder persist', str(after['names']))
        check(after['sel'] == 'B2 Renamed' and after['title'] == 'B2 Renamed',
              'E2: last selection restored', f"sel={after['sel']!r} title={after['title']!r}")

        # ------------------------------------------------------------ F
        # fresh player after the reload: C plays clean; next() must RESET the
        # player (no concatenation) and the natural end must auto-advance.
        # Playlist order after D4's reorder: [C, T, B2 Renamed] — row 1 = C.
        click_row(1)
        wait_complete()
        dur_c = ev("() => window.__state.player.duration")
        check(abs(dur_c - GOLDEN['C']) < 0.5, 'F1: C render == golden duration',
              f'{dur_c:.2f}s vs {GOLDEN["C"]:.2f}s')
        page.click('#btnNext')
        wait_complete()
        dur_t = ev("() => window.__state.player.duration")
        track_t = ev("() => window.__state.lib.files.get(window.__state.currentId).name")
        check(track_t == 'T' and abs(dur_t - GOLDEN['T']) < 0.5,
              'F2: next() to UNCACHED track plays the NEW track (player reset)',
              f'track={track_t} duration={dur_t:.2f}s (want ~{GOLDEN["T"]:.2f}s; '
              f'{dur_c + GOLDEN["T"]:.1f}s == concatenation = bug)')
        # click on the CURRENT row toggles pause (no rebuild, no restart)
        pos_a = ev("() => window.__state.player.positionSeconds")
        click_row(2)
        page.wait_for_function("() => !window.__state.player.playing", timeout=10000)
        click_row(2)
        page.wait_for_function("() => window.__state.player.playing", timeout=10000)
        pos_b = ev("() => window.__state.player.positionSeconds")
        check(pos_b >= pos_a - 0.1, 'F2b: clicking the current row toggles play/pause',
              f'pos {pos_a:.2f} -> {pos_b:.2f} (restart-to-0 = bug)')
        # natural end auto-advance: seek near the end and wait for the
        # selection to move to the NEXT track (polling playing==false is racy —
        # the pause window during the next track's render lead is ~300 ms)
        cur0 = ev("() => window.__state.currentId")
        page.evaluate("() => window.__state.player.seek(window.__state.player.duration - 1.5)")
        if not ev("() => window.__state.player.playing"):
            page.click('#btnPlay')
        try:
            page.wait_for_function(f"() => window.__state.currentId !== {json.dumps(cur0)}",
                                   timeout=15000)
            page.wait_for_function("() => window.__state.player.playing", timeout=30000)
            adv = ev("() => window.__state.lib.files.get(window.__state.currentId).name")
            check(True, 'F3: natural end auto-advances', f'advanced to {adv!r}')
        except Exception as e:
            check(False, 'F3: natural end auto-advances', str(e)[:120])

        # ------------------------------------------------------------ G
        for _ in range(5):
            page.click('#btnNext', no_wait_after=True)
            time.sleep(0.35)
        try:
            page.wait_for_function(
                "() => window.__state.player.playing && !window.__state.rendering", timeout=240000)
            g = ev("() => ({name: window.__state.lib.files.get(window.__state.currentId).name,"
                   " dur: window.__state.player.duration, pos: window.__state.player.positionSeconds})")
            # C4: assert the settled outcome — a track IS playing, it is one of
            # the playlist's, and its duration matches a known golden
            durs = [GOLDEN['B2'], GOLDEN['C'], GOLDEN['T']]
            check(g['pos'] > 0 and g['dur'] > 0 and any(abs(g['dur'] - d) < 0.5 for d in durs),
                  'G1: rapid next during render settles on a valid playing track', str(g))
        except Exception as e:
            check(False, 'G1: rapid next during render settles', str(e)[:120])

        # ------------------------------------------------------------ H
        reload_fresh_db()                      # fresh player for the loop case
        drop(['B2.KDT', 'B2.VAB'])
        page.click('#btnLoop')
        check(ev("() => window.__state.loop") is True and
              ev("() => document.querySelector('#btnLoop').getAttribute('aria-pressed')") == 'true',
              'H1: loop toggle ON (aria-pressed)')
        click_row(1)
        page.wait_for_function("() => window.__state.player.playing", timeout=20000)
        time.sleep(2.5)
        h = ev("() => ({pos: window.__state.player.positionSeconds,"
               " frontier: window.__state.frontier / 44100,"
               " total: document.querySelector('#timeTotal').textContent,"
               " rendering: window.__state.rendering})")
        check(h['pos'] > 1.0 and h['frontier'] > h['pos'] and h['rendering'],
              'H2: loop ON streams — playing + render-ahead', str(h))
        check(h['total'] == '∞', 'H2b: loop ON shows ∞ as the total', repr(h['total']))
        pos_before = h['pos']
        page.click('#btnLoop')                 # loop OFF mid-play
        ok_kept = True
        for _ in range(3):
            time.sleep(0.7)
            if not ev("() => window.__state.player.playing"):
                ok_kept = False
        check(ok_kept and ev("() => window.__state.player.positionSeconds") > pos_before,
              'H3: loop OFF mid-play keeps playing',
              f"pos {pos_before:.1f} -> {ev('() => window.__state.player.positionSeconds'):.1f}")
        try:
            page.wait_for_function("() => window.__state.player.complete", timeout=180000)
            dur_h = ev("() => window.__state.player.duration")
            check(abs(dur_h - GOLDEN['B2']) < 0.5, 'H4: loop OFF returns to the finite render',
                  f'duration={dur_h:.1f}s (want ~{GOLDEN["B2"]:.1f}s)')
        except Exception as e:
            check(False, 'H4: loop OFF returns to the finite render', str(e)[:120])

        # ------------------------------------------------------------ I
        reload_fresh_db()                      # fresh player for the ambient case
        drop(['MAP302.VAB'])
        amb = ev("""() => {
            const pl = window.__state.lib.currentPlaylist();
            const f = window.__state.lib.files.get(pl.items[0]);
            return {n: pl.items.length, name: f.name, kind: f.kind,
                    meta: document.querySelector('#trackMeta').textContent,
                    layers: getComputedStyle(document.querySelector('#layersWrap')).display};
        }""")
        check(amb['n'] == 1 and amb['kind'] == 'ambient' and amb['name'] == 'MAP302',
              'I1: lone MAP302.VAB drop -> ONE ambient track', str(amb))
        check(amb['layers'] == 'none', 'I2: ambient track hides the layer panel',
              f"layers display={amb['layers']}")
        click_row(1)
        page.wait_for_function("() => window.__state.player.playing", timeout=20000)
        time.sleep(1.5)
        i_pos = ev("() => window.__state.player.positionSeconds")
        wait_complete()
        i_dur = ev("() => window.__state.player.duration")
        check(i_pos > 0.8 and abs(i_dur - GOLDEN['MAP302']) < 0.5,
              'I3: ambient renders/plays to the golden length',
              f'pos={i_pos:.2f}s dur={i_dur:.2f}s vs {GOLDEN["MAP302"]:.2f}s')
        page.evaluate("() => window.__state.player.seek(window.__state.player.duration - 1.5)")
        if not ev("() => window.__state.player.playing"):
            page.click('#btnPlay')
        ended = None
        deadline = time.time() + 12
        while time.time() < deadline:
            s = ev("() => ({playing: window.__state.player.playing,"
                   " pos: window.__state.player.positionSeconds,"
                   " dur: window.__state.player.duration})")
            if not s['playing'] and s['pos'] >= s['dur'] - 0.1:
                ended = s
                break
            time.sleep(0.4)
        check(ended is not None, 'I4: ambient natural end fires', str(ended))

        # ------------------------------------------------------------ J
        # replay the ambient track and zoom while it plays
        page.click('#btnPlay')
        page.wait_for_function("() => window.__state.player.playing", timeout=10000)
        z0 = ev("() => window.__state.player.positionSeconds")
        never = True
        for action in ('#zoomIn', '#zoomIn', '#zoomOut', '#zoomFit'):
            page.click(action)
            time.sleep(0.25)
            if not ev("() => window.__state.player.playing"):
                never = False
        page.hover('#vizRoll')
        page.mouse.wheel(0, -300)
        page.mouse.wheel(0, 300)
        time.sleep(0.4)
        if not ev("() => window.__state.player.playing"):
            never = False
        z1 = ev("() => window.__state.player.positionSeconds")
        check(never and z1 > z0 + 0.5, 'J: zoom while playing never pauses',
              f'playing throughout={never} pos {z0:.2f} -> {z1:.2f}')

        # ------------------------------------------------------------ K
        # K0: switch playlists DURING active playback — playback must stop
        n_pl = ev("() => window.__state.lib.playlists.length")
        if not ev("() => window.__state.player.playing"):
            page.click('#btnPlay')
        page.wait_for_function("() => window.__state.player.playing", timeout=10000)
        page.click('#plAdd')                   # creates + switches -> stops playback
        time.sleep(0.5)
        k0 = ev("() => window.__state.player.playing")
        check(not k0, 'K0: playlist switch during playback stops playback', f'playing={k0}')
        # remove the extra playlist to restore the K1 baseline (playback is
        # already stopped by the switch — no pause needed)
        page.click('#plDel')
        time.sleep(0.5)
        page.click('#plAdd')
        time.sleep(0.5)
        pls = ev("() => window.__state.lib.playlists.map(p => p.name)")
        sel_txt = ev("() => document.querySelector('#plSelect').selectedOptions[0].textContent")
        check(len(pls) == n_pl + 1 and pls[-1] == f'Playlist {n_pl + 1}' and sel_txt == pls[-1],
              'K1: create playlist AND switch to it', f'{pls} selected={sel_txt!r}')
        # rename via prompt() — handled through the dialog event (renames the
        # CURRENT playlist = the just-created one)
        page.once('dialog', lambda d: d.accept('My List'))
        page.click('#plRename')
        time.sleep(0.6)
        sel_txt = ev("() => document.querySelector('#plSelect').selectedOptions[0].textContent")
        check(sel_txt == 'My List', 'K2: rename playlist via prompt()', f'selected={sel_txt!r}')
        # give My List its own file record (drop MAP302 again while it is current)
        drop(['MAP302.VAB'])
        time.sleep(0.5)
        my_list_n = ev("() => window.__state.lib.currentPlaylist().items.length")
        check(my_list_n == 1, 'K2b: drop into the current playlist', f'n={my_list_n}')
        # switch to Playlist 1 (has the original tracks), verify intact + stopped
        page.select_option('#plSelect', label='Playlist 1')
        time.sleep(0.5)
        k1 = ev("() => ({n: window.__state.lib.currentPlaylist().items.length,"
                " playing: window.__state.player.playing})")
        check(k1['n'] == 1 and not k1['playing'],
              'K3: switch playlist shows its tracks and stops playback', str(k1))
        # back to the renamed one, delete it -> its file record goes away
        page.select_option('#plSelect', label='My List')
        time.sleep(0.4)
        n_files = ev("() => window.__state.lib.files.size")
        page.click('#plDel')
        time.sleep(0.8)
        k2 = ev("() => ({pls: window.__state.lib.playlists.map(p => p.name),"
                " files: window.__state.lib.files.size,"
                " sel: document.querySelector('#plSelect').selectedOptions[0].textContent})")
        check(k2['pls'] == ['Playlist 1'] and k2['files'] == n_files - 1,
              'K4: delete playlist refcounts its file away', str(k2))

        # ------------------------------------------------------------ C5
        # pending-seek beyond the render frontier: with loop ON the gate keeps
        # the frontier ~1.5 s ahead of the playhead, so keyboard seeks (+5 s
        # each) quickly outrun it -> pendingSeek + 'buffering…' -> the gate
        # races to the target and playback resumes there
        reload_fresh_db()
        drop(['C.KDT', 'C.VAB'])
        page.click('#btnLoop')
        page.evaluate("() => document.activeElement && document.activeElement.blur()")
        click_row(1)
        page.wait_for_function("() => window.__state.player.playing", timeout=20000)
        page.wait_for_function("() => window.__state.player.positionSeconds > 2", timeout=15000)
        pos0 = ev("() => window.__state.player.positionSeconds")
        saw_pending = False
        for _ in range(6):
            page.keyboard.press('ArrowRight')
            saw_pending = saw_pending or ev("() => window.__state.pendingSeek != null")
            time.sleep(0.1)
        try:
            page.wait_for_function(
                "() => window.__state.pendingSeek == null && window.__state.player.playing",
                timeout=30000)
            pos1 = ev("() => window.__state.player.positionSeconds")
            # stacked rapid seeks overwrite pendingSeek (t = pos+5 at each
            # press), so the final landing point is pos0+5..pos0+30 — require a
            # jump well beyond the gate's 1.5 s window
            check(saw_pending and pos1 > pos0 + 8,
                  'C5: seek beyond frontier buffers then resumes at the target',
                  f'sawPending={saw_pending} pos {pos0:.1f} -> {pos1:.1f}')
        except Exception as e:
            check(False, 'C5: seek beyond frontier buffers then resumes at the target',
                  f'sawPending={saw_pending} err={str(e)[:80]}')
        page.click('#btnLoop')   # loop off; let the finite render settle

        # ------------------------------------------------------------ L
        dom = ev("""() => {
            const bad = [];
            const txt = document.body.innerText || '';
            for (const s of %s) if (txt.includes(s)) bad.push('innerText:' + s);
            for (const el of document.querySelectorAll('[title],[aria-label],[placeholder]')) {
                for (const a of ['title', 'aria-label', 'placeholder']) {
                    const v = el.getAttribute(a);
                    if (!v) continue;
                    for (const s of %s) if (v.includes(s)) bad.push(a + ':' + s);
                }
                const t = el.getAttribute('title');
                if (t && t.length > 24) bad.push('long title (' + t.length + '): ' + t);
            }
            return bad;
        }""" % (repr(BANNED_STRINGS).replace("'", '"'), repr(BANNED_STRINGS).replace("'", '"')))
        check(not dom, 'L: no banned verbose strings in the DOM', '; '.join(dom[:6]))

        # screenshot for the visual audit
        shots = HERE / 'shots'
        shots.mkdir(exist_ok=True)
        page.screenshot(path=str(shots / 'player-playing.png'), full_page=True)

        # ------------------------------------------------------------ M
        check(not errors, 'M1: zero page errors', ' | '.join(errors[:5]))
        check(not console_errors, 'M2: zero console errors', ' | '.join(console_errors[:5]))

        browser.close()

    if httpd:
        httpd.shutdown()

    print()
    total = len(FAILURES)
    if FAILURES:
        print(f'{total} FAILURES: {FAILURES}')
        sys.exit(1)
    print('ALL browser E2E tests PASSED')


if __name__ == '__main__':
    main()
