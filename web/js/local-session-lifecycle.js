import { createRequestId } from "./network-contract.js";

export function lifecycleCommand(kind, sessionId, sequence, payload, requestId = createRequestId(), now = new Date().toISOString()) {
  return {
    kind, session_id: sessionId, sequence, request_id: requestId,
    payload: { ...payload, request_id: requestId }, created_at: now,
    status: "pending", attempts: 0, last_attempt_at: null,
    next_attempt_at: null, last_error_kind: null,
  };
}

export function newLocalSession({ sessionId, chipRate, bigBlind, currency, now = new Date().toISOString() }) {
  if (!Number.isSafeInteger(chipRate) || chipRate <= 0 || !Number.isSafeInteger(bigBlind) || bigBlind <= 0)
    throw new TypeError("Invalid session parameters");
  return {
    session_id: sessionId,
    session: { id: sessionId, status: "active", chipRate, bigBlind, currency, createdAt: now,
      totalBuyIn: 0, totalCashOut: 0, totalChips: 0, canMutate: true, localStartPending: true },
    players: [], operations: [], cached_at: now, local_revision: 1, last_server_refresh_status: "local",
  };
}

export function finishLocalSnapshot(snapshot, now = new Date().toISOString()) {
  if (snapshot.session.status !== "active" || Number(snapshot.session.totalChips) !== 0)
    throw new Error("Session is not balanced");
  return { ...snapshot, session: { ...snapshot.session, status: "finished", finishedAt: now, localFinishPending: true },
    local_revision: snapshot.local_revision + 1, last_server_refresh_status: "local" };
}

export function acknowledgeLifecycle(snapshot, command, response) {
  const session = { ...snapshot.session };
  if (command.kind === "start_session") {
    if (response.body?.session_id !== command.session_id) throw new Error("Session acknowledgement mismatch");
    delete session.localStartPending;
  } else if (command.kind === "create_player") {
    if (response.body?.player_id !== command.payload.client_id) throw new Error("Player acknowledgement mismatch");
  } else if (command.kind === "finish_session") {
    if (!response.ok) throw new Error("Finish not confirmed");
    delete session.localFinishPending;
  } else throw new Error("Unknown lifecycle command");
  return { ...snapshot, session, local_revision: snapshot.local_revision + 1 };
}
