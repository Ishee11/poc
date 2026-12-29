export const SYNC_UI_STATUSES = Object.freeze({
  ONLINE_FRESH: "online_fresh",
  ONLINE_SYNCING: "online_syncing",
  OFFLINE_CLEAN: "offline_clean",
  OFFLINE_PENDING: "offline_pending",
  RETRY_WAIT: "retry_wait",
  AUTHORIZATION_BLOCKED: "authorization_blocked",
  DOMAIN_BLOCKED: "domain_blocked",
  LOCAL_STORAGE_UNAVAILABLE: "local_storage_unavailable",
});

export function deriveSyncUIStatus({
  isOnline,
  localRuntimeStatus,
  replayStatus,
  pendingCount = 0,
  blockedCount = 0,
}) {
  const pending = Math.max(0, Number(pendingCount) || 0);
  const blocked = Math.max(0, Number(blockedCount) || 0);
  let kind;

  if (localRuntimeStatus === "unavailable") {
    kind = SYNC_UI_STATUSES.LOCAL_STORAGE_UNAVAILABLE;
  } else if (replayStatus === "authorization_blocked") {
    kind = SYNC_UI_STATUSES.AUTHORIZATION_BLOCKED;
  } else if (replayStatus === "domain_blocked" || blocked > 0) {
    kind = SYNC_UI_STATUSES.DOMAIN_BLOCKED;
  } else if (!isOnline) {
    kind = pending > 0
      ? SYNC_UI_STATUSES.OFFLINE_PENDING
      : SYNC_UI_STATUSES.OFFLINE_CLEAN;
  } else if (replayStatus === "waiting_for_retry") {
    kind = SYNC_UI_STATUSES.RETRY_WAIT;
  } else if (replayStatus === "syncing" || pending > 0) {
    kind = SYNC_UI_STATUSES.ONLINE_SYNCING;
  } else {
    kind = SYNC_UI_STATUSES.ONLINE_FRESH;
  }

  return Object.freeze({
    kind,
    pendingCount: pending,
    blockedCount: blocked,
    action: kind === SYNC_UI_STATUSES.RETRY_WAIT
      ? "retry"
      : kind === SYNC_UI_STATUSES.AUTHORIZATION_BLOCKED
        ? "authenticate"
        : null,
  });
}

// A recently verified, writable, local-first table does not need to insert
// and remove whole layout bands for ordinary successful replay. The ledger
// still displays every pending operation; this predicate only removes
// redundant routine indicators. Real offline/retry/storage/authorization or
// stale-view signals never take this path.
export function quietActiveTableSync(state, {
  onSessionScreen=false,
  online=false,
  scopeUsable=false,
  grantExpiring=false,
  now=Date.now(),
}={}) {
  if(!onSessionScreen||!online||!scopeUsable||grantExpiring||
    state?.session?.status!=="active"||state.session.localStartPending||state.session.localFinishPending||
    !state.replayIdentityVerified||state.apiReachable!==true||
    state.localRuntimeStatus!=="available"||state.localStorageLossDetected||
    !state.outboxQueueKnown||state.sessionRefreshStatus==="failed")return false;
  const confirmed=Date.parse(state.sessionLastConfirmedAt||"");
  if(!Number.isFinite(confirmed)||confirmed>now||now-confirmed>45_000)return false;
  const queue=state.outboxSessionStatuses;
  if(!Array.isArray(queue)||queue.some(row=>row.frozen||row.blockedCount||row.nextAttemptAt||
    (row.sessionId!==state.activeSessionId&&row.pendingCount>0)))return false;
  // A larger backlog is meaningful even if the last connection was good.
  // One ordinary purchase or a single explicit pair can stay quiet.
  const currentPending=queue.filter(row=>row.sessionId===state.activeSessionId).reduce((sum,row)=>sum+(Number(row.pendingCount)||0),0);
  return currentPending<=2;
}
