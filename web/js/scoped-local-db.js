import { createLocalDatabaseClient, LOCAL_DB_NAME, SESSION_REVISION_CONFLICT_CODE } from "./offline-db.js";
import { accountScope, hasOfflineGrant } from "./offline-identity.js";
import { state } from "./state.js";
import { createRequestId } from "./network-contract.js";

const clients = new Map();
let storageEpoch=0;
export function storagePageSuspended(){return state.storageSuspended;}
function suspendedError(){return Object.assign(new Error("Local storage intentionally suspended while the page is hidden"),{code:"storage_suspended"});}
function assertStorageLive(epoch=storageEpoch){if(storagePageSuspended()||epoch!==storageEpoch)throw suspendedError();}
export function suspendScopedLocalStorage(){
  if(state.storageSuspended)return;
  state.storageSuspended=true;storageEpoch++;state.outboxQueueKnown=false;
  for(const client of clients.values())client.suspend();
}
export function resumeScopedLocalStorage(){
  if(!state.storageSuspended)return;
  for(const client of clients.values())client.resume();
  storageEpoch++;state.storageSuspended=false;
}
const knownStorageScopes = new Set(), restoredStorageScopes=new Set(), knownInstances=new Map();
// A persisted account may already have an outbox from older versions. A
// failed read is not proof of an empty queue. Never clear this conservative
// marker as an automatic side effect of an error.
const safetyKey = scope => "poker-local-storage-used-v1:" + scope;
export const STORAGE_INSTANCE_PREFIX = "poker-local-instance-v1:";
const instanceKey = scope => STORAGE_INSTANCE_PREFIX+scope;
export function noteRestoredStorageScope(scope = accountScope()) {
  if (scope?.startsWith("account:")) {knownStorageScopes.add(scope);restoredStorageScopes.add(scope);}
}
export function storageMayContainCommands(scope = accountScope()) {
  if (!scope) return false;
  if (knownStorageScopes.has(scope)) return true;
  try { return Boolean(localStorage.getItem(instanceKey(scope))) || localStorage.getItem(safetyKey(scope)) === "1"; } catch { return true; }
}
function rememberStorageUse(scope, { required = false } = {}) {
  if (!scope.startsWith("account:")) return;
  knownStorageScopes.add(scope);
  try { localStorage.setItem(safetyKey(scope), "1"); }
  catch (error) {
    if (required) { markLocalStorageFailure(error, scope); throw error; }
  }
}
export function markLocalStorageFailure(error, scope = accountScope()) {
  if (scope !== accountScope() || storagePageSuspended() || error?.code==="storage_suspended") return;
  const frozen = storageMayContainCommands(scope) || state.sessionDataSource === "cache" ||
    state.sessionPendingCount > 0 || state.sessionBlockedCount > 0;
  state.localRuntimeStatus = frozen ? "frozen" : "unavailable";
  state.storageNeedsRecovery = frozen;
  state.outboxQueueKnown = false;
  state.localRuntimeError = error instanceof Error ? error.message : "IndexedDB unavailable";
  if (typeof globalThis.window?.dispatchEvent === "function") window.dispatchEvent(new Event("poker-storage-failed"));
}
export function markStorageRecovered(scope = accountScope()) {
  if (scope !== accountScope() || storagePageSuspended()) return;
  state.localRuntimeStatus = "available";
  state.storageNeedsRecovery = false;
  state.localStorageLossDetected = false;
  state.localRuntimeError = "";
}
const durableWrites = new Set(["writeLocalSessionBatch", "writeProjectedSnapshotWithCommand", "writeProjectedSnapshotWithReverseCommand", "cancelPendingOutboxCommand", "resolveReviewedConflict"]);
const logicalErrors = error => error?.code === "storage_suspended" || error?.code === "session_queue_frozen" ||
  error?.code === SESSION_REVISION_CONFLICT_CODE ||
  error instanceof TypeError && !/index(ed)?db|storage/i.test(String(error.message)) ||
  /(?:revision changed|session changed|duplicate local command|command already exists|session mismatch)/i.test(String(error?.message));
