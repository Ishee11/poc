#!/usr/bin/env bash
# Full-stack optional regression: real Go HTTP app, real disposable PostgreSQL16,
# and a new headless Chromium profile. Never use an existing database or app.
# Requires rootless Podman with docker.io/library/postgres:16-alpine already pulled.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$here/wait-fixture-ready.sh"
root="$(cd "$here/../.." && pwd)"
run="$(mktemp -d "${TMPDIR:-/tmp}/poker-real-e2e.XXXXXXXX")"
umask 077
name="logos-poker-fullstack-$(basename "$run")"
db="$name-db"; app="$name-app"; browser=""
cleanup() {
  local result=$?
  set +e
  test -z "$browser" || kill "$browser" 2>/dev/null || :
  test -z "$browser" || wait "$browser" 2>/dev/null || :
  podman stop -t 3 "$app" "$db" >/dev/null 2>&1 || :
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
cd "$root"
CGO_ENABLED=0 go build -o "$run/poker-app" ./cmd/app
pw="$(openssl rand -hex 16)"
podman run --rm -d --name "$db" --label logos.purpose=poker-offline-fullstack --pull=never \
  -p 127.0.0.1::8080 -e POSTGRES_DB=poker_offline_test -e POSTGRES_USER=fixture -e POSTGRES_PASSWORD="$pw" \
  --memory=768m --cpus=1 docker.io/library/postgres:16-alpine >/dev/null
port="$(podman port "$db" 8080/tcp | sed 's/.*://')"
printf '%s' "$port" > "$run/app-port"
for ((i=0;i<75;i++)); do
  podman exec "$db" pg_isready -U fixture -d poker_offline_test >/dev/null 2>&1 && break
  sleep .2
done
podman run --rm -d --name "$app" --label logos.purpose=poker-offline-fullstack --pull=never \
  --network "container:$db" --memory=512m --cpus=1 -v "$run/poker-app:/poker-app:ro" --entrypoint /poker-app \
  -e "DATABASE_URL=postgres://fixture:$pw@127.0.0.1:5432/poker_offline_test?sslmode=disable" \
  -e HTTP_PORT=8080 -e AUTH_ENABLED=true -e AUTH_COOKIE_SECURE=false -e "APP_ORIGIN=http://127.0.0.1:$port" \
  -e TELEGRAM_OIDC_ENABLED=false -e TELEGRAM_LOGIN_BOT_ENABLED=false -e PUSH_ENABLED=false -e KAFKA_ENABLED=false \
  docker.io/library/postgres:16-alpine >/dev/null
for ((i=0;i<100;i++)); do
  if curl --noproxy '*' -fsS -m 1 "http://127.0.0.1:$port/health" >/dev/null 2>&1; then break; fi
  sleep .2
done
curl --noproxy '*' -fsS -m 2 "http://127.0.0.1:$port/auth/config" | python3 -c 'import json,sys;x=json.load(sys.stdin);assert x.get("offline_first_version")==1'
curl --noproxy '*' -fsS -m 8 -c "$run/cookiejar" -H 'Content-Type: application/json' \
  --data '{"email":"fixture-ui@example.test","password":"isolated-browser-fixture-2026","player":{"mode":"new","name":"Fixture Owner"}}' \
  "http://127.0.0.1:$port/auth/register" >/dev/null
awk '$6=="sid" {print $7}' "$run/cookiejar" > "$run/cookie"
test -s "$run/cookie"
"${CHROME_BIN:-chromium}" --headless=new --disable-gpu --no-first-run --no-default-browser-check \
  --disable-background-networking --no-proxy-server --host-resolver-rules='MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1' \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=0 --user-data-dir="$run/chrome" about:blank >"$run/chrome.log" 2>&1 &
browser=$!
if ! wait_fixture_ready 30 Chromium "$browser" "$run/chrome/DevToolsActivePort"; then
  cat "$run/chrome.log" >&2
  exit 1
fi
timeout 120 node "$here/real-offline-ledger.mjs" "$run"
podman exec "$db" psql -U fixture -d poker_offline_test -Atc "SELECT status,total_buy_in,total_cash_out FROM sessions; SELECT type,count(*) FROM operations GROUP BY type;"
