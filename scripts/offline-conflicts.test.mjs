import {test} from 'node:test';
import assert from 'node:assert/strict';
import {FakeIndexedDBFactory} from './test-support/fake-indexeddb.mjs';
import {createLocalDatabaseClient} from '../web/js/offline-db.js';
import {verifiedLedgerSnapshot, reviewableFinish, resolveRejectedFinish, conflictJournal} from '../web/js/offline-conflicts.js';

const sessionId='table', ts='2026-12-29T01:00:00Z';
const serverResponse = () => ({status:200,ok:true,body:{session:{session_id:sessionId, status:'active', chip_rate:1,big_blind:2, currency:'RUB',
  created_at:ts,total_buy_in:2100,total_cash_out:2000,total_chips:100,can_mutate:true},
  players:[{player_id:'p',name:'P',buy_in:2100,cash_out:2000,profit_chips:-100,profit_money:-100}],
  operations:[{id:'one',type:'buy_in',player_id:'p',chips:100,created_at:ts}]}});
const snapshot=()=>({session_id:sessionId, session:{id:sessionId,status:'finished',localFinishPending:true,totalBuyIn:2000,totalCashOut:2000,totalChips:0},
  local_revision:7,cached_at:ts,last_server_refresh_status:'local',players:[],operations:[],expenses:[{id:'historic'}]});
const command=()=>({request_id:'req',session_id:sessionId,sequence:2,kind:'finish_session',status:'conflict',created_at:ts,
  last_attempt_at:ts,attempts:1,dispatch_count:1,next_attempt_at:null,last_error_kind:'domain',last_error_details:{status:409,code:'session_not_balanced',details:{remaining_chips:100}},payload:{session_id:sessionId,request_id:'req'}});
async function setup(){const factory=new FakeIndexedDBFactory(),client=createLocalDatabaseClient({indexedDBFactory:factory,broadcastChannelFactory:null});
  await client.writeProjectedSnapshotWithCommand(snapshot(),command());
  const review=await client.readReverseTargetContext(sessionId); const server=verifiedLedgerSnapshot(sessionId,serverResponse(),review.snapshot);
  return {factory,sessionId,client,review,server,loadLedger:async()=>serverResponse(),isCurrent:()=>true,confirmedRequestId:'req'};}
async function audit(client){const db=await client.open();const r=db.transaction(['sync_state'],'readonly').objectStore('sync_state').get('rejected_finish:req');
  return await new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});}
test('specific explicit finish rejection + fresh agreed ledger → atomic audit, restore active table, notify other tabs',async()=>{
  const c=await setup();const seen=[];c.client.subscribeLocalRuntimeChanges(e=>seen.push(e.detail));const result=await resolveRejectedFinish(c);
  assert.equal(result.requestId,'req'); assert.equal(result.snapshot.session.totalChips,100);assert.equal(result.snapshot.session.localFinishPending,undefined);
  assert.equal(result.snapshot.local_revision,8);assert.deepEqual(result.snapshot.expenses,[{id:'historic'}]);assert.equal((await c.client.listSessionProjectionCommands(sessionId)).length,0);
  const a=await audit(c.client);assert.deepEqual(a.command,command());assert.deepEqual(a.previous_snapshot,snapshot());assert.deepEqual(a.server_snapshot,result.snapshot);
  assert.equal(a.decision,'user_archived_rejected_finish');assert.equal(seen[0]?.type,'reviewed_conflict_resolved');
  assert.equal(await resolveRejectedFinish(c),null); // double click/duplicate review cannot archive twice
});
test('never clear unknown outcome, authorization, duplicate/mismatch, expired send lease, prior retry, or dependent operations',async()=>{
  const c=await setup();
  const fields=[{status:'sending'},{status:'blocked'},{status:'pending'},{attempts:2},{dispatch_count:2},{dispatch_count:undefined},
    {last_error_kind:'timeout'},{last_error_kind:'authorization'}, {last_error_details:{status:409,code:'idempotency_payload_mismatch'}},
    {last_error_details:{status:0,code:'invalid_local_command'}},{last_error_details:{status:500,code:'session_not_balanced'}}];
  for(const f of fields) assert.equal(reviewableFinish({...c.review,commands:[{...command(),...f}]},c.server),null,JSON.stringify(f));
  assert.equal(reviewableFinish({...c.review,commands:[command(),{...command(),status:'pending',attempts:0}]},c.server),null);
  for (const patch of [{confirmedRequestId:''},{confirmedRequestId:'typo'},{isCurrent:()=>false},{loadLedger:async()=>({ok:false,status:403})},
    {loadLedger:async()=>{const r=serverResponse();r.body.players[0].name='changed';return r;}}]) assert.equal(await resolveRejectedFinish({...c,...patch}),null);
  assert.deepEqual(await c.client.listSessionProjectionCommands(sessionId),[command()]);assert.equal(await audit(c.client),undefined);
});
test('ledger must be complete, scoped to this table, authorized and well formed; no balances inferred',()=>{
  for(const mutate of [r=>r.status=204,r=>r.body.base='delta',r=>delete r.body.session.total_buy_in,r=>r.body.session.total_chips=333,
    r=>r.body.session.session_id='another',r=>delete r.body.session.can_mutate,r=>r.body.players.push(r.body.players[0]),r=>r.body.operations.push(r.body.operations[0])]) {
    const r=serverResponse();mutate(r);assert.equal(verifiedLedgerSnapshot(sessionId,r,snapshot()),null);}
  const r=serverResponse();r.body.session.can_mutate=false;
  assert.equal(reviewableFinish({snapshot:snapshot(),commands:[command()]},verifiedLedgerSnapshot(sessionId,r,snapshot())),null);
});
test('concurrent queue additions or revisions veto resolution before writes',async()=>{
  const c=await setup();const next={...command(),request_id:'next',sequence:3,status:'pending',attempts:0};
  await c.client.writeProjectedSnapshotWithCommand(snapshot(),next);assert.equal(await resolveRejectedFinish(c),null);assert.equal((await c.client.listSessionProjectionCommands(sessionId)).length,2);
  const d=await setup();await d.client.writeServerSnapshot({...snapshot(),local_revision:8});assert.equal(await resolveRejectedFinish(d),null);assert.equal(await audit(d.client),undefined);
});
test('storage failure rolls back ALL three stores; foreign-table records are preserved on success',async()=>{
  for(const store of ['sync_state','session_snapshots']) {const c=await setup();c.factory.failNextPut(store);await assert.rejects(resolveRejectedFinish(c),/Injected/);
    assert.deepEqual(await c.client.listSessionProjectionCommands(sessionId),[command()]);assert.deepEqual(await c.client.readSessionSnapshot(sessionId),snapshot());assert.equal(await audit(c.client),undefined);}
  const c=await setup();const s={...snapshot(),session_id:'other'};const q={...command(),request_id:'otherq',session_id:'other'};
  await c.client.writeProjectedSnapshotWithCommand(s,q);assert.ok(await resolveRejectedFinish(c));assert.deepEqual(await c.client.listSessionProjectionCommands('other'),[q]);
});
test('journal explicitly labels local and server totals and excludes extra fields, other sessions, and transport headers',async()=>{
  const c=await setup();c.review.commands[0].payload.cookie='secret';c.review.commands[0].last_error_details.secret='secret';c.review.commands.push({...command(),session_id:'private table'});
  const j=conflictJournal(sessionId,c.review,c.server);assert.equal(j.commands.length,1);assert.equal(j.local_projection.totalChips,0);assert.equal(j.server_at_read.totalChips,100);
  assert.ok(!JSON.stringify(j).includes('secret'));assert.ok(!JSON.stringify(j).includes('private table'));
});

