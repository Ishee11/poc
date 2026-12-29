import assert from 'node:assert/strict';
import test from 'node:test';
import {FakeIndexedDBFactory} from './test-support/fake-indexeddb.mjs';
import {createLocalDatabaseClient} from '../web/js/offline-db.js';
import {lifecycleCommand,newLocalSession,acknowledgeLifecycle} from '../web/js/local-session-lifecycle.js';
import {createOutboxReplay,REPLAY_STATUSES} from '../web/js/offline-sync.js';
import {createPendingCommand,projectSessionCommand,classifyReverseTarget,cancelPendingSessionCommandProjection,REVERSE_TARGET_KINDS} from '../web/js/session-projection.js';

const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ts='2026-12-29T02:00:00.000Z', t0=Date.parse(ts), iso=delta=>new Date(t0+delta).toISOString();
const db=(factory=new FakeIndexedDBFactory(),name='fixture')=>createLocalDatabaseClient({indexedDBFactory:factory,broadcastChannelFactory:null,name});
async function start(client,id,rid,at=ts) {
  const snapshot=newLocalSession({sessionId:id,chipRate:1,bigBlind:5,currency:'RUB',now:at});
  const command=lifecycleCommand('start_session',id,1,{client_id:id,chip_rate:1,big_blind:5,currency:'RUB'},rid,at);
  await client.writeLocalSessionBatch(snapshot,[command],null);
  return {snapshot,command};
}
function lease(claim) {return {expectedDispatchCount:claim.command.dispatch_count,expectedLastAttemptAt:claim.command.last_attempt_at};}
function accepted(command) {return {ok:true,status:200,errorKind:'none',body:{session_id:command.session_id}};}
async function ack(client,command,result) {
  const previous=await client.readSessionSnapshot(command.session_id);
  return client.reconcileOutboxCommand({requestId:command.request_id,sessionId:command.session_id,
    snapshot:acknowledgeLifecycle(previous,command,result),expectedLocalRevision:previous.local_revision,acknowledgement:result.body});
}
async function claim(client,at=ts) {return client.claimNextReplayCommand({now:at,leaseTimeoutMs:30_000});}

function op(kind,seq,chips,id,player='a') {
  return createPendingCommand({kind,sessionId:A,playerId:player,chips,requestId:id,sequence:seq,createdAt:iso(seq*100),
    provisionalOperationId:`local-${id}`,payload:{session_id:A,player_id:player,chips,request_id:id}});
}

// Synthetic regression: other chips make the aggregate balance look valid,
// but removing A's only buy-in would leave a cash-out with no player in game.
test('dependent cancellation is refused atomically; reverse chronological undo is valid',async()=>{
  const client=db();
  const base={...newLocalSession({sessionId:A,chipRate:1,bigBlind:5,currency:'RUB',now:ts}),
    session:{id:A,status:'active',chipRate:1,totalBuyIn:1000,totalCashOut:0,totalChips:1000},
    players:[{player_id:'a',name:'A',buy_in:0,cash_out:0,in_game:false},{player_id:'b',name:'B',buy_in:1000,cash_out:0,in_game:true}]};
  await client.writeServerSnapshot(base);
  const buy=op('buy_in',1,500,'buy'), cash=op('cash_out',2,100,'cash');
  const first=projectSessionCommand(base,buy.projectionCommand),second=projectSessionCommand(first,cash.projectionCommand);
  await client.writeProjectedSnapshotWithCommand(first,buy.outboxCommand,undefined,base.local_revision);
  await client.writeProjectedSnapshotWithCommand(second,cash.outboxCommand,undefined,first.local_revision);
  const context=await client.readReverseTargetContext(A);
  assert.equal(classifyReverseTarget(context.snapshot,context.commands,'local-buy').kind,REVERSE_TARGET_KINDS.DEPENDENT_COMMANDS);
  // Even if a stale UI bypasses classification and proposes the old incorrect
  // projection, the IDB transaction must veto it.
  const wrong=cancelPendingSessionCommandProjection(second,{...buy.outboxCommand,cancelled_at:iso(1000)});
  assert.equal(await client.cancelPendingOutboxCommand({requestId:'buy',sessionId:A,snapshot:wrong,expectedLocalRevision:second.local_revision,cancelledAt:iso(1000)}),false);
  assert.deepEqual(await client.readSessionSnapshot(A),second);
  assert.deepEqual(await client.listSessionProjectionCommands(A),[buy.outboxCommand,cash.outboxCommand]);
  const afterCash=cancelPendingSessionCommandProjection(second,{...cash.outboxCommand,cancelled_at:iso(1001)});
  assert.equal(await client.cancelPendingOutboxCommand({requestId:'cash',sessionId:A,snapshot:afterCash,expectedLocalRevision:second.local_revision,cancelledAt:iso(1001)}),true);
  const afterBuy=cancelPendingSessionCommandProjection(afterCash,{...buy.outboxCommand,cancelled_at:iso(1002)});
  assert.equal(await client.cancelPendingOutboxCommand({requestId:'buy',sessionId:A,snapshot:afterBuy,expectedLocalRevision:afterCash.local_revision,cancelledAt:iso(1002)}),true);
  assert.equal(afterBuy.session.totalChips,1000);
  assert.deepEqual(await client.listSessionProjectionCommands(A),[]);
});

