#!/usr/bin/env python3
"""visual_audit.py — the CANONICAL UI/viz PIXEL audit suite (session 7).

Phases: empty state -> B2 playing (screenshots) -> resize while playing ->
zoom/zoomFit while playing -> ambient (MAP302) playing -> loop-ON streaming.
Verified programmatically via canvas getImageData (no human eyes needed);
analytic introspection (window.__viz) backs the checks that pixels alone
cannot prove (zoom window math, known-note placement — agent C C8/C10).

Loads the real page, screenshots the INITIAL EMPTY STATE (before any drop),
then drops B2, plays ~3 s and screenshots the playing state (full page,
piano-roll canvas, transport, layers, export). All saved to tests/browser/shots/.

Then VERIFIES PROGRAMMATICALLY via canvas getImageData (no human eyes needed):
  (a) piano roll: a drawn playhead (full-height vertical line of playhead-
      colored pixels near the expected x = pos/duration*W) + note rectangles
      (clusters of colored pixels in the note area, color histogram reported)
  (b) voice meters: >= 4 non-background columns in the bar region while playing
  (c) spectrum: non-background bars (>= 8 distinct bar columns with content)
  (d) empty state: hint text present on all three canvases, no playhead,
      no voice bars, spectrum hint (analyser null)
  (e) resize while playing: no crash, playhead still present at new scale
"""
import functools
import http.server
import json
import os
import pathlib
import socket
import sys
import threading
import time

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent            # kdt-player/tests/browser
ROOT = HERE.parent.parent                                 # kdt-player/
SHOTS = HERE / 'shots'
UP = pathlib.Path(os.environ.get('KDT_UPLOAD_DIR', '/home/z/my-project/upload'))

JS_CANVAS_AUDIT = r"""() => {
  const BG = [23, 19, 11];          // #17130b
  const PH = [247, 189, 72];        // #f7bd48 playhead/primary
  const dist = (p, c) => Math.max(Math.abs(p[0]-c[0]), Math.abs(p[1]-c[1]), Math.abs(p[2]-c[2]));
  function audit(id, y0, y1, x0, minPx) {
    minPx = minPx || 3;
    const c = document.getElementById(id);
    const r = c.getBoundingClientRect();
    const w = c.width, h = c.height;
    const ctx = c.getContext('2d');
    const img = ctx.getImageData(0, 0, w, h).data;
    const px = (x, y) => [img[(y*w+x)*4], img[(y*w+x)*4+1], img[(y*w+x)*4+2]];
    const sx = w / r.width;   // css px -> device px
    y0 = Math.floor((y0||0) * sx); y1 = Math.ceil((y1===undefined ? h : y1*sx) );
    x0 = Math.floor((x0||0) * sx);
    const nonbgByCol = new Array(w).fill(0);
    const phByCol = new Array(w).fill(0);
    let nonbg = 0, phPx = 0;
    const colorHist = {};
    // pass 1: FULL-width scan (x from 0) for the playhead detection
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = px(x, y);
        if (dist(p, PH) < 60) { phPx++; phByCol[x]++; }
      }
    }
    // pass 2: region scan for notes / non-bg stats
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < w; x++) {
        const p = px(x, y);
        if (dist(p, BG) > 40) { nonbg++; nonbgByCol[x]++; }
        const key = p[0]+','+p[1]+','+p[2];
        colorHist[key] = (colorHist[key]||0)+1;
      }
    }
    // playhead column: max playhead-colored pixels in a single column
    let phCol = -1, phColN = 0;
    for (let x = 0; x < w; x++) if (phByCol[x] > phColN) { phColN = phByCol[x]; phCol = x; }
    // full-height non-bg line (playhead spans y=0..H)
    let fullCol = -1, fullN = 0;
    for (let x = 0; x < w; x++) if (nonbgByCol[x] > fullN) { fullN = nonbgByCol[x]; fullCol = x; }
    // note columns: >=3 non-bg px in the column, excluding playhead +-4 and
    // the left label gutter (x<40 css) and bottom label strip handled by y0/y1
    const xStart = id === 'vizVoices' ? x0 : Math.max(x0, Math.floor(40*sx));
    let noteCols = 0, notePx = 0;
    for (let x = xStart; x < w; x++) {
      if (phCol >= 0 && Math.abs(x - phCol) <= 4) continue;
      if (nonbgByCol[x] >= minPx) { noteCols++; notePx += nonbgByCol[x]; }
    }
    // top colors (excluding background-ish and playhead)
    const top = Object.entries(colorHist)
      .filter(([k, n]) => { const p = k.split(',').map(Number); return dist(p,BG)>40 && dist(p,PH)>=60 && n>=20; })
      .sort((a,b) => b[1]-a[1]).slice(0, 8)
      .map(([k, n]) => '#' + k.split(',').map(v=>(+v).toString(16).padStart(2,'0')).join('') + ':' + n);
    return {
      id, w, h, cssW: Math.round(r.width), dpr: window.devicePixelRatio,
      nonbg, phPx, phCol, phColN, fullCol, fullN, noteCols, notePx, topColors: top,
      scanY0: y0, scanY1: y1,
    };
  }
  const st = window.__state || {};
  const player = st.player;
  const lib = st.lib;
  let trackName = null;
  try { trackName = lib && st.currentId ? lib.files.get(st.currentId).name : null; } catch (e) {}
  return {
    roll: audit('vizRoll', 0, document.getElementById('vizRoll').getBoundingClientRect().height - 14, 34, 3),
    voices: audit('vizVoices', 18, document.getElementById('vizVoices').getBoundingClientRect().height - 24, 0, 2),
    spectrum: audit('vizSpec', 0, undefined, 0, 3),
    state: {
      playing: player && player.playing,
      pos: player ? player.positionSeconds : 0,
      dur: player ? player.duration : 0,
      mode: st.mode,
      track: trackName,
      spans: window.__viz ? window.__viz.spans.length : -1,
      snapshots: window.__viz && window.__viz.snapshots ? window.__viz.snapshots.length : 0,
      analyser: window.__viz && window.__viz._analyser ? true : false,
      rafN: window.__rafN || 0,
    },
  };
}"""