function storageInstanceMismatch(scope) {
  if(scope===accountScope())state.localStorageLossDetected=true;
  const error=Object.assign(new Error("Local database instance no longer matches this device's previous queue"),{code:"storage_instance_mismatch"});
  markLocalStorageFailure(error,scope);
  if(scope===accountScope()){state.localRuntimeStatus="frozen";state.storageNeedsRecovery=true;state.outboxQueueKnown=false;}
  return error;
}
async function verifyInstance(scope,raw,epoch) {
  if(!scope.startsWith("account:"))return;
  let mirrored;
  try{mirrored=localStorage.getItem(instanceKey(scope));}catch(error){throw error;}
  const expected=knownInstances.get(scope)||mirrored;
  if(!expected)return; // first migration/adoption checked in initialize
  // Compare both mirrors before trusting any queue read or sending a claim.
  const stored=await raw.readStorageInstanceId();
  assertStorageLive(epoch);
  if(mirrored!==expected || stored!==expected)throw storageInstanceMismatch(scope);
}
function guardedClient(scope, raw) {
  const wrapped = {};
  for (const [name, method] of Object.entries(raw)) {
    if (typeof method !== "function" || name === "subscribeLocalRuntimeChanges" || ["close","suspend","resume"].includes(name)) {
      wrapped[name] = method;
      continue;
    }
    wrapped[name] = async (...args) => {
      const epoch=storageEpoch;
      try {
        assertStorageLive(epoch);
        if (!["open","readStorageInstanceId","ensureStorageInstanceId","probeStorageWritable"].includes(name)) await verifyInstance(scope,raw,epoch);
        assertStorageLive(epoch);
        if (durableWrites.has(name)) {
          if (scope !== accountScope() || !currentScopeUsable() || state.localRuntimeStatus === "frozen")
            throw Object.assign(new Error("Account or storage safety check failed"), {code:"session_queue_frozen"});
          rememberStorageUse(scope, {required:true});
        }
        const result = await method(...args);
        return result;
      } catch (error) {
        if (storagePageSuspended() || epoch!==storageEpoch)throw suspendedError();
        if (!logicalErrors(error)) markLocalStorageFailure(error,scope);
        throw error;
      }
    };
  }
  return Object.freeze(wrapped);
}

// Legacy unscoped database is deliberately left intact; never adopt its
// commands or private snapshots without a proved owner.
export function scopedClient(scope = accountScope()) {
  if (!scope) throw new Error("Offline identity unavailable");
  if (!clients.has(scope)) {
    const client=guardedClient(scope,createLocalDatabaseClient({ name: LOCAL_DB_NAME + "-v3-" + encodeURIComponent(scope) }));
    if(storagePageSuspended())client.suspend();
    clients.set(scope,client);
  }
  return clients.get(scope);
}

export function currentScopeUsable() {
  return Boolean(accountScope() && (state.authUser ? hasOfflineGrant() : state.authChecked));
}

export async function initializeLocalDatabase({recover=false} = {}) {
  if (storagePageSuspended() || !currentScopeUsable()) return false;
  const epoch=storageEpoch;
  if(state.localRuntimeStatus==="frozen" && !recover) return false;
  const scope = accountScope(), client = scopedClient(scope);
  await client.open();
  if(scope.startsWith("account:")){
    const mirror=localStorage.getItem(instanceKey(scope)), prior=knownInstances.get(scope)||mirror;
    const stored=await client.readStorageInstanceId();
    assertStorageLive(epoch);
    if(prior && (mirror!==prior || stored!==prior))throw storageInstanceMismatch(scope);
    if(!prior && !stored && (localStorage.getItem(safetyKey(scope))==="1" || (restoredStorageScopes.has(scope)&&await client.wasCreatedOnOpen())))throw storageInstanceMismatch(scope);
    // Upgrade from a pre-marker version with its existing database intact;
    // subsequent evictions can be distinguished from a clean migration.
    const id=stored||await client.ensureStorageInstanceId(createRequestId());
    assertStorageLive(epoch);
    localStorage.setItem(instanceKey(scope),id);
    knownInstances.set(scope,id);rememberStorageUse(scope);
  }
  if(recover) await client.probeStorageWritable();
  // An open handle is not enough: queue reads can fail while the database
  // object remains alive. Require a successful outbox transaction to unfreeze.
  await client.countPendingAndBlockedCommands();
  if (scope !== accountScope() || storagePageSuspended()||epoch!==storageEpoch) return false;
  markStorageRecovered(scope);
  return true;
}