test('expired lease cannot poison a newer sending lease, which remains recoverable',async()=>{
  const factory=new FakeIndexedDBFactory(), left=db(factory), right=db(factory);
  await start(left,A,'r1');
  const first=await claim(left), second=await claim(right,iso(31_000));
  assert.equal(first.command.dispatch_count,1);assert.equal(second.command.dispatch_count,2);
  assert.equal(await left.retryOutboxCommand({requestId:'r1',...lease(first),attempts:1,lastAttemptAt:iso(32_000),nextAttemptAt:iso(33_000),errorKind:'timeout'}),null);
  assert.equal(await left.blockOutboxCommand({requestId:'r1',...lease(first),attempts:1,lastAttemptAt:iso(32_000),errorKind:'domain',errorDetails:{status:409,code:'synthetic'},conflict:true}),null);
  assert.equal((await right.listSessionProjectionCommands(A))[0].dispatch_count,2);
  assert.equal((await right.readSessionQueueStatus(A)).headStatus,'sending');
  const third=await claim(left,iso(62_000));
  assert.equal(third.command.dispatch_count,3); assert.equal(third.command.request_id,second.command.request_id);
  assert.equal(await ack(left,third.command,accepted(third.command)),true);
  assert.equal(await left.blockOutboxCommand({requestId:'r1',...lease(second),attempts:1,lastAttemptAt:iso(63_000),errorKind:'domain',conflict:true}),null);
  assert.deepEqual(await right.listSessionProjectionCommands(A),[]);
});

test('domain rejection freezes only its table; an independent session drains in the same pass',async()=>{
  const client=db(); await start(client,A,'r1');await start(client,B,'r2',iso(100));
  const sent=[],states=[];const replay=createOutboxReplay({store:client,now:()=>t0+1000,send:async cmd=>{
    sent.push(cmd.request_id);return cmd.request_id==='r1'?{ok:false,status:409,errorKind:'domain',body:{error:'session_not_active'}}:accepted(cmd);
  },reconcile:(cmd,result)=>ack(client,cmd,result),onStatus:s=>states.push(s)});
  await replay.requestReplay(); replay.dispose();
  assert.deepEqual(sent,['r1','r2']);
  assert.equal(states.at(-1).status,REPLAY_STATUSES.DOMAIN_BLOCKED);
  assert.equal(states.at(-1).sessionStatuses[0].sessionId,A);
  assert.equal((await client.readSessionQueueStatus(A)).frozen,true);
  assert.equal((await client.readSessionQueueStatus(B)).blockedCount,0);
  assert.equal((await client.readSessionQueueStatus(B)).headStatus,'idle');
  assert.equal((await client.readSessionSnapshot(B)).session.localStartPending,undefined);
  const prev=await client.readSessionSnapshot(A); const command=lifecycleCommand('finish_session',A,2,{session_id:A},'r3',iso(1000));
  await assert.rejects(client.writeLocalSessionBatch({...prev,local_revision:prev.local_revision+1},[command],prev.local_revision),e=>e.code==='session_queue_frozen');
  assert.equal((await client.listSessionProjectionCommands(A)).length,1);
  const rejectedBuy=op('buy_in',2,10,'later');
  await assert.rejects(client.writeProjectedSnapshotWithCommand({...prev,local_revision:prev.local_revision+1},rejectedBuy.outboxCommand,undefined,prev.local_revision),e=>e.code==='session_queue_frozen');
  assert.deepEqual(await client.readSessionSnapshot(A),prev);
});

