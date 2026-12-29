#!/usr/bin/env bash
# Bounded startup check for disposable fixture processes only. Each component
# has a human-readable name, child PID and a nonempty readiness marker.
# Once the browser test starts, its own deadlines and assertions are unchanged.
wait_fixture_ready() {
  local timeout_s=$1; shift
  if ! [[ $timeout_s =~ ^[1-9][0-9]*$ ]] || (( $# == 0 || $# % 3 != 0 )); then
    printf 'Invalid fixture readiness arguments\n' >&2
    return 2
  fi
  local deadline=$((SECONDS + timeout_s)) name pid marker i pi mi
  local -a missing=()
  while :; do
    missing=()
    for ((i=1; i<=$#; i+=3)); do
      name=${!i}; pi=$((i+1)); mi=$((i+2))
      pid=${!pi}; marker=${!mi}
      if ! kill -0 "$pid" 2>/dev/null; then
        printf 'Fixture startup failed: %s process exited (PID %s; readiness marker %s: %s)\n' \
          "$name" "$pid" "$marker" "$(if [[ -s $marker ]]; then printf present; else printf missing; fi)" >&2
        return 1
      fi
      if ! [[ -s $marker ]]; then missing+=("$name: $marker"); fi
    done
    if (( ${#missing[@]} == 0 )); then return 0; fi
    if (( SECONDS >= deadline )); then
      printf 'Fixture startup timed out after %ss; missing readiness marker(s):\n' "$timeout_s" >&2
      printf '  %s\n' "${missing[@]}" >&2
      return 1
    fi
    sleep .1
  done
}
