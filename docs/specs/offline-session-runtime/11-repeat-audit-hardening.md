# Repeat offline and usability audit (2026-12-29)

Baseline: db71485, with separate event-time follow-up based on 9d71f6c.
All browser and PostgreSQL checks used synthetic data and disposable
environments, never a production account or database.

## What already works

- Warm cached screen opened in single-digit milliseconds and the actual
  Go/PostgreSQL browser workflow survived a hard offline reload in 113 ms.
- 100 double-tapped offline confirmations created exactly 100 unique commands
  (local p50 16.1 ms, p95 39.2 ms, maximum 64.9 ms). At 250 ms server delay
  the independent synthetic replay completed in 27.23 s.
- At 1,500 ms latency, approximately 19 kbit/s and 4x CPU slowdown, 12 local
  modal confirmations took 60–105 ms; after connection returned, all 12
  unique commands caught up in 2.30 s.
- Two tabs simultaneously recorded independent local writes; freezing one
  during acknowledgement preserved both, without a duplicate server effect.
- A server commit followed by a truncated ACK retried the identical request ID
  and produced exactly one effect.
- During the final hardening test an actually frozen sender held an IndexedDB
  transaction. Foreground replay is now protected by aborting unfinished
  transactions and closing handles on visibility/freeze/pagehide, without
  deleting committed data. The foreground reclaimed the same ID at 30.005 s,
  accepted the same receipt and sent the next command 610 ms later. A truly
  visible resumed window reopens, checks its own storage-instance identity
  and updates its actual totals; hidden windows intentionally remain dormant.
  A visible-only watchdog handles missed lifecycle events.
- Timestamp follow-up preserves actual event time separately from receipt time.

These established invariants are regression gates; do not replace serial
per-table replay with unsafe optimistic parallel mutation merely to reduce
drain time.

## Priority correctness and availability

| Case | Evidence from independent audit | Acceptance |
|---|---|---|
| HTTP 200 with malformed/truncated body | Previous result HTTP status 200, ok=true, invalid_response; two cached games became zero and nine games/+1234 became zeros; persisted after reload | Mark response failure, validate endpoint schema; preserve page and player details on parse/read/shape failure; test after offline reload |
| Cancel predecessor | Local buy-in A=500 then A cash-out=100; deleting the first left an invalid dependent withdrawal | Reject cancellation when a later dependent command exists or reconcile entire suffix atomically; never delete uncertain server outcomes |
| Stale lease | Claim A, reclaim B after 31s, late A conflict overwrote B's sending status | Old attempt cannot mutate fresh claim; subsequent recovery uses original request ID |
| Cross-table starvation | A blocked finish; B valid rebuy remained pending 31s without even attempting | Conflict/backoff freeze only that session; independent B completes in same drain |
| Temporary HTTP 401 | Current identity and config GET healthy; 32s, zero further attempts | One bounded fresh auth check same account and compatible API; requeue original request, never reassign it; distinguish definitive 403 |
| Stale SSE | Open stream stopped delivering events; other device +300, 31s old balance with green status | Named heartbeat plus coherent visible refresh fallback and confirmed freshness indicator; do not overwrite pending projection |
| Local DB failure after queued mutation | Code could degrade to online-only direct writes despite unknown outbox | Fail closed when storage is lost after local use; preserve projected view and queue; initial unavailable storage/known server-only view distinguished |
| Offline lobby loses game/values | New offline game absent on return; GET 200 + POST 503 reset lobby 1500 to 1000 and persisted through offline reload | Merge all incomplete session projections keyed by scope+ID; render on any lobby return even unverified-but-valid offline grant; show queue state globally |
| Definitive conflict/rights | Cached canMutate still allows more operations into already blocked table | Disable ordinary writes for frozen session; preserve audit/export, allow other sessions |
| PWA storage retention | No persistence/estimate or common pending export; grant expires after 24h | Readiness/extant grant expiry, storage availability and warning, account-scoped export; never promise recovery after origin wipe or uninstall |

## Correct calculations and actual user workflows

- Active/unbalanced table with remaining chips never says transfers are
  unnecessary. Show intermediate values/remaining chips, or provisional
  balanced local result. Only confirmed balanced finish with no pending
  table operations is a final calculation.
- Rate 2: chips -1/-1/+2 => currency -0.50/-0.50/+1.00;
  rate 3 deterministic minor-unit rounding conserves the total exactly.
  No rewriting historical non-game expenses or automatic transfers.
- One field is the source for the modal confirmation. On a table of 35000
  chips with entered cash-out 1000, text and button must say 1000, not 35000.
- 53 history records: show total, newest 50 and explicit load-more/filter;
  mark reversal and original, never present partial history as complete.
  Old operations unsafe to project on a truncated offline snapshot remain
  read-only until server confirmation, not rewritten optimistically.
- Newly created local player remains selectable by same UUID after cash-out
  and reload. Match name/ID explicitly; do not assume duplicate names are
  necessarily the same player.
- Admin config editing preserves currency unless explicitly chosen, confirms
  rate impact and targets captured session/scope. Destructive changes wait
  for the specific table's durable pending queue to be resolved.
- Visible sync status across lobby, table and results; distinguish local
  changes, waiting for server, conflict, expired grant and stale confirmed
  view. Export pending separately from historical/confirmed data.
- First locale-consistent 390x844 mobile screen should expose more players
  while preserving meaningful 44px touch targets. Test 375x667 and
  390x410 keyboard space; dialog footer remains reachable, accessible labels
  include player and current amount.
- No jumps during gestures; stable player order during play. Clear
  last-action undo, no automatic destructive or irreversible changes.
- Player history/overview read-only cached data (where previously loaded);
  no false empty states; retry, date of snapshot.
- Blinds timer stale/offline read-only countdown retained; return to original
  table where possible, no invented transitions or automatic replay.

## Release gate

Run CI (Go + real PostgreSQL, web tests, headless Chromium synthetic fixture),
optional actual Go/PostgreSQL/Chromium stack, and independent failure-mode
regressions. Physical installed iPhone PWA verification remains a separate
device acceptance step. Do not enable previously disabled deploy workflows
or touch production without a separately approved rollout; dev database is
preserved and backed up before replacing its app.
