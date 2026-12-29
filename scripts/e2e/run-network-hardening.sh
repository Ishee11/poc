#!/usr/bin/env bash
# Full weak-network browser regression against a loopback-only synthetic server.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$here/wait-fixture-ready.sh"
run="$(mktemp -d "${TMPDIR:-/tmp}/poker-hardening-e2e.XXXXXXXX")"
server= browser=
cleanup() {
  local status=$?
  test -z "$browser" || kill "$browser" 2>/dev/null || :
  test -z "$server" || kill "$server" 2>/dev/null || :
  test -z "$browser" || wait "$browser" 2>/dev/null || :
  test -z "$server" || wait "$server" 2>/dev/null || :
  for i in {1..10}; do rm -rf -- "$run" 2>/dev/null && break; sleep .2; done
  test ! -e "$run" || printf 'Warning: stopped disposable profile remains at %s\n' "$run" >&2
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
python3 "$here/offline-ledger-fixture.py" "$run" >"$run/fixture.log" 2>&1 & server=$!
"${CHROME_BIN:-chromium}" --headless=new --disable-background-networking --disable-component-update \
  --disable-extensions --disable-gpu --no-first-run --no-default-browser-check --no-proxy-server \
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost' \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=0 --user-data-dir="$run/chrome-test" \
  about:blank >"$run/chromium.log" 2>&1 & browser=$!
# Shared CI runners can take >10s to publish DevToolsActivePort. Wait only
# for startup; do not extend any offline/HTTP/DOM assertion timeout.
if ! wait_fixture_ready 30 fixture-server "$server" "$run/mock-port" \
                           Chromium "$browser" "$run/chrome-test/DevToolsActivePort"; then
  cat "$run/fixture.log" "$run/chromium.log" >&2
  exit 1
fi
node "$here/network-hardening-browser.mjs" "$run" || { cat "$run/fixture.log" >&2; exit 1; }