test('retry delays release other sessions and schedule only the nearest eligible wake',async()=>{
  const client=db(); await start(client,A,'r1');await start(client,B,'r2',iso(100));
  // A is already in a longer backoff; B encounters a shorter one during forced
  // reconnect. Both must be attempted once and wake at B's shorter deadline.
  let first=await claim(client); await client.retryOutboxCommand({requestId:'r1',...lease(first),attempts:5,lastAttemptAt:iso(1),nextAttemptAt:iso(20_000),errorKind:'timeout'});
  const sent=[],timers=[];const replay=createOutboxReplay({store:client,now:()=>t0+1000,random:()=>0.5,
    setTimeoutImpl:(fn,delay)=>{timers.push(delay);return timers.length;},clearTimeoutImpl:()=>{},
    send:async cmd=>{sent.push(cmd.request_id);return {ok:false,status:0,errorKind:'network'};},reconcile:()=>assert.fail('retry must not acknowledge')});
  await replay.requestReplay({allowEarlyRetry:true}); replay.dispose();
  assert.deepEqual(sent,['r1','r2']);
  assert.deepEqual(timers,[1000]);
  assert.equal((await client.readSessionQueueStatus(A)).nextAttemptAt,iso(31_000));
  assert.equal((await client.readSessionQueueStatus(B)).nextAttemptAt,iso(2000));
});

test('401 pauses the account until verified release, whereas 403 freezes one game and is not released',async()=>{
  for(const status of [401,403]){
    const client=db();await start(client,A,'r1');await start(client,B,'r2',iso(100));
    const sent=[];let denied=true;const replay=createOutboxReplay({store:client,now:()=>t0+2000,send:async cmd=>{
      sent.push(cmd.request_id);return cmd.request_id==='r1'&&denied?{ok:false,status,errorKind:'authorization',body:{error:status===401?'unauthorized':'forbidden'}}:accepted(cmd);
    },reconcile:(cmd,result)=>ack(client,cmd,result)});
    await replay.requestReplay();
    if(status===401){
      assert.deepEqual(sent,['r1']); await replay.requestReplay({allowEarlyRetry:true}); assert.deepEqual(sent,['r1']);
      denied=false;assert.equal(await client.releaseAuthorizationBlockedCommands(),1);
      await replay.requestReplay({allowEarlyRetry:true});assert.deepEqual(sent,['r1','r1','r2']);
    }else{
      assert.deepEqual(sent,['r1','r2']);assert.equal(await client.releaseAuthorizationBlockedCommands(),0);
      const a=await client.readSessionQueueStatus(A);assert.equal(a.errorDetails.status,403);assert.equal(a.errorKind,'domain');assert.equal(a.frozen,true);
    }
    replay.dispose();
  }
});

