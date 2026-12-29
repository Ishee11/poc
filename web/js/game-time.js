// Event time is approximate, reported by the device that saved the action.
// Receipt time remains authoritative for ordering, audit and idempotency.
export function validGameTime(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

// Persisted clients generate ISO-8601 UTC. Only explicitly zoned values
// qualify for replay; legacy/corrupt ambiguous strings must not produce a
// timezone-dependent retry or a malformed timestamp on the wire.
export function replayOccurredAt(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !validGameTime(value)) return undefined;
  return new Date(value).toISOString();
}

export function playedStartAt(session) {
  return validGameTime(session?.startedOccurredAt ?? session?.started_occurred_at) ??
    (session?.createdAt ?? session?.created_at ?? session?.session_created_at);
}

export function playedFinishAt(session) {
  return validGameTime(session?.finishedOccurredAt ?? session?.finished_occurred_at) ??
    (session?.finishedAt ?? session?.finished_at ?? session?.session_finished_at);
}

export function playedOperationAt(operation) {
  return validGameTime(operation?.occurred_at) ?? operation?.created_at;
}