test('lost send lease cannot look like the first dispatch even when attempts was never persisted',async()=>{
  const factory=new FakeIndexedDBFactory(),client=createLocalDatabaseClient({indexedDBFactory:factory,broadcastChannelFactory:null});
  const raw={...command(),status:'pending',attempts:0,last_attempt_at:null,last_error_kind:null,last_error_details:null};delete raw.dispatch_count;
  await client.writeProjectedSnapshotWithCommand(snapshot(),raw);
  const claim1=await client.claimNextReplayCommand({now:ts,leaseTimeoutMs:30_000}); assert.equal(claim1.command.dispatch_count,1);
  const claim2=await client.claimNextReplayCommand({now:'2026-12-29T01:01:00Z',leaseTimeoutMs:30_000}); assert.equal(claim2.command.attempts,0);assert.equal(claim2.command.dispatch_count,2);
  await client.blockOutboxCommand({requestId:'req',attempts:1,lastAttemptAt:claim2.command.last_attempt_at,errorKind:'domain',conflict:true,errorDetails:command().last_error_details,expectedDispatchCount:claim2.command.dispatch_count,expectedLastAttemptAt:claim2.command.last_attempt_at});
  const review=await client.readReverseTargetContext(sessionId);assert.equal(review.commands[0].status,'conflict');assert.equal(reviewableFinish(review,verifiedLedgerSnapshot(sessionId,serverResponse(),review.snapshot)),null);
});
test('ledger totals must equal players; a tie in player ranks can arrive in either Go map order without vetoing review',async()=>{
  const c=await setup(), r=serverResponse();r.body.players=[];
  assert.equal(verifiedLedgerSnapshot(sessionId,r,snapshot()),null);
  const valid=serverResponse();Object.assign(valid.body.players[0],{buy_in:2050,profit_chips:-50,profit_money:-50});valid.body.players.push({...valid.body.players[0],player_id:'other',buy_in:50,cash_out:0});
  const first=verifiedLedgerSnapshot(sessionId,valid,snapshot());valid.body.players.reverse();
  assert.ok(await resolveRejectedFinish({...c,server:first,loadLedger:async()=>valid}));
});

test("conflict presentation never treats an unverified response as a server balance", async()=>{
  const {isDomainConflict,rejectedFinishRemaining}=await import('../web/js/offline-conflicts.js');
  const base={frozen:true,errorKind:'domain',blockedCount:1,
    errorDetails:{status:409,code:'session_not_balanced',details:{remaining_chips:100}}};
  assert.equal(isDomainConflict(base),true);
  assert.equal(rejectedFinishRemaining(base),100);
  for(const q of [null,{...base,errorKind:'authorization'},{...base,blockedCount:0},{...base,frozen:false},
    {...base,errorDetails:{...base.errorDetails,status:503}},
    {...base,errorDetails:{...base.errorDetails,code:'invalid_local_command'}},
    {...base,errorDetails:{...base.errorDetails,details:{remaining_chips:'100'}}},
    {...base,errorDetails:{...base.errorDetails,details:{remaining_chips:0}}},
    {...base,errorDetails:{...base.errorDetails,details:{remaining_chips:NaN}}},
    {...base,errorDetails:null}]) assert.equal(rejectedFinishRemaining(q),null);
});
