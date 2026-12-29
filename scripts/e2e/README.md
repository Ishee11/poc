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
- offline start, player creation, buy-in, cash-out and finish, followed by ordered reconciliation;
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
reloads and checks the real PostgreSQL ledger after reconnection. No existing
containers, credentials or application database are reused.
