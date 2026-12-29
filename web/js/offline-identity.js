import { state } from "./state.js";

export const OFFLINE_GRANT_KEY = "poker-offline-grant-v1";
export const GRANT_TTL_MS = 24 * 60 * 60 * 1000;

export function readOfflineGrant(storage, now = Date.now()) {
  try {
    storage ??= globalThis.localStorage;
    const grant = JSON.parse(storage.getItem(OFFLINE_GRANT_KEY));
    if (typeof grant?.id !== "string" || !grant.id || !Number.isFinite(grant.expires) ||
        grant.expires <= now || grant.expires > now + GRANT_TTL_MS) return null;
    return grant;
  } catch { return null; }
}

export function saveOfflineGrant(user, storage, now = Date.now()) {
  const prior = readOfflineGrant(storage, now);
  const version = state.serverOfflineVersion ?? (prior?.id === user?.id ? prior.version : 0);
  try {
    storage ??= globalThis.localStorage;
    if (!user?.id) storage.removeItem(OFFLINE_GRANT_KEY);
    else storage.setItem(OFFLINE_GRANT_KEY, JSON.stringify({ id: user.id, expires: now + GRANT_TTL_MS, version }));
  } catch { /* no persistent identity when storage is disabled */ }
}

export function accountScope() {
  if (!state.authUiEnabled) return "public";
  if (state.authUser?.id) return "account:" + state.authUser.id;
  return state.authChecked ? "guest:" + (state.guestPlayerId || "") : "";
}

export function hasOfflineGrant() {
  if (!state.authUiEnabled) return true;
  return Boolean(state.authUser?.id && readOfflineGrant()?.id === state.authUser.id);
}

export function restoreOfflineIdentity() {
  const grant = readOfflineGrant();
  if (grant) state.authUser = { id: grant.id, role: "user" };
  state.authChecked = false;
  state.serverOfflineVersion = null; // Live capability is never restored from storage.
  state.serverOfflineTimestampVersion = null;
  return Boolean(grant);
}

export function canReplay() {
  if (state.localRuntimeStatus === "frozen") return false;
  return state.authUiEnabled && state.authChecked && state.replayIdentityVerified && state.serverOfflineVersion === 1 && canQueueOffline();
}

export function canQueueOffline() {
  if (state.localRuntimeStatus === "frozen") return false;
  const grant = readOfflineGrant();
  return Boolean(state.authUiEnabled && state.authUser && grant?.id === state.authUser.id &&
    grant.version === 1 && state.serverOfflineVersion !== 0);
}

// A rollback pauses mutation rather than silently bypassing an unknown outbox.
export function gameWritesSupported() {
  if (state.localRuntimeStatus === "frozen") return false;
  if (!state.localFirstSessionWritesEnabled || !state.authUiEnabled) return true;
  if (state.serverOfflineVersion === 0) return false;
  return canQueueOffline() || (state.authChecked && state.serverOfflineVersion === 1 && state.sessionDataSource !== "cache");
}

export function expectedAccount() {
  if (!state.authUiEnabled) return "";
  return state.authUser?.id || (state.authChecked ? "guest" : "");
}