test('legacy 403 remains frozen, per-account statuses and journal preserve all queued tables; write probe detects failure',async()=>{
  const factory=new FakeIndexedDBFactory(),client=db(factory,'account-A'),other=db(factory,'account-B');
  const {snapshot,command}=await start(client,A,'r1');await start(other,B,'other-private');
  // Old release left these fields in IDB. Neither a new claim nor sign-in
  // may mistake an authenticated forbidden operation for expired login.
  await client.writeProjectedSnapshotWithCommand(snapshot,{...command,status:'blocked',last_error_kind:'authorization',last_error_details:{status:403,code:'forbidden'}});
  assert.equal(await client.releaseAuthorizationBlockedCommands(),0);
  assert.equal((await client.readSessionQueueStatus(A)).errorKind,'domain');
  assert.equal((await client.listPendingSessionSnapshots())[0].session_id,A);
  assert.deepEqual((await client.readOutboxSessionJournal()).map(x=>[x.sessionId,x.commands[0].request_id]),[[A,'r1']]);
  assert.equal((await client.readSessionQueueStatus(B)).pendingCount,0);
  const before=await client.readOutboxSessionJournal();
  assert.equal(await client.probeStorageWritable(),true);factory.failNextPut('sync_state');
  await assert.rejects(client.probeStorageWritable());
  assert.deepEqual(await client.readOutboxSessionJournal(),before);
});

test('account database instance identity is durable, immutable, scoped, and detects replacement with an empty DB',async()=>{
  const factory=new FakeIndexedDBFactory(),one=db(factory,'account-A'),two=db(factory,'account-A'),other=db(factory,'account-B');
  assert.equal(await one.readStorageInstanceId(),null);
  assert.equal(await one.ensureStorageInstanceId('instance-left'),'instance-left');
  assert.equal(await two.ensureStorageInstanceId('instance-right'),'instance-left');
  assert.equal(await two.readStorageInstanceId(),'instance-left');
  assert.equal(await other.readStorageInstanceId(),null);
  factory.failNextPut('sync_state');
  await assert.rejects(other.ensureStorageInstanceId('other-instance'));
  assert.equal(await other.readStorageInstanceId(),null);
  // New replacement DB with exactly the same scope/name and no identity.
  const replacement=db(new FakeIndexedDBFactory(),'account-A');
  assert.equal(await replacement.readStorageInstanceId(),null);
});

test('unknown and malformed persisted outbox rows freeze all reads and sends without changing raw data',async()=>{
  const factory=new FakeIndexedDBFactory(),client=db(factory,'unknown-format');
  const {command,snapshot}=await start(client,A,'r1');
  // Simulate downgrade and damage, including a row absent from the
  // session/sequence index. Keep full synthetic raw records for recovery.
  const unknown={...command,request_id:'vnext',sequence:2,kind:'future_action',payload:{request_id:'vnext',opaque:'synthetic'}};
  const malformed={request_id:'malformed',kind:'buy_in',payload:{opaque:'synthetic'}};
  const missingLease={...command,request_id:'missing-lease',sequence:3,status:'sending',last_attempt_at:null};
  factory.seed('unknown-format','outbox',unknown);factory.seed('unknown-format','outbox',malformed);
  factory.seed('unknown-format','outbox',missingLease);
  const raw=name=>[...factory.databases.get('unknown-format').stores.get(name).records.values()].map(x=>structuredClone(x.value));
  const before=raw('outbox'),snapshotBefore=raw('session_snapshots');
  const integrityError=e=>e.code==='outbox_integrity_failed'&&e.invalidCount===3;
  const readers=[()=>client.open(),()=>client.countPendingAndBlockedCommands(),()=>client.countPendingAndBlockedCommands(B),
    ()=>client.listOutboxSessionStatuses(),()=>client.readSessionQueueStatus(A),()=>client.readReplayDiagnostics(),
    ()=>client.readOutboxSessionJournal(),()=>client.listPendingSessionSnapshots(),()=>client.listSessionProjectionCommands(A),
    ()=>client.listPendingLifecycleSnapshots(),()=>client.readSessionSnapshot(A),()=>client.readStorageInstanceId(),()=>client.probeStorageWritable(),()=>claim(client)];
  for(const read of readers)await assert.rejects(read(),integrityError);
  const next={...snapshot,local_revision:snapshot.local_revision+1};
  await assert.rejects(client.writeServerSnapshotIfRevision(next,snapshot.local_revision),integrityError);
  await assert.rejects(client.deleteCleanSessionSnapshot(A),integrityError);
  await assert.rejects(client.releaseAuthorizationBlockedCommands(),integrityError);
  let sends=0;const replay=createOutboxReplay({store:client,send:()=>{sends++;return accepted(command);},reconcile:()=>assert.fail('unknown records must not replay')});
  await assert.rejects(replay.requestReplay(),integrityError);replay.dispose();assert.equal(sends,0);
  client.close();const reloaded=db(factory,'unknown-format');await assert.rejects(reloaded.open(),integrityError);
  assert.deepEqual(raw('outbox'),before);assert.deepEqual(raw('session_snapshots'),snapshotBefore);
});

