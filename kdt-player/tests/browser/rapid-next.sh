#!/usr/bin/env bash
# rapid-next.sh — thin wrapper: the browser E2E suite runs under Playwright
# (agent-browser 0.45 proved flaky for eval-heavy flows: dropped first async
# evals and stale reads). See e2e_playwright.py for the coverage list.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 "$HERE/e2e_playwright.py" "$@"
