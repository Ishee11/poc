# Poker offline lifecycle E2E

From the repository root, run `bash scripts/e2e/run-offline-ledger.sh`. Requires Chromium,
Python 3.9+ and Node.js 22+ (global WebSocket). Override the browser with
`CHROME_BIN=/path/to/chrome`. Uses a fresh, disposable Chromium profile and a
loopback HTTP fixture with in-memory synthetic data. It does not access the
production service, an existing database or the user's browser.

Exercises the shipped frontend, including service worker and IndexedDB:

- table render while API requests hang, including a full navigation;
- real offline browser reload after a local rebuy, with the amount and the queue preserved;
- withholding replay on servers missing the offline protocol capability, then passive recovery without a new network event;
- lost HTTP response after the server commits: identical request ID on retry, one effect;
- offline start (100 big blinds by default), player creation, buy-in, cash-out and finish, followed by ordered reconciliation;
- an older backend missing the explicit buy-in endpoint returns 404: the chosen amount and queue are preserved until upgrade, without falling back to the legacy create route;
- a real IndexedDB upgrade preserves the earlier queue and prevents a stale v2 client from replaying new-format commands;
- stable client-generated player and session IDs, matching final ledger and balance;
- reads timing out while other endpoints respond;
- spaced retries after HTTP 503; account B never sees or applies account A's pending
  action, but it does replay on returning to A;
- reversal of an acknowledged rebuy while offline, including the pending counter;
- a real 409 on finish after a synthetic second device records 100 chips: explicit
  review, preservation of that buy-in and the archived audit row, no extra server mutation;
- a confirmed authentication 401 clears both the private view and the offline grant.

The measured durations are local-browser observations, not claims about an iPhone.
Backend guarantees belong in the application's PostgreSQL integration tests; this
fixture intentionally only implements the network contract needed by these scenarios.

Optional full-stack validation: `podman pull docker.io/library/postgres:16-alpine`
then `bash scripts/e2e/run-real-offline-ledger.sh`. This builds the Go application
from the current checkout, starts a **new disposable rootless** PostgreSQL and
application container with a loopback-only browser endpoint, registers a
synthetic user, installs the PWA from the lobby, completes a game offline,
reloads and checks the real PostgreSQL ledger after reconnection. It also checks
that an explicit buy-in survives blind edits and is prefilled on a second device
(simulated by a fresh Chromium context with only the auth cookie). No existing
containers, credentials or application database are reused.

## Weak-network hardening regression

`bash scripts/e2e/run-network-hardening.sh` (same prerequisites) adds the
second-audit browser cases. It typically runs around two minutes because the
silent-stream and abandoned-sender cases deliberately wait for actual watchdog
and lease deadlines rather than bypassing them. It verifies:

- truncated HTTP 200, malformed JSON, valid JSON with an invalid schema, and
  HTTP response bodies which stall after headers all preserve the last valid
  lobby and statistics cache, including on an actual offline reload;
- a transient write 401 recovers only after fresh same-account authentication,
  with the original durable request ID;
- a silently broken SSE connection eventually refreshes the coherent ledger;
- a 503 write outage cannot overwrite the pending table projection on the lobby;
- an independent table drains even if a different table's finish conflicts;
- 100 offline double-tapped confirmations create exactly 100 commands and
  replay at most one effect each, even with added latency;
- paginated history rejects a revision changed since page one;
- two actual browser tabs share a durable queue, and another tab can recover
  an abandoned lease while the original tab is suspended.

The fixture implements the network contract, not production authentication,
database durability, or actual iPhone timing; those must be checked separately.
