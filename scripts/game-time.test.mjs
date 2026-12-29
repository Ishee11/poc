import assert from "node:assert/strict";
import test from "node:test";
import { playedStartAt, playedFinishAt, playedOperationAt, replayOccurredAt } from "../web/js/game-time.js";
import { normalizeSession, snapshotFromServerResults } from "../web/js/session-cache.js";
import { createPendingCommand, projectSessionCommand, reconcileSessionOperationAcknowledgement } from "../web/js/session-projection.js";
import { lifecycleCommand, newLocalSession, finishLocalSnapshot, acknowledgeLifecycle } from "../web/js/local-session-lifecycle.js";
import { sendPersistedCommand } from "../web/js/offline-sync.js";
import { state } from "../web/js/state.js";
import { readViewCache } from "../web/js/scoped-local-db.js";
globalThis.window = { location: { origin: "https://example.test" } };
const { rememberLocalGame } = await import("../web/js/ui/lobby.js");
const sid="fixture-game", pid="fixture-player", rid="fixture-request";
const startAt="2026-12-28T13:45:00.000Z", buyAt="2026-12-28T13:50:00.000Z", finishAt="2026-12-28T14:15:00.000Z";
const recordedAt="2026-12-29T00:00:00.000Z";
const localStart = () => newLocalSession({sessionId:sid, chipRate:1, bigBlind:10, currency:"RUB", now:startAt});
const startCommand = () => lifecycleCommand("start_session",sid,1,{client_id:sid,chip_rate:1,big_blind:10,currency:"RUB"},rid,startAt);
const dateInGameZone = value => new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Vladivostok",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(value));

test("midnight local game dates remain distinct from authoritative receipt times in cache and lobby", () => {
  const raw = { session_id:sid,status:"finished",chip_rate:1,big_blind:10,currency:"RUB",created_at:recordedAt,finished_at:recordedAt,
    started_occurred_at:startAt,finished_occurred_at:finishAt,total_buy_in:0,total_cash_out:0,total_chips:0,can_mutate:true };
  const op = { id:"op", type:"buy_in", player_id:pid, chips:10, created_at:recordedAt, occurred_at:buyAt };
  const snap=snapshotFromServerResults({sessionId:sid,sessionResult:{ok:true,body:raw},
    playersResult:{ok:true,body:[]},operationsResult:{ok:true,body:[op]},cachedAt:recordedAt});
  assert.equal(snap.session.createdAt, recordedAt);
  assert.equal(snap.session.finishedAt, recordedAt);
  assert.equal(snap.operations[0].created_at, recordedAt);
  assert.equal(playedStartAt(snap.session),startAt);
  assert.equal(playedFinishAt(snap.session),finishAt);
  assert.equal(playedOperationAt(snap.operations[0]),buyAt);
  assert.equal(dateInGameZone(playedStartAt(snap.session)),"2026-12-28");
  assert.equal(dateInGameZone(playedFinishAt(snap.session)),"2026-12-29");
  assert.equal(playedStartAt({session_created_at:recordedAt,started_occurred_at:startAt}), startAt);
  const storage=new Map();globalThis.localStorage={setItem:(k,v)=>storage.set(k,v),getItem:k=>storage.get(k)};
  // Lobby view cache also retains authoritative receipt fields for ordering.
  state.authUiEnabled=false;state.authChecked=true;
  rememberLocalGame(snap,"public");
  const row=readViewCache("sessions:"+JSON.stringify([0,state.overviewSessionsPageSize,"all"]),"public")[0];
  assert.equal(row.created_at,recordedAt);
  assert.equal(playedStartAt(row),startAt);
  assert.equal(playedFinishAt(row),finishAt);
});

test("confirmed timestamp metadata is optional and unavailable legacy metadata falls back without corrupting ordering",()=>{
  for(const alternate of [undefined,null,"bad date",""]) {
    const old=normalizeSession({id:sid,created_at:recordedAt,finished_at:recordedAt,started_occurred_at:alternate,finished_occurred_at:alternate});
    assert.equal(playedStartAt(old),recordedAt);
    assert.equal(playedFinishAt(old),recordedAt);
    assert.equal(playedOperationAt({created_at:recordedAt,occurred_at:alternate}),recordedAt);
  }
  const legacyStart=acknowledgeLifecycle(localStart(),startCommand(),{ok:true,body:{session_id:sid}});
  assert.equal(legacyStart.session.startTimeUnverified,true);
  const a=acknowledgeLifecycle(localStart(),startCommand(),{ok:true,body:{session_id:sid,created_at:recordedAt,started_occurred_at:startAt}});
  assert.equal(a.session.startTimeUnverified,false);
  const f=finishLocalSnapshot(a,finishAt);
  const cmd=lifecycleCommand("finish_session",sid,2,{session_id:sid},"finish",finishAt);
  const done=acknowledgeLifecycle(f,cmd,{ok:true,body:{finished_at:recordedAt,finished_occurred_at:finishAt}});
  assert.equal(done.session.createdAt,recordedAt);
  assert.equal(done.session.finishedAt,recordedAt);
  assert.equal(playedStartAt(done.session),startAt);
  assert.equal(playedFinishAt(done.session),finishAt);
});

