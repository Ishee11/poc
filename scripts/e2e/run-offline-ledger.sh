#!/usr/bin/env bash
# Run with: bash scripts/e2e/run-offline-ledger.sh
# Prerequisites: Node with global WebSocket (22+), Python 3, Chromium (or CHROME_BIN).
# Data, API and browser profile are disposable. No access to production or personal browser.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
run="$(mktemp -d "${TMPDIR:-/tmp}/poker-ledger-e2e.XXXXXXXX")"
server= browser=
cleanup() {
  local result=$?
  set +e
  test -z "$browser" || kill "$browser" 2>/dev/null || :
  test -z "$server" || kill "$server" 2>/dev/null || :
  test -z "$browser" || wait "$browser" 2>/dev/null || :
  test -z "$server" || wait "$server" 2>/dev/null || :
  # Chromium children can finish writing profile metadata just after the
  # browser parent exits. Retry removal; preserve the actual test result.
  for ((n=0;n<20;n++)); do
    rm -rf -- "$run" 2>/dev/null && [[ ! -e "$run" ]] && break
    sleep .2
  done
  if [[ -e "$run" ]]; then
    echo "Warning: temporary fixture profile cleanup did not finish: $run" >&2
  fi
  exit "$result"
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
for ((i=0;i<100;i++)); do
  [[ -s "$run/mock-port" && -s "$run/chrome-test/DevToolsActivePort" ]] && break
  sleep .1
done
if ! [[ -s "$run/mock-port" && -s "$run/chrome-test/DevToolsActivePort" ]]; then
  cat "$run/fixture.log" "$run/chromium.log" >&2
  exit 1
fi
node "$here/offline-ledger.mjs" "$run" || { cat "$run/fixture.log" >&2; exit 1; }
