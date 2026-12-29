import {test} from 'node:test';import assert from 'node:assert/strict';
import {gameSettlement,formatMinorMoney,liveBalanceMinor} from '../web/js/game-settlement.js';
const queue={pendingCount:0,blockedCount:0};
const players=[{player_id:'a',buy_in:1,cash_out:0,profit_chips:-1},{player_id:'b',buy_in:1,cash_out:0,profit_chips:-1},{player_id:'c',buy_in:0,cash_out:2,profit_chips:2}];
const session={status:'finished',chipRate:2,totalBuyIn:2,totalCashOut:2,totalChips:0};
const result=(s=session,p=players,q=queue,fresh=true)=>gameSettlement({session:s,players:p,queue:q,fresh});
test('rate 2 preserves halves and complete transfers; final requires confirmation of exact table',()=>{let x=result();assert.equal(x.status,'final');assert.deepEqual([...x.balances],[['a',-50],['b',-50],['c',100]]);assert.deepEqual(x.transfers,[{from:'a',to:'c',minorAmount:50},{from:'b',to:'c',minorAmount:50}]);assert.equal(formatMinorMoney(50,'RUB'),'0,50 ₽');assert.equal(result({...session,localFinishPending:true}).status,'provisional');assert.equal(result(session,players,{pendingCount:1,blockedCount:0}).status,'provisional');assert.equal(result(session,players,queue,false).status,'provisional');});
test('rate 3 rounds deterministically in minor units and balances remain zero exactly',()=>{let x=result({...session,chipRate:3});assert.equal(x.rounded,true);assert.equal([...x.balances.values()].reduce((a,b)=>a+b),0);assert.equal(x.transfers.reduce((a,b)=>a+b.minorAmount,0),66);assert.deepEqual(x,result({...session,chipRate:3},[...players].reverse()));});
test('no final or provisional directions for active/unbalanced/blocked or malformed ledger',()=>{for(const [s,p,q,status] of [[{...session,status:'active',totalChips:2},players,queue,'active'],[{...session,totalChips:1},players,queue,'unbalanced'],[session,players.slice(1),queue,'unbalanced'],[session,[...players,{...players[0]}],queue,'unbalanced'],[session,players,{blockedCount:1,pendingCount:0},'checking']]){const x=result(s,p,q);assert.equal(x.status,status);assert.equal(x.transfers.length,0);}});

test("live cash flow follows the table rate, including fractional currency",()=>{
  const balance=(cash_out,rate=10)=>liveBalanceMinor({buy_in:5000,cash_out},rate);
  assert.equal(balance(0),-50000);
  assert.equal(balance(5000),0);
  assert.equal(balance(6001),10010);
  assert.equal(balance(4998,3),-67);
  assert.equal(balance(5000,0),null);
});
