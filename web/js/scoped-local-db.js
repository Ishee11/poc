import { createLocalDatabaseClient, LOCAL_DB_NAME } from "./offline-db.js";
import { accountScope, hasOfflineGrant } from "./offline-identity.js";
import { state } from "./state.js";

const clients = new Map();

// Legacy unscoped database is deliberately left intact; never adopt its
// commands or private snapshots without a proved owner.
export function scopedClient(scope = accountScope()) {
  if (!scope) throw new Error("Offline identity unavailable");
  if (!clients.has(scope)) {
    clients.set(scope, createLocalDatabaseClient({ name: LOCAL_DB_NAME + "-v3-" + encodeURIComponent(scope) }));
  }
  return clients.get(scope);
}

export function currentScopeUsable() {
  return Boolean(accountScope() && (state.authUser ? hasOfflineGrant() : state.authChecked));
}

export async function initializeLocalDatabase() {
  if (!currentScopeUsable()) return false;
  await scopedClient().open();
  return true;
}

export async function readSessionSnapshot(id) {
  return currentScopeUsable() ? scopedClient().readSessionSnapshot(id) : null;
}
export async function listSessionProjectionCommands(id) {
  return currentScopeUsable() ? scopedClient().listSessionProjectionCommands(id) : [];
}
export function nextSessionCommandSequence(...args) { return scopedClient().nextSessionCommandSequence(...args); }
export function writeProjectedSnapshotWithCommand(...args) { return scopedClient().writeProjectedSnapshotWithCommand(...args); }
export function writeProjectedSnapshotWithReverseCommand(...args) { return scopedClient().writeProjectedSnapshotWithReverseCommand(...args); }
export function writeServerSnapshotIfRevision(...args) { return scopedClient().writeServerSnapshotIfRevision(...args); }
export function readReverseTargetContext(...args) { return scopedClient().readReverseTargetContext(...args); }
export function cancelPendingOutboxCommand(...args) { return scopedClient().cancelPendingOutboxCommand(...args); }
export function reconcileOutboxCommand(...args) { return scopedClient().reconcileOutboxCommand(...args); }

// Small read-only catalog/lobby snapshots, with account scope and freshness.
// The durable operations themselves always use IndexedDB.
export function readViewCache(key) {
  if (!currentScopeUsable()) return null;
  try {
    const entry = JSON.parse(localStorage.getItem("poker-view-v1:" + accountScope() + ":" + key));
    return entry && Date.now() - entry.at < 7 * 86400000 ? entry.data : null;
  } catch { return null; }
}
export function writeViewCache(key, data, scope) {
  if (!scope || scope !== accountScope() || !currentScopeUsable()) return;
  try { localStorage.setItem("poker-view-v1:" + scope + ":" + key, JSON.stringify({ at: Date.now(), data })); } catch {}
}
