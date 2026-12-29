#!/usr/bin/env bash
# Fast launcher-contract regression; no network, Chromium or personal data.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$here/wait-fixture-ready.sh"
d=$(mktemp -d "${TMPDIR:-/tmp}/poker-ready-test.XXXXXXXX")
a= b= c=
cleanup() {
  local pid
  for pid in "$a" "$b" "$c"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi
  done
  rm -rf -- "$d"
}
trap cleanup EXIT
bash -c 'sleep .2; printf ready > "$1"; exec sleep 15' _ "$d/f" & a=$!
bash -c 'sleep .4; printf ready > "$1"; exec sleep 15' _ "$d/c" & b=$!
wait_fixture_ready 3 fixture "$a" "$d/f" chromium "$b" "$d/c"
# An already-dead process must fail even if another marker is present.
bash -c 'exit 1' & c=$!; wait "$c" 2>/dev/null || :
if wait_fixture_ready 3 fixture "$a" "$d/f" dead "$c" "$d/missing" 2>"$d/exited"; then
  echo 'Expected exited fixture child to fail' >&2; exit 1
fi
grep -Fq 'dead process exited' "$d/exited"
grep -Fq "$d/missing: missing" "$d/exited"
c= # already reaped; never signal an obsolete PID during cleanup
# A running process without the marker must time out, not proceed into tests.
if wait_fixture_ready 1 fixture "$a" "$d/never" 2>"$d/timeout"; then
  echo 'Expected missing fixture marker to fail' >&2; exit 1
fi
grep -Fq 'timed out after 1s' "$d/timeout"
grep -Fq "fixture: $d/never" "$d/timeout"
printf 'PASS: both markers, exited process diagnostic, missing marker deadline\n'