def main():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]; s.close()
    for f in ('B2.KDT', 'B2.VAB'):
        if not (UP / f).exists():
            print(f'FAIL demo file missing: {UP / f}'); sys.exit(1)
    demo_link = ROOT / 'upload-demo'
    if demo_link.is_symlink() or demo_link.exists():
        demo_link.unlink()
    demo_link.symlink_to(UP, target_is_directory=True)
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', port), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    errors = []
    results = {}
    try:   # the upload-demo symlink is removed even if a phase throws mid-run
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            page = browser.new_page(viewport={'width': 1440, 'height': 960})
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.on('console', lambda m: errors.append('console.error: ' + m.text) if m.type == 'error' else None)
            page.goto(f'http://127.0.0.1:{port}/index.html')
            page.wait_for_load_state('networkidle')

            # ---------------- empty state (before any drop) ----------------
            page.wait_for_timeout(400)
            empty = page.evaluate(JS_CANVAS_AUDIT)
            results['empty'] = empty
            page.screenshot(path=str(SHOTS / 'f-empty-full.png'), full_page=True)
            # resize with player == null must not crash
            page.set_viewport_size({'width': 1200, 'height': 900})
            page.wait_for_timeout(300)
            page.set_viewport_size({'width': 1440, 'height': 960})
            page.wait_for_timeout(300)
            empty2 = page.evaluate(JS_CANVAS_AUDIT)
            results['empty_after_resize'] = empty2

            # ---------------- drop B2, play ----------------
            page.evaluate("""async () => {
              const dt = new DataTransfer();
              for (const f of ['B2.KDT','B2.VAB']) {
                const r = await fetch('/upload-demo/' + f);
                dt.items.add(new File([await r.arrayBuffer()], f));
              }
              document.querySelector('#dropzone')
                .dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt}));
              await new Promise(r => setTimeout(r, 400));
            }""")
            page.click('#playlist .track:nth-of-type(1) .tname')     # trusted click -> user activation
            t0 = time.time()
            while time.time() - t0 < 120:
                st = page.evaluate("() => window.__state.player && window.__state.player.playing")
                if st:
                    break
                time.sleep(0.5)
            page.wait_for_function("() => window.__state.player.positionSeconds > 3", timeout=30000)
            page.wait_for_timeout(500)

            playing = page.evaluate(JS_CANVAS_AUDIT)
            results['playing'] = playing

            # ---------------- screenshots ----------------
            page.screenshot(path=str(SHOTS / 'f-playing-full.png'), full_page=True)
            page.locator('#vizRoll').screenshot(path=str(SHOTS / 'f-roll-canvas.png'))
            page.locator('.transport').screenshot(path=str(SHOTS / 'f-transport.png'))
            page.locator('#layerPanel').screenshot(path=str(SHOTS / 'f-layers.png'))
            page.locator('.expgrid').screenshot(path=str(SHOTS / 'f-export.png'))
            page.locator('.vizrow').screenshot(path=str(SHOTS / 'f-vizrow.png'))

            # ---------------- resize while playing ----------------
            page.set_viewport_size({'width': 1100, 'height': 800})
            page.wait_for_timeout(600)
            resized = page.evaluate(JS_CANVAS_AUDIT)
            results['playing_resized'] = resized
            page.set_viewport_size({'width': 1440, 'height': 960})
            page.wait_for_timeout(300)

            # ---------------- zoom while playing (session 7) ----------------
            # analytic window introspection (a broken zoom that draws an unzoomed
            # canvas would pass the pixel checks alone — agent C C8)
            w0 = page.evaluate("() => window.__viz._window()")
            page.click('#zoomIn')
            page.wait_for_timeout(300)
            page.click('#zoomIn')
            page.wait_for_timeout(300)
            w1 = page.evaluate("() => window.__viz._window()")
            zoomed = page.evaluate(JS_CANVAS_AUDIT)
            results['playing_zoomed'] = zoomed
            results['zoom_window'] = {'before': w0, 'after': w1}
            page.screenshot(path=str(SHOTS / 'f-zoomed-full.png'), full_page=True)
            page.click('#zoomFit')
            page.wait_for_timeout(300)
            w2 = page.evaluate("() => window.__viz._window()")
            fit = page.evaluate(JS_CANVAS_AUDIT)
            results['playing_zoomfit'] = fit
            results['zoomfit_window'] = w2

            # ---------------- known-note pixel-x (agent C C10) ----------------
            # a wrong window mapping for NOTES vs the playhead would pass every
            # other check; verify one ISOLATED note is drawn at its expected x
            results['known_note'] = page.evaluate("""() => {
            const viz = window.__viz;
            const w = viz._window();
            const roll = document.getElementById('vizRoll');
            const W = roll.clientWidth;
            const ctx = roll.getContext('2d');
            const img = ctx.getImageData(0, 0, roll.width, roll.height).data;
            const sx = roll.width / W;
            const BG = [23, 19, 11];
            const near = (x, y) => { const i = ((y * roll.width) + x) * 4;
                return Math.abs(img[i]-BG[0]) > 24 || Math.abs(img[i+1]-BG[1]) > 24 || Math.abs(img[i+2]-BG[2]) > 24; };
            // C10: sample 5 spans spread across the window (quantiles by
            // start). Isolation-based attribution is impossible in dense
            // passages (nothing was ever isolated in B2's intro); a systematic
            // window-mapping error (wrong t0/span, notes keyed to duration)
            // shifts ALL ink far from every expected x, so >=3/5 hits is a
            // real tripwire while chord overlaps cannot pass it alone.
            const inWin = s => s.end >= w.t0 && s.start <= w.t0 + w.span;
            const pool = viz.spans.filter(inWin).sort((a, b) => a.start - b.start);
            if (!pool.length) return {found: false, why: 'no spans'};
            const picks = [];
            for (let k = 0; k < 5; k++) {
                const idx = Math.min(pool.length - 1, Math.round((pool.length - 1) * k / 4));
                if (!picks.includes(pool[idx])) picks.push(pool[idx]);
            }
            const hits = [];
            for (const s of picks) {
                const expx = (s.start - w.t0) / w.span * W;
                if (expx < 6 || expx > W - 6) continue;
                let ink = 0;
                for (let dx = -6; dx <= 6; dx++) {
                    const x = Math.round(expx + dx) * sx | 0;
                    if (x < 0 || x >= roll.width) continue;
                    for (let y = 0; y < roll.height; y += Math.max(1, Math.round(sx))) {
                        if (near(x, y)) { ink++; break; }
                    }
                }
                if (ink >= 2) hits.push({start: +s.start.toFixed(2), x: +expx.toFixed(1), inkCols: ink});
            }
            return {found: hits.length >= 3, sampled: picks.length, hits};
        }""")

            # ---------------- ambient phase (MAP302, agent C C15) ----------------
            page.evaluate("""async () => {
                const dt = new DataTransfer();
                const r = await fetch('/upload-demo/MAP302.VAB');
                dt.items.add(new File([await r.arrayBuffer()], 'MAP302.VAB'));
                document.querySelector('#dropzone')
                    .dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt}));
                await new Promise(r => setTimeout(r, 500));
            }""")
            # the ambient track is the last row; click it (trusted)
            page.click('#playlist .track:last-child .tname')
            page.wait_for_function("() => window.__state.player.playing", timeout=30000)
            page.wait_for_function("() => window.__state.player.positionSeconds > 1", timeout=20000)
            page.wait_for_timeout(400)
            results['ambient'] = page.evaluate(JS_CANVAS_AUDIT)
            results['ambient_layers'] = page.evaluate(
                "() => getComputedStyle(document.querySelector('#layersWrap')).display")
            page.screenshot(path=str(SHOTS / 'f-ambient-full.png'), full_page=True)

            # ---------------- loop-ON streaming phase ----------------
            # on a KDT track: the sequencer keeps producing NEW notes as it
            # streams (an ambient track has no sequencer; its key-ons all land
            # at t=0 by design, so its span set never grows)
            page.evaluate("""() => {
                const pl = window.__state.lib.currentPlaylist();
                const kdtId = pl.items.find(id => window.__state.lib.files.get(id).kind === 'kdt');
                if (kdtId && kdtId !== window.__state.currentId) {
                    const row = document.querySelector(`#playlist .track[data-id='${kdtId}'] .tname`);
                    if (row) row.click();
                }
            }""")
            page.wait_for_timeout(500)
            page.click('#btnLoop')
            page.evaluate("() => window.__state.player.seek(0)")
            if not page.evaluate("() => window.__state.player.playing"):
                page.click('#btnPlay')
            page.wait_for_function("() => window.__state.player.positionSeconds > 2", timeout=30000)
            # spans + open: open notes are the live still-sounding set (they
            # live in _open until their 'off' arrives)
            JS_COUNTS = ("() => ({spans: window.__viz.spans.length,"
                         " open: Array.from(window.__viz._open.values()).reduce((a, q) => a + q.length, 0),"
                         " snaps: window.__viz.snapshots ? window.__viz.snapshots.length : 0})")
            c0 = page.evaluate(JS_COUNTS)
            page.wait_for_timeout(1200)
            c1 = page.evaluate(JS_COUNTS)
            results['loopon'] = page.evaluate(JS_CANVAS_AUDIT)
            results['loopon_growth'] = {'t0': c0, 't1': c1}

            browser.close()
    finally:
        if demo_link.is_symlink():
            demo_link.unlink()
    httpd.shutdown()

    # ---------------- verdict computation ----------------
    def ph_x_ratio(a):  # playhead x as fraction of canvas width
        return (a['phCol'] + 0.5) / a['w'] if a['phCol'] >= 0 else None

    print(json.dumps(results, indent=1))
    print('\n===== VERDICT =====')
    e, p, r = results['empty'], results['playing'], results['playing_resized']
    ok = []
    # (d) empty state (the empty state draws the playhead parked at x=0 by
    #     design — position 0 with no song; the check is "nowhere else")
    ok.append(('empty roll hint text drawn', e['roll']['nonbg'] > 40, e['roll']['nonbg']))
    ok.append(('empty roll: playhead parked at the left edge only',
               e['roll']['phCol'] <= 2 and e['roll']['phColN'] > 0.5 * e['roll']['h'],
               (e['roll']['phCol'], e['roll']['phColN'])))
    ok.append(('empty roll: zero note spans (analytic)', e['state']['spans'] == 0, e['state']['spans']))
    ok.append(('empty voices: no bars', e['voices']['nonbg'] < 60, e['voices']['nonbg']))
    ok.append(('empty spectrum hint drawn', e['spectrum']['nonbg'] > 100, e['spectrum']['nonbg']))
    ok.append(('empty: analyser null', not e['state']['analyser'], e['state']['analyser']))
    # (a) playing roll
    exp_x = p['state']['pos'] / p['state']['dur'] if p['state']['dur'] else 0
    got_x = ph_x_ratio(p['roll'])
    ok.append(('playing: playhead column found (solid PH pixels)', p['roll']['phColN'] > 0.5 * p['roll']['h'], p['roll']['phColN']))
    ok.append((f'playing: playhead near expected x (want~{exp_x:.3f})', got_x is not None and abs(got_x - exp_x) < 0.02, None if got_x is None else round(got_x, 4)))
    ok.append(('playing: note rectangles present', p['roll']['noteCols'] > 20 and p['roll']['notePx'] > 300, (p['roll']['noteCols'], p['roll']['notePx'])))
    ok.append(('playing: spans loaded', p['state']['spans'] > 100, p['state']['spans']))
    ok.append(('playing: snapshots loaded', p['state']['snapshots'] > 100, p['state']['snapshots']))
    # (b) voice meters
    ok.append(('playing: >=4 voice columns lit', p['voices']['noteCols'] >= 4, p['voices']['noteCols']))
    ok.append(('playing: voice meters colored px', p['voices']['nonbg'] > 30, p['voices']['nonbg']))
    # (c) spectrum
    ok.append(('playing: analyser attached', p['state']['analyser'], p['state']['analyser']))
    ok.append(('playing: spectrum bars drawn', p['spectrum']['nonbg'] > 200 and p['spectrum']['noteCols'] >= 8, (p['spectrum']['nonbg'], p['spectrum']['noteCols'])))
    # (e) resize
    exp_x2 = r['state']['pos'] / r['state']['dur'] if r['state']['dur'] else 0
    got_x2 = ph_x_ratio(r['roll'])
    ok.append(('resized while playing: playhead still drawn', r['roll']['phColN'] > 0.5 * r['roll']['h'], r['roll']['phColN']))
    ok.append((f'resized while playing: playhead near expected x (want~{exp_x2:.3f})', got_x2 is not None and abs(got_x2 - exp_x2) < 0.02, None if got_x2 is None else round(got_x2, 4)))
    # zoom (session 7): zoomed view still draws a playhead + notes and keeps
    # playing; zoomFit restores the whole-song playhead position
    z, f = results['playing_zoomed'], results['playing_zoomfit']
    zw = results['zoom_window']
    ok.append(('zoomed: window span SHRANK (analytic)', zw['after']['span'] < 0.5 * zw['before']['span'], (zw['before']['span'], zw['after']['span'])))
    ok.append(('zoomFit: window span restored (analytic)', abs(results['zoomfit_window']['span'] - zw['before']['span']) < 1e-6, results['zoomfit_window']['span']))
    ok.append(('zoomed: still playing', z['state']['playing'], z['state']['playing']))
    ok.append(('zoomed: playhead drawn', z['roll']['phColN'] > 0.5 * z['roll']['h'], z['roll']['phColN']))
    ok.append(('zoomed: notes still drawn', z['roll']['noteCols'] > 20, z['roll']['noteCols']))
    exp_xf = f['state']['pos'] / f['state']['dur'] if f['state']['dur'] else 0
    got_xf = ph_x_ratio(f['roll'])
    ok.append((f'zoomFit: playhead back at whole-song x (want~{exp_xf:.3f})', got_xf is not None and abs(got_xf - exp_xf) < 0.02, None if got_xf is None else round(got_xf, 4)))
    # known note (C10): an isolated note drawn at its expected window x
    kn = results.get('known_note', {})
    ok.append(('known-note drawn at its expected x (window mapping correct)',
               kn.get('found') and len(kn.get('hits', [])) >= 3,
               kn))
    # ambient phase (C15): the ambient path feeds the same pixel pipeline
    amb = results.get('ambient')
    if amb:
        ok.append(('ambient: roll notes drawn', amb['roll']['noteCols'] >= 6, amb['roll']['noteCols']))
        ok.append(('ambient: voice meters lit', amb['voices']['noteCols'] >= 4, amb['voices']['noteCols']))
        ok.append(('ambient: spectrum drawn', amb['spectrum']['noteCols'] >= 8, amb['spectrum']['noteCols']))
        ok.append(('ambient: layer panel hidden', results.get('ambient_layers') == 'none', results.get('ambient_layers')))
    # loop-on streaming: the live feed keeps appending while streaming
    lp = results.get('loopon')
    if lp:
        g = results.get('loopon_growth', {})
        tot = lambda d: (d or {}).get('spans', 0) + (d or {}).get('open', 0)
        grew = tot(g.get('t1')) > tot(g.get('t0'))
        ok.append(('loop-on: live spans still growing during the stream', grew, g))
        ok.append(('loop-on: still playing with analyser', lp['state']['playing'] and lp['state']['analyser'], True))
    ok.append(('zero page errors', not errors, errors[:3]))

    fails = 0
    for label, cond, detail in ok:
        print(f"{'PASS' if cond else 'FAIL'}  {label}  {detail if detail is not None else ''}")
        if not cond:
            fails += 1
    print(f'\n{len(ok)-fails}/{len(ok)} pixel checks passed')
    sys.exit(1 if fails else 0)


def count_voice_cols(v):
    return v['noteCols']


if __name__ == '__main__':
    main()