export async function adoptStorageAfterAcknowledgement(scope=accountScope()){
  if(storagePageSuspended()||scope!==accountScope()||!currentScopeUsable()||!state.localStorageLossDetected)return false;
  const epoch=storageEpoch;
  const client=scopedClient(scope);
  await client.open();
  const id=(await client.readStorageInstanceId())||await client.ensureStorageInstanceId(createRequestId());
  await client.probeStorageWritable();
  if(storagePageSuspended()||epoch!==storageEpoch||scope!==accountScope()||!currentScopeUsable())return false;
  const previous=localStorage.getItem(instanceKey(scope));
  if(previous && previous!==id)localStorage.setItem(instanceKey(scope)+":replaced",previous);
  localStorage.setItem(instanceKey(scope),id);
  knownInstances.set(scope,id);
  // This confirms adoption of the discovered instance, NOT restoration of
  // lost data. The previous ID remains in the local marker for diagnosis.
  await client.countPendingAndBlockedCommands();
  markStorageRecovered(scope);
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

export function deleteViewCache(key,scope=accountScope()){
  if(scope!==accountScope())return;
  try{localStorage.removeItem("poker-view-v1:"+scope+":"+key);}catch{}
}
export function readViewCacheEntry(key) {
  if (!currentScopeUsable()) return null;
  try {
    const entry = JSON.parse(localStorage.getItem("poker-view-v1:" + accountScope() + ":" + key));
    return entry && Number.isFinite(entry.at) && Date.now() - entry.at < 7 * 86400000 ? entry : null;
  } catch { return null; }
}
// Append only after the player's creation command is durably saved. The
// original player ID is preserved even when the player is later cashed out.
export function rememberLocalPlayer(player, scope = accountScope()) {
  const id = player?.player_id ?? player?.id, name = player?.name ?? player?.player_name;
  if (!scope?.startsWith("account:") || scope !== accountScope() || !currentScopeUsable() ||
    typeof id !== "string" || !id || typeof name !== "string" || !name.trim()) return;
  const old = readViewCache("local-player-catalog") || [];
  const rows = [{player_id:id,name,player_name:name,...(player.localCreationSessionId?{localCreationSessionId:player.localCreationSessionId}:{})},...(Array.isArray(old)?old:[]).filter(p=>p.player_id!==id)].slice(0,1000);
  writeViewCache("local-player-catalog",rows,scope);
}
export async function readLocalPlayerCatalog(scope = accountScope()) {
  if (!scope?.startsWith("account:") || scope !== accountScope() || !currentScopeUsable()) return [];
  const cached = readViewCache("local-player-catalog");
  const rows = new Map((Array.isArray(cached)?cached:[]).map(p=>[p.player_id,p]));
  try {
    const journal = await scopedClient(scope).readOutboxSessionJournal();
    // Only the durable journal can prove that a pending creation is no longer queued.
    for (const [id,row] of rows) if(row.localCreationSessionId) rows.set(id,{player_id:id,name:row.name,player_name:row.player_name});
    for (const item of journal) for (const command of item.commands || []) {
      if (command.kind !== "create_player" || typeof command.payload?.client_id !== "string" || typeof command.payload?.name !== "string") continue;
      const id=command.payload.client_id,name=command.payload.name;
      rows.set(id,{player_id:id,name,player_name:name,localCreationSessionId:command.session_id});
    }
  } catch { /* already saved catalogue may remain available */ }
  if(scope!==accountScope() || !currentScopeUsable()) return [];
  const result=[...rows.values()];
  writeViewCache("local-player-catalog",result,scope);
  return result;
}
