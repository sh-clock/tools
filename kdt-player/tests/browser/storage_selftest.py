#!/usr/bin/env python3
"""storage_selftest.py — js/storage.js IndexedDB persistence self-test.

Serves kdt-player/ over localhost HTTP (ES modules and IndexedDB need a real
browser context) and opens tests/browser/storage_selftest.html in headless
Chromium via Playwright. The page runs the storage.js self-test (init, bank
dedup, 64KB byte-exact round-trip, view compaction, playlist CRUD,
delete-on-remove GC via setItems and delete, activePlaylistId,
storageEstimate, storageWipe) and mirrors every case into window.__results;
this driver prints them as PASS/FAIL lines and exits non-zero on failure.

Usage: python3 tests/browser/storage_selftest.py [port]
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
    # default: pick a free ephemeral port (a lingering socket from a previous
    # run must not break the suite)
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
        page.goto(f'http://127.0.0.1:{port}/tests/browser/storage_selftest.html')

        try:
            page.wait_for_function('() => window.__done === true', timeout=60000)
        except Exception as e:
            check(False, 'self-test page ran to completion', str(e))

        for r in page.evaluate('() => window.__results || []'):
            check(r['ok'], r['label'], r['detail'])

        check(not errors, 'zero page errors', ' | '.join(errors[:5]))
        check(not console_errors, 'zero console errors', ' | '.join(console_errors[:5]))
        browser.close()

    httpd.shutdown()

    print()
    if FAILURES:
        print(f'{len(FAILURES)} FAILURES: {FAILURES}')
        sys.exit(1)
    print('ALL storage self-test cases PASSED')


if __name__ == '__main__':
    main()