test("reconciliation retains accepted event time separately from immutable acknowledgement receipt",()=>{
  const {projectionCommand,outboxCommand} = createPendingCommand({kind:"buy_in",sessionId:sid,playerId:pid,chips:10,requestId:rid,
    createdAt:buyAt,sequence:2,provisionalOperationId:"local-id",
    payload:{session_id:sid,player_id:pid,chips:10,request_id:rid}});
  const projected=projectSessionCommand({...localStart(),players:[{player_id:pid,name:"Fixture",buy_in:0,cash_out:0,profit_chips:0,profit_money:0,in_game:false}]},projectionCommand);
  const ack={request_id:rid,session_id:sid,operation_id:"remote-id",type:"buy_in",player_id:pid,chips:10,created_at:recordedAt};
  const confirmed=reconcileSessionOperationAcknowledgement(projected,outboxCommand,{...ack,occurred_at:buyAt});
  const fallback=reconcileSessionOperationAcknowledgement(projected,outboxCommand,ack);
  assert.equal(confirmed.operations[0].id,"remote-id");
  assert.equal(confirmed.operations[0].created_at,recordedAt);
  assert.equal(playedOperationAt(confirmed.operations[0]),buyAt);
  assert.equal(confirmed.cached_at,recordedAt);
  assert.equal(playedOperationAt(fallback.operations[0]),recordedAt);
  assert.equal(confirmed.session.totalChips,fallback.session.totalChips);
});

test("stored commands send original UTC event time only to timestamp-enabled versioned APIs, with stable business payload on retries and rollback", async()=>{
  const api=await import("../web/js/api.js"), sent=[];
  globalThis.fetch=async(url,options)=>{sent.push({path:new URL(url).pathname,body:JSON.parse(options.body),account:new Headers(options.headers).get("X-Poker-Account")});return new Response("{}",{status:200})};
  const commands=[startCommand(),
    lifecycleCommand("create_player",sid,2,{name:"Fixture",client_id:pid},"player",startAt),
    lifecycleCommand("buy_in",sid,3,{session_id:sid,player_id:pid,chips:10},"buy",buyAt),
    lifecycleCommand("reverse_operation",sid,4,{target_operation_id:"target"},"reverse",buyAt),
    lifecycleCommand("cash_out",sid,5,{session_id:sid,player_id:pid,chips:10},"cash",finishAt),
    lifecycleCommand("finish_session",sid,6,{session_id:sid},"finish",finishAt)];
  for(const cmd of commands) {
    const index=sent.length, saved=JSON.parse(JSON.stringify(cmd)); // version 1 outbox already contains created_at
    await sendPersistedCommand(saved,"A",api,{timestampVersion:1});
    await sendPersistedCommand(saved,"A",api,{timestampVersion:0}); // downgrade
    await sendPersistedCommand(saved,"A",api,{timestampVersion:1}); // upgrade
    const [first,previous,last]=sent.slice(index);
    assert.deepEqual(first,last);
    assert.equal(first.account,"A");
    assert.ok(first.path.startsWith("/offline/v1/"));
    assert.equal(first.body.occurred_at,cmd.kind==="create_player"?undefined:cmd.created_at);
    const {occurred_at,...business}=first.body;
    assert.deepEqual(previous.body,business);
    assert.deepEqual(business,cmd.payload);
    assert.deepEqual(saved,cmd);
  }
  assert.equal(replayOccurredAt("2026-12-28 23:30:00"),undefined);
  assert.equal(replayOccurredAt("malformed"),undefined);
  assert.equal(replayOccurredAt("2026-12-28T23:45:00+10:00"),startAt);
  await api.buyIn({sessionId:sid,playerId:pid,chips:10,requestId:"online",occurredAt:buyAt});
  assert.equal(sent.at(-1).path,"/operations/buy-in");
  assert.equal(sent.at(-1).body.occurred_at,undefined);
});
