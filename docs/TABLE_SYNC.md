# Open table updates

- A normal online buy-in, cash-out or undo still uses the original POST and
  idempotency key. Transport retries do not create a second operation. Reads
  are no longer tied to refreshing lobby rankings or the player directory.
- For a repeat buy-in or adding a player with a first buy-in, the dialog
  closes after the matching operation acknowledgement. The balance remains
  at its last confirmed value until the ledger refresh arrives; a refresh
  failure is reported separately from the already saved buy-in. Retrying
  the same player and chip amount in the same open dialog reuses the
  request ID if the acknowledgement was missing or invalid.
- `GET /sessions/events` is a same-origin, view-authorized SSE stream scoped to
  one open active table. PostgreSQL notifies the application after the
  transaction commits. The stream carries no balance or history; the receiver
  reads authorized data. On reconnect (including the PostgreSQL listener)
  clients reconcile using the full read path. Hidden screens close the stream.
- `GET /sessions/ledger` reads totals, players and recent operations in a single
  database snapshot. If the supplied digest matches the complete previous
  operation window, it sends only the newly added prefix. Otherwise it sends
  the normal last 50 operations. Existing offline projection and replay retain
  their original full read path; this does not enable offline writes.
- On staging, verify real two-browser delivery through Caddy, connectivity
  loss and recovery, account access, reversal, and a retried mutation. Measure
  time from confirm to the second screen, and response bytes per device.
  Migration 24 only installs notifications; its down file removes them
  without changing application data. Older clients need no API changes.
