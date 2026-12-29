import assert from "node:assert/strict";
import test from "node:test";
import {FakeIndexedDBFactory} from "./test-support/fake-indexeddb.mjs";
const factory=new FakeIndexedDBFactory();globalThis.indexedDB=factory;
globalThis.BroadcastChannel=undefined;
globalThis.window={location:{origin:"https://example.test"},dispatchEvent(){}};
const values=new Map();globalThis.localStorage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
const {state}=await import("../web/js/state.js");
const {accountScope,saveOfflineGrant,gameWritesSupported,canReplay}=await import("../web/js/offline-identity.js");
const {scopedClient,initializeLocalDatabase,markLocalStorageFailure,noteRestoredStorageScope,adoptStorageAfterAcknowledgement,suspendScopedLocalStorage,resumeScopedLocalStorage,STORAGE_INSTANCE_PREFIX,readLocalPlayerCatalog,rememberLocalPlayer}=await import("../web/js/scoped-local-db.js");
const {LOCAL_DB_NAME}=await import("../web/js/offline-db.js");
const {overlayPendingSessions}=await import("../web/js/ui/lobby.js");
function owner(id){
  Object.assign(state,{authUiEnabled:true,authUser:{id},authChecked:true,serverOfflineVersion:1,replayIdentityVerified:true,localRuntimeStatus:"uninitialized",localStorageLossDetected:false,
    sessionDataSource:"none",sessionPendingCount:0,sessionBlockedCount:0,outboxQueueKnown:false,localFirstSessionWritesEnabled:true});
  saveOfflineGrant(state.authUser);
  return accountScope();
}
test("clean first unavailable storage differs from damaged previously initialized scope",async()=>{
  const clean=owner("clean");
  markLocalStorageFailure(new Error("storage blocked"),clean);
  assert.equal(state.localRuntimeStatus,"unavailable");
  const used=owner("used");
  assert.equal(await initializeLocalDatabase(),true);
  const token=localStorage.getItem(STORAGE_INSTANCE_PREFIX+used);
  assert.equal(token,await scopedClient(used).readStorageInstanceId());
  assert.equal(canReplay(),true);
  markLocalStorageFailure(new Error("quota exceeded"),used);
  assert.equal(state.localRuntimeStatus,"frozen");
  assert.equal(gameWritesSupported(),false);
  assert.equal(canReplay(),false);
  assert.equal(await initializeLocalDatabase(),false);
  assert.equal(await initializeLocalDatabase({recover:true}),true);
  assert.equal(await scopedClient(used).readStorageInstanceId(),token);
  await scopedClient(used).close();
});
test("IDB-only eviction cannot silently become empty-ready; explicit adoption creates new token",async()=>{
  const scope=owner("evicted");
  await initializeLocalDatabase();
  const client=scopedClient(scope),old=await client.readStorageInstanceId();
  await client.close();
  factory.databases.delete(LOCAL_DB_NAME+"-v3-"+encodeURIComponent(scope));
  await assert.rejects(()=>initializeLocalDatabase({recover:true}),/instance/);
  assert.equal(state.localRuntimeStatus,"frozen");
  assert.equal(state.localStorageLossDetected,true);
  assert.equal(localStorage.getItem(STORAGE_INSTANCE_PREFIX+scope),old);
  assert.equal(gameWritesSupported(),false);
  assert.equal(await adoptStorageAfterAcknowledgement(scope),true);
  assert.notEqual(localStorage.getItem(STORAGE_INSTANCE_PREFIX+scope),old);
  assert.equal(localStorage.getItem(STORAGE_INSTANCE_PREFIX+scope+":replaced"),old);
  assert.equal(state.localRuntimeStatus,"available");
  await client.close();
});
test("pre-marker restored account with newly created DB requires explicit acknowledgement",async()=>{
  const scope=owner("previous-release-possibly-evicted");noteRestoredStorageScope(scope);
  await assert.rejects(()=>initializeLocalDatabase(),/instance/);
  assert.equal(state.localRuntimeStatus,"frozen");
  assert.equal(state.localStorageLossDetected,true);
  await scopedClient(scope).close();
});
test("pending lobby overlay keeps every table, overrides stale remote totals/status, respects filters",()=>{
  const server=[{session_id:"a",status:"active",total_buy_in:1},{session_id:"b",status:"active",total_buy_in:2}];
  const pending=[{session_id:"a",status:"finished",total_buy_in:7,local_pending:true},...Array.from({length:25},(_,i)=>({session_id:"p"+i,status:"active",local_pending:true}))];
  const all=overlayPendingSessions(server,pending);
  assert.equal(all.length,27);
  assert.equal(all.find(r=>r.session_id==="a").total_buy_in,7);
  const active=overlayPendingSessions(server,pending,"active");
  assert.equal(active.length,26);
  assert.equal(active.some(r=>r.session_id==="a"),false);
  assert.equal(overlayPendingSessions(server,pending,"all",false).length,2);
});
test("local player catalog is scoped; pending creation keeps exact id across other table choices",async()=>{
  const scope=owner("catalog-A");
  await initializeLocalDatabase();
  rememberLocalPlayer({player_id:"local-id",name:"Saved",localCreationSessionId:"table-A"},scope);
  // A durable journal with no pending create proves completion (or a record
  // was imported before this release); the original ID is the same.
  assert.equal((await readLocalPlayerCatalog(scope))[0].player_id,"local-id");
  const other=owner("catalog-B");
  await initializeLocalDatabase();
  assert.deepEqual(await readLocalPlayerCatalog(other),[]);
  assert.deepEqual(await readLocalPlayerCatalog(scope),[]);
  await scopedClient(scope).close();await scopedClient(other).close();
});

test("background suspension rejects every new scoped read without declaring storage loss, then reopens same instance",async()=>{
  const scope=owner("suspend-owner");await initializeLocalDatabase();
  const client=scopedClient(scope),token=await client.readStorageInstanceId();
  suspendScopedLocalStorage();
  assert.equal(state.storageSuspended,true);
  assert.equal(state.outboxQueueKnown,false);
  await assert.rejects(()=>client.listOutboxSessionStatuses(),e=>e.code==="storage_suspended");
  await assert.rejects(()=>client.open(),e=>e.code==="storage_suspended");
  assert.equal(await initializeLocalDatabase(),false);
  assert.notEqual(state.localRuntimeStatus,"frozen");
  resumeScopedLocalStorage();
  assert.equal(await initializeLocalDatabase(),true);
  assert.equal(await client.readStorageInstanceId(),token);
  assert.equal(state.localStorageLossDetected,false);
  await client.close();
});
