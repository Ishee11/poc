import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {fillStartBuyIn} from './start-buy-in.mjs';
const dir=process.argv[2];const port=(await fs.readFile(dir+'/app-port','utf8')).trim();
const [cdp,browserPath]=(await fs.readFile(dir+'/chrome/DevToolsActivePort','utf8')).trim().split('\n');
const tabs=await (await fetch('http://127.0.0.1:'+cdp+'/json/list')).json();const tab=tabs.find(x=>x.type==='page');
const ws=new WebSocket('ws://127.0.0.1:'+cdp+browserPath);await new Promise((ok,err)=>{ws.addEventListener('open',ok,{once:true});ws.addEventListener('error',err,{once:true})});
let id=0, session;const m=new Map();ws.addEventListener('message',e=>{const x=JSON.parse(e.data);if(x.id&&m.has(x.id)){const {ok,err}=m.get(x.id);m.delete(x.id);x.error?err(new Error(x.error.message)):ok(x.result)}});
function call(method,params={},sessionId=session){return new Promise((ok,err)=>{const n=++id;const timer=setTimeout(()=>{m.delete(n);err(Error('CDP timeout '+method))},6000);m.set(n,{ok:x=>{clearTimeout(timer);ok(x)},err:x=>{clearTimeout(timer);err(x)}});ws.send(JSON.stringify({id:n,method,params,...(sessionId&&{sessionId})}))})}
session=(await call('Target.attachToTarget',{targetId:tab.id,flatten:true},null)).sessionId;
async function ev(expression){const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||'Evaluation failed');return r.result.value;}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));const base='http://127.0.0.1:'+port;
async function until(expr,ms=12000){let end=Date.now()+ms;while(Date.now()<end){try{let v=await ev(expr);if(v)return v}catch{}await sleep(50)}throw Error("Timeout: "+expr)}
const stateExpr="(await import('/static/js/state.js')).state";
async function getState(){return ev("(async()=>{const s="+stateExpr+";return {id:s.session?.id,source:s.sessionDataSource,refresh:s.sessionRefreshStatus,pending:s.sessionPendingCount,blocked:s.sessionBlockedCount,auth:s.authUser?.id,checked:s.authChecked,players:s.players,ops:s.operations,total:s.session?.totalChips,status:s.session?.status}})()")}
async function click(sel){await ev("document.querySelector("+JSON.stringify(sel)+").click()")}
async function modal(vals){await until("!!document.querySelector('#modal-form')"); await ev("(()=>{for(const [k,v] of Object.entries("+JSON.stringify(vals)+")){let el=document.querySelector('[name='+JSON.stringify(k)+']');if(!el)throw Error('Missing field '+k);el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))}document.querySelector('#modal-confirm-btn').click();return true})()");await until("!document.querySelector('#modal-form')")}
try {
 await call('Page.enable'); await call('Network.enable');
 const cookie=(await fs.readFile(dir+'/cookie','utf8')).trim();
 await call('Network.setCookie',{name:'sid',value:cookie,url:base, httpOnly:true, sameSite:'Lax'});
 await call("Page.navigate",{url:base});
 await until("(async()=>{const s="+stateExpr+";return s.authChecked&&s.authUser?.id&&s.localRuntimeStatus==='available'&&s.serverOfflineTimestampVersion===1})()");
 await until("!!navigator.serviceWorker.controller");
 await until("document.body.dataset.screen==='lobby'");
 await call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
 await click('#start-session-toggle');
 await fillStartBuyIn({ev, until, manual:true});
 await modal({chip_rate:'1'});
 await until("(async()=>{const s="+stateExpr+";return !!s.session?.id&&s.session?.status==='active'})()");
 let s=await getState();const sid=s.id;console.log('Real backend: local session started');
 // Reload while still offline before using the chosen amount. It must come
 // from the durable table, not a component state or a second local action.
 const startedOrigin=await ev('performance.timeOrigin');
 await call('Page.reload',{ignoreCache:false});
 await until('performance.timeOrigin!=='+startedOrigin);
 await until("(async()=>{const s="+stateExpr+";return s.session?.id==="+JSON.stringify(sid)+"&&s.sessionPendingCount===1})()");
 await click('#session-add-player-btn');
 await until("!!document.querySelector('#modal-form [name=chips]')");
 assert.equal(await ev("document.querySelector('#modal-form [name=chips]').value"),'1000');
 await modal({player_id:'__new__',name:'Fixture Offline Player'});
 await until("(async()=>{const s="+stateExpr+";return s.session?.totalChips===1000})()");
 s=await getState();let pid=s.players.find(x=>x.player_name==='Fixture Offline Player').player_id;
 await click("[data-session-open-player='"+pid+"']");
 const labels=await ev(`['standard','double'].map(a=>document.querySelector('[data-session-sheet-action="'+a+'"]').textContent.replace(/[\\s,]/g,''))`);
 assert.ok(labels[0].includes('1000') && labels[1].includes('2000'), 'single/double options must use the chosen amount');
 await click('[data-session-sheet-action="cashout"]');await modal({chips:'1000'});
 await until("(async()=>{const s="+stateExpr+";return s.session?.totalChips===0})()");
 await click('#finish-session-btn');await modal({});
 await until("(async()=>{const s="+stateExpr+";return s.session?.status==='finished'&&s.sessionPendingCount===5})()");
 const before=await ev('performance.timeOrigin');const t=Date.now();await call('Page.reload',{ignoreCache:false});
 await until('performance.timeOrigin!=='+before);await until("(async()=>{const s="+stateExpr+";return s.session?.id==="+JSON.stringify(sid)+"&&s.sessionPendingCount===5})()");
 console.log('Offline hard reload',Date.now()-t,'ms, pending 5');
 const originalCommands=await ev("(async()=>{const {scopedClient}=await import('/static/js/scoped-local-db.js');return scopedClient().listSessionProjectionCommands("+JSON.stringify(sid)+")})()");
 if (originalCommands.length!==5) throw Error('Expected durable commands');
 assert.equal(originalCommands.find(c=>c.kind==='start_session').payload.default_buy_in_chips,1000);
 const occurred=Object.fromEntries(originalCommands.map(c=>[c.kind,c.created_at]));
 await sleep(1600); // A measurable distinction between event time and receipt time.

 await call('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
 await ev("window.dispatchEvent(new Event('online'))");
 await until("(async()=>{const s="+stateExpr+";return s.sessionPendingCount===0&&s.session?.status==='finished'&&s.operations.length>=2&&s.operations.every(o=>o.sync_status!=='pending')})()",30000);
 // Independent authenticated client with no IndexedDB, localStorage or
 // service worker: the nominal must survive on the actual server as well.
 const response=await fetch(base+'/sessions/ledger?session_id='+encodeURIComponent(sid),{headers:{cookie:'sid='+cookie}});
 const ledger={status:response.status,body:await response.json()};
 console.log('Actual server ledger status',ledger.status,'chips',ledger.body?.session?.total_chips,'operations',ledger.body?.operations?.length);
 if(ledger.status!==200||ledger.body.session.status!=='finished'||ledger.body.session.total_chips!==0||ledger.body.operations.filter(o=>o.player_id===pid).length!==2)throw Error('actual ledger mismatch');
 assert.equal(ledger.body.session.default_buy_in_chips,1000,'real server read-back of the custom nominal');
 assert.equal(ledger.body.session.big_blind,50);
 const eqTime=(a,b)=>Number.isFinite(Date.parse(a))&&Number.isFinite(Date.parse(b))&&Math.abs(Date.parse(a)-Date.parse(b))<2;
 if(!eqTime(ledger.body.session.started_occurred_at,occurred.start_session) ||
    !eqTime(ledger.body.session.finished_occurred_at,occurred.finish_session))
   throw Error('Actual session event times differ from durable local timestamps');
 for(const op of ledger.body.operations){
   if (!eqTime(op.occurred_at,occurred[op.type])) throw Error('Actual operation event time mismatch '+op.type);
 }
 if(Date.parse(ledger.body.session.created_at)<=Date.parse(occurred.start_session))
   throw Error('Authoritative recording time must differ from event time');
 console.log('Real backend retained original local event timestamps separately from recording time.');
 // Create a second, active table so an independent device can actually open
 // the Add Player form. The previous fully offline table stays finished.
 await call('Page.navigate',{url:base});
 await until("document.body.dataset.screen==='lobby'");
 await until("(async()=>{const s="+stateExpr+";return s.authChecked&&s.localRuntimeStatus==='available'})()");
 await click('#start-session-toggle');await fillStartBuyIn({ev,until,manual:true});await modal({chip_rate:'1'});
 await until("(async()=>{const s="+stateExpr+";return s.session?.status==='active'&&s.session.id!=="+JSON.stringify(sid)+"&&!s.session.localStartPending&&s.sessionDataSource==='server'})()");
 const sharedID=(await getState()).id;
 const {browserContextId}=await call('Target.createBrowserContext',{},null);
 try {
   const {targetId}=await call('Target.createTarget',{url:'about:blank',browserContextId},null);
   session=(await call('Target.attachToTarget',{targetId,flatten:true},null)).sessionId;
   await call('Page.enable');await call('Network.enable');
   await call('Network.setCookie',{name:'sid',value:cookie,url:base,httpOnly:true,sameSite:'Lax'});
   await call('Page.navigate',{url:base+'/session/'+encodeURIComponent(sharedID)});
   await until("(async()=>{const s="+stateExpr+";return s.authChecked&&s.sessionDataSource==='server'&&s.session?.id==="+JSON.stringify(sharedID)+"})()");
   await click('#session-add-player-btn');
   await until("!!document.querySelector('#modal-form [name=chips]')");
   assert.equal(await ev("document.querySelector('#modal-form [name=chips]').value"),'1000','a clean device reads the recorded custom amount (not 50 × 100) from the server');
   console.log('Fresh browser context: Add Player prefilled the server amount, no creator storage shared.');
 } finally {
   await call('Target.disposeBrowserContext',{browserContextId},null);
 }
 console.log('REAL_BACKEND_BROWSER_PASS');
} catch(e) {console.error(e.message);try{console.error(JSON.stringify(await getState()),await ev("document.body.innerText.slice(-1200)"))}catch{}process.exitCode=1}
finally{ws.close()}
