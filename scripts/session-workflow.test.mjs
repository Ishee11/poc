import test from "node:test";
import assert from "node:assert/strict";
import { readBuyInNominal,saveBuyInNominal,readLastSessionIntent,saveLastSessionIntent,noteSessionIntentAck,
  resolveSessionIntentOperation,noteSessionIntentUndone,makeQuickIntentGuard,quickBuyKey,makePointerIntentGate,makeSpatialQuickIntentGuard } from "../web/js/session-workflow.js";
test("nominal has no guessed default, is explicit and scoped to account and table",()=>{
  assert.equal(readBuyInNominal("account:A","t1"),null);
  for(const amount of [0,-5,1.5,NaN,Number.MAX_SAFE_INTEGER+1,"5000"])assert.equal(saveBuyInNominal("account:A","t1",amount),false);
  assert.equal(saveBuyInNominal("account:A","t1",5000),true);
  assert.equal(readBuyInNominal("account:A","t1"),5000);
  assert.equal(readBuyInNominal("account:A","t2"),null);
  assert.equal(readBuyInNominal("account:B","t1"),null);
});
test("last record identity never follows an unrelated ledger insertion",()=>{
  const scope="account:A",table="record-table";
  const requestId="my-command",op={id:"local-my-command",request_id:requestId,type:"buy_in",player_id:"A",chips:5000};
  assert.equal(saveLastSessionIntent(scope,table,{kind:"buy_in",playerId:"A",amount:5000,requestIds:[requestId]}),true);
  const remote={id:"different",type:"buy_in",player_id:"A",chips:5000};
  assert.equal(resolveSessionIntentOperation(readLastSessionIntent(scope,table),[remote,op]),op);
  assert.equal(resolveSessionIntentOperation(readLastSessionIntent(scope,table),[remote]),null);
  assert.equal(noteSessionIntentAck(scope,table,"other","different"),false);
  assert.equal(noteSessionIntentAck(scope,table,requestId,"server-op"),true);
  const server={id:"server-op",type:"buy_in",player_id:"A",chips:5000};
  assert.equal(resolveSessionIntentOperation(readLastSessionIntent(scope,table),[remote,server]),server);
  assert.equal(resolveSessionIntentOperation(readLastSessionIntent(scope,table),[remote,{...server,chips:6000}]),null);
  assert.equal(resolveSessionIntentOperation(readLastSessionIntent(scope,table),[remote,server,{type:"reversal",reference_id:"server-op"}]),null);
  assert.equal(noteSessionIntentUndone(scope,table,remote),false);
  assert.equal(noteSessionIntentUndone(scope,table,server),true);
  assert.equal(resolveSessionIntentOperation(readLastSessionIntent(scope,table),[server]),null);
  assert.equal(readLastSessionIntent("account:B",table),null);
});
test("two distinct purchases are a last-record package, never a fake one-operation undo",()=>{
  const scope="account:A",table="double-table";
  assert.equal(saveLastSessionIntent(scope,table,{kind:"buy_in",playerId:"A",amount:5000,requestIds:["x","x"]}),false);
  assert.equal(saveLastSessionIntent(scope,table,{kind:"buy_in",playerId:"A",amount:5000,requestIds:["x","y"]}),true);
  noteSessionIntentAck(scope,table,"x","server-x");
  noteSessionIntentAck(scope,table,"y","server-y");
  assert.deepEqual(readLastSessionIntent(scope,table).entries,[{requestId:"x",operationId:"server-x"},{requestId:"y",operationId:"server-y"}]);
  assert.equal(resolveSessionIntentOperation(readLastSessionIntent(scope,table),[{id:"server-y",player_id:"A",type:"buy_in",chips:5000}]),null);
});
test("rapid repeated tap is suppressed until feedback ends; different players stay independent",()=>{
  let t=1000;const guard=makeQuickIntentGuard({now:()=>t,quietMs:400});
  const a=quickBuyKey("account:A","table","A",5000),b=quickBuyKey("account:A","table","B",5000);
  const done=guard.acquire(a);
  assert.equal(guard.status(a),"saving");assert.equal(guard.acquire(a),null);
  const bDone=guard.acquire(b);assert.ok(bDone);bDone(false);
  done(true);assert.equal(guard.status(a),"saved");
  t+=399;assert.equal(guard.acquire(a),null);
  t+=1;assert.equal(guard.status(a),null);assert.ok(guard.acquire(a));
});

