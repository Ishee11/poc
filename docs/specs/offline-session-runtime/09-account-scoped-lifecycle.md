# Account-scoped offline lifecycle (December 2026)

This extends the previous session-runtime specifications. The goal is that an
already-initialized browser can read and record the game while its connection
is slow or unavailable. The server remains the source of truth.

## Invariants

- Render a known account's persisted snapshot before starting any network
  refresh. An incomplete refresh must not replace good cached values with
  empty or zero values.
- IndexedDB snapshot and outbox updates are atomic. Compare local revisions
  before changing the snapshot; never send a fallback request after an
  uncertain local commit. Each operation has a stable request ID.
- The outbox includes start, create player, buy-in, cash-out, reversal and
  finish. Dependencies are ordered per session; a newly created player and
  its first buy-in are saved together. A local finish is provisional until
  confirmed by the server.
- Signed-in account namespaces are distinct. An offline grant is limited to
  24 hours after last confirmed authentication; replay requires a fresh
  authenticated identity and compatible API capability. Account-dependent requests bind to the expected
  account independently of the cookie. This is a guard, not authentication.
  Versioned /offline/v1 write endpoints fail closed against old backends even if
  rollback occurs after a successful capability check.
- Old, unscoped IndexedDB data is retained, not assigned to an unverified
  account. A fresh online visit initializes the new namespace. Pending writes
  in an old namespace must not be blindly adopted or deleted.
- A request that may already have reached the server is retried by identity.
  Do not reapply provisional operations to a server snapshot that may already
  include them while their outcomes are unknown. Conflicts remain visible
  and durable until resolved.
- Non-game expenses and combined manual expense settlements are temporarily
  hidden from the UI; their stored records are unchanged. Game totals remain.
- First-ever use requires a connection. Authentication, remote administration,
  and other explicitly server-only actions are not offline commands. iOS may
  suspend background execution; the foreground/reconnect path is essential. The
  blinds timer displays its last confirmed deadline and runs its countdown
  locally; a stale zero does not invent the next level. Server mutations
  remain online-only.

Event time is preserved separately from server recording time by optional
`started_occurred_at`, `finished_occurred_at`, and operation `occurred_at`
fields. The versioned replay capability permits stable local event times;
server ordering, audit, and idempotency do not use unverified client wall
clock for ordering. Implausible well-formed timestamps are omitted rather
than blocking otherwise valid ledger operations. Legacy clients and servers
fall back to recording time. Existing financial aggregate periods retain
their server-defined date semantics; session listing uses the displayed
session start date.

## Verification before promotion

1. Run `node scripts/check-web.mjs` and `go test ./...`. Run the Go HTTP and
   PostgreSQL integration suites against a **disposable** database, never an
   existing user database. Exercise duplicate creation, replay under changed
   cookie, repeated ledger operations, finish, and mismatched payloads.
2. Open the installed/cached application in an isolated browser. Verify cached
   load with delayed API and partial failures; turn network off, create a
   test table, create/add a player, record buy-in/cash-out, finish, and reload.
   Reconnect and verify exactly one server effect per request. Simulate an
   accepted write whose response is lost. Verify account switch and two tabs.
3. Deploy to dev only after reviewing the deployment script; check serving
   the new shell generation, API health, and non-game section visibility.
   Use test data; never submit synthetic test records to production.
4. Production promotion separately, after dev and user acceptance. The additive
   creation-receipt migration is retained even during rollback. Preserve
   previous container image and the database backup. Do not roll back to an
   incompatible backend while a new client has a pending creation/finish
   queue. A rollback must preserve browser IndexedDB and queued operations.

Performance goals on an initialized device: cached view within 300 ms;
durable local operation within 200 ms. Actual devices and iOS are to be
verified, not assumed from a headless browser result.