test('fresh database marker survives another tab opening before instance identity; old schema has no marker',async()=>{
  const factory=new FakeIndexedDBFactory(),client=db(factory,'fresh'),other=db(factory,'fresh');
  await client.open();assert.equal(await client.wasCreatedOnOpen(),true);assert.equal(await other.wasCreatedOnOpen(),true);
  const legacy=db(factory,'old');await legacy.open();
  factory.seed('old','sync_state',{key:'schema_version',version:2,migrated_at:ts});
  assert.equal(await legacy.wasCreatedOnOpen(),false);
});

test('page suspension aborts an in-flight local write without false success and resumes the same durable queue',async()=>{
  const factory=new FakeIndexedDBFactory(),client=db(factory,'suspended-write');
  const {snapshot,command}=await start(client,A,'r1');
  const connection=await client.open(),makeTransaction=connection.transaction.bind(connection);
  let interrupted=false;
  connection.transaction=(names,mode)=>{
    const tx=makeTransaction(names,mode);
    if(mode==='readwrite'&&!interrupted){interrupted=true;queueMicrotask(()=>client.suspend());}
    return tx;
  };
  const next={...snapshot,local_revision:snapshot.local_revision+1};
  const command2=lifecycleCommand('finish_session',A,2,{session_id:A},'r2',iso(100));
  let successEvents=0;client.subscribeLocalRuntimeChanges(({detail})=>{if(detail.type==='local_projection_committed')successEvents++;});
  await assert.rejects(client.writeLocalSessionBatch(next,[command2],snapshot.local_revision),e=>e.code==='storage_suspended');
  assert.equal(successEvents,0);
  await assert.rejects(client.listSessionProjectionCommands(A),e=>e.code==='storage_suspended');
  client.resume();
  assert.deepEqual(await client.listSessionProjectionCommands(A),[command]);
  assert.deepEqual(await client.readSessionSnapshot(A),snapshot);
  await client.writeLocalSessionBatch(next,[command2],snapshot.local_revision);
  assert.equal(successEvents,1,'original EventTarget subscriber survives connection reopen');
  assert.deepEqual(await client.listSessionProjectionCommands(A),[command,command2]);
});

test('suspension cannot leak a late database open or mislabel already committed writes',async()=>{
  const client=db();
  await client.open();client.close();
  const oldOpen=client.open();const oldRejected=assert.rejects(oldOpen,e=>e.code==='storage_suspended');
  client.suspend();client.resume();
  await Promise.all([oldRejected,client.open()]);
  client.subscribeLocalRuntimeChanges(({detail})=>{if(detail.type==='local_projection_committed')client.suspend();});
  // Event emitted only after commit, even if suspension begins immediately
  // as the result is being handed back to the caller.
  const saved=await start(client,A,'committed');
  await assert.rejects(client.readSessionSnapshot(A),e=>e.code==='storage_suspended');
  client.resume();assert.deepEqual(await client.readSessionSnapshot(A),saved.snapshot);
  assert.deepEqual(await client.listSessionProjectionCommands(A),[saved.command]);
});