test("pointer identity binds the original player, amount, and action despite layout retargeting",()=>{
  let t=1000;const guard=makePointerIntentGate({now:()=>t});
  guard.down(3,"table:A:quick:5000");guard.up(3);
  assert.equal(guard.click("table:C:quick:5000"),false);
  guard.down(4,"table:A:open");guard.up(4);
  assert.equal(guard.click("table:A:quick:5000"),false);
  guard.down(5,"table:A:quick:5000");guard.up(5);
  assert.equal(guard.click("table:A:quick:10000"),false);
  guard.down(6,"table:A:open");guard.up(6);
  assert.equal(guard.click("table:A:open"),true);
  assert.equal(guard.click("table:A:open"),false,"a delayed/extra click cannot reuse a gesture");
  guard.down(7,null);guard.up(7);
  assert.equal(guard.click("table:C:quick:5000"),false,"disappearing warning cannot turn into a buy");
  guard.down(8,"table:A:open");guard.down(9,"table:C:open");guard.up(8);guard.up(9);
  assert.equal(guard.click("table:C:open"),false,"multitouch must not authorize action");
  guard.down(10,"table:A:open");guard.up(10,true);
  assert.equal(guard.click("table:A:open"),false);
  guard.down(11,"table:A:open");guard.up(11);t+=1201;
  assert.equal(guard.click("table:A:open"),false);
});


test("same-location rapid physical repeat cannot activate a row retargeted between taps",()=>{
  let t=1000;const guard=makeSpatialQuickIntentGuard({now:()=>t});
  const original={scope:"account:A",sessionId:"table",pointerType:"touch",x:320,y:480};
  assert.equal(guard.isRepeat(original),false);
  guard.note(original);t+=35;
  assert.equal(guard.isRepeat(original),true,"even a different player at the original point is a repeat");
  assert.equal(guard.isRepeat({...original,x:324,y:486}),true,"small touch jitter is tolerated");
  const elsewhere={...original,y:536};
  assert.equal(guard.isRepeat(elsewhere),false,"another row remains available");
  assert.equal(guard.isRepeat({...original,scope:"account:B"}),false);
  assert.equal(guard.isRepeat({...original,sessionId:"other-table"}),false);
  assert.equal(guard.isRepeat({...original,pointerType:"mouse"}),false);
  assert.equal(guard.isRepeat(null),false,"keyboard and nonphysical activation remain independent");
  guard.note(elsewhere);t+=364;
  assert.equal(guard.isRepeat(original),true);
  t+=1;
  assert.equal(guard.isRepeat(original),false,"original location is reusable after 400ms");
  assert.equal(guard.isRepeat(elsewhere),true,"an independent quick tap has its own interval");
  t+=35;
  assert.equal(guard.isRepeat(elsewhere),false);
});

test("journal operation keeps its identity after acknowledgement",()=>{
  const scope="account:A",table="journal-ack";
  assert.equal(saveLastSessionIntent(scope,table,{kind:"buy_in",playerId:"A",amount:5000,requestIds:["x"]}),true);
  assert.equal(noteSessionIntentAck(scope,table,"x","remote-x"),true);
  const acknowledged=readLastSessionIntent(scope,table);
  const op={id:"remote-x",player_id:"A",type:"buy_in",chips:5000};
  assert.equal(resolveSessionIntentOperation(acknowledged,[op]),op,"acknowledgement preserves journal identity");
  assert.equal(noteSessionIntentUndone(scope,table,op),true);
});

test("the creation suggestion is 100 whole big blinds and fits a safe chip count", async () => {
  const {standardBuyInForBlind} = await import("../web/js/session-workflow.js");
  assert.equal(standardBuyInForBlind("50"), 5000);
  const limit = Math.floor(Number.MAX_SAFE_INTEGER / 100);
  assert.equal(standardBuyInForBlind(limit), limit * 100);
  for (const x of [limit + 1, 0, -5, "", 1.5, Infinity, NaN]) assert.equal(standardBuyInForBlind(x), null);
});

test("shared session default, explicit personal override, and legacy session stay independent", () => {
  const game = {id:"new-500", defaultBuyInChips:500, bigBlind:50};
  assert.equal(readBuyInNominal("account:A", game.id, game), 500);
  assert.equal(readBuyInNominal("account:B", game.id, game), 500);
  saveBuyInNominal("account:A", game.id, 1000);
  assert.equal(readBuyInNominal("account:A", game.id, game), 1000);
  assert.equal(readBuyInNominal("account:B", game.id, game), 500);
  assert.equal(readBuyInNominal("account:A", "other", game), null);
  assert.equal(readBuyInNominal("account:A", "old", {id:"old", bigBlind:50}), null);
});
