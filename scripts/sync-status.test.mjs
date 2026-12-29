import assert from "node:assert/strict";
import test from "node:test";

import {
  deriveSyncUIStatus,
  SYNC_UI_STATUSES,
} from "../web/js/sync-status.js";

function status(overrides = {}) {
  return deriveSyncUIStatus({
    isOnline: true,
    localRuntimeStatus: "available",
    replayStatus: "idle",
    pendingCount: 0,
    blockedCount: 0,
    ...overrides,
  });
}

test("maps online, offline and pending runtime states", () => {
  assert.equal(status().kind, SYNC_UI_STATUSES.ONLINE_FRESH);
  assert.equal(
    status({ replayStatus: "syncing", pendingCount: 3 }).kind,
    SYNC_UI_STATUSES.ONLINE_SYNCING,
  );
  assert.equal(
    status({ isOnline: false }).kind,
    SYNC_UI_STATUSES.OFFLINE_CLEAN,
  );
  const offlinePending = status({ isOnline: false, pendingCount: 3 });
  assert.equal(offlinePending.kind, SYNC_UI_STATUSES.OFFLINE_PENDING);
  assert.equal(offlinePending.pendingCount, 3);
});

test("blocked and storage failures take priority over connectivity", () => {
  assert.equal(
    status({
      isOnline: false,
      replayStatus: "authorization_blocked",
      pendingCount: 2,
    }).kind,
    SYNC_UI_STATUSES.AUTHORIZATION_BLOCKED,
  );
  assert.equal(
    status({ blockedCount: 1 }).kind,
    SYNC_UI_STATUSES.DOMAIN_BLOCKED,
  );
  assert.equal(
    status({ localRuntimeStatus: "unavailable", blockedCount: 1 }).kind,
    SYNC_UI_STATUSES.LOCAL_STORAGE_UNAVAILABLE,
  );
});

test("exposes recovery actions only when they can help", () => {
  assert.equal(status({ replayStatus: "waiting_for_retry" }).action, "retry");
  assert.equal(
    status({ replayStatus: "authorization_blocked" }).action,
    "authenticate",
  );
  assert.equal(status({ isOnline: false, pendingCount: 2 }).action, null);
});

import { quietActiveTableSync } from "../web/js/sync-status.js";
test("routine table replay does not add volatile status rows; failures remain visible",()=>{
  const now=Date.parse("2026-12-29T08:00:00Z");
  const conditions={onSessionScreen:true,online:true,scopeUsable:true,now};
  const base={session:{status:"active"},activeSessionId:"current",replayIdentityVerified:true,apiReachable:true,localRuntimeStatus:"available",outboxQueueKnown:true,
    sessionRefreshStatus:"fresh",sessionLastConfirmedAt:new Date(now-300).toISOString(),
    outboxSessionStatuses:[{sessionId:"current",pendingCount:1,blockedCount:0,frozen:false,nextAttemptAt:null}]};
  assert.equal(quietActiveTableSync(base,conditions),true);
  assert.equal(quietActiveTableSync({...base,sessionRefreshStatus:"pending"},conditions),true);
  assert.equal(quietActiveTableSync({...base,outboxSessionStatuses:[{sessionId:"current",pendingCount:2}]},conditions),true);
  for(const flags of [{online:false},{scopeUsable:false},{grantExpiring:true},{onSessionScreen:false}]){
    assert.equal(quietActiveTableSync(base,{...conditions,...flags}),false,JSON.stringify(flags));
  }
  for(const change of [{apiReachable:false},{localRuntimeStatus:"frozen"},{localStorageLossDetected:true},{replayIdentityVerified:false},
    {outboxQueueKnown:false},{sessionRefreshStatus:"failed"},{sessionLastConfirmedAt:new Date(now-46_000).toISOString()},
    {session:{status:"active",localStartPending:true}},{session:{status:"finished"}},
    {outboxSessionStatuses:[{frozen:true}]},{outboxSessionStatuses:[{blockedCount:1}]},
    {outboxSessionStatuses:[{sessionId:"other",pendingCount:1234}]},
    {outboxSessionStatuses:[{sessionId:"current",pendingCount:4831}]},
    {outboxSessionStatuses:[{pendingCount:1,nextAttemptAt:new Date(now+1000).toISOString()}]}]){
    assert.equal(quietActiveTableSync({...base,...change},conditions),false,JSON.stringify(change));
  }
});
