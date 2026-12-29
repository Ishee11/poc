// Chromium mobile quick-table acceptance test, hermetic synthetic ledger.
// CHROME_BIN=chromium node scripts/ux-quick-table-browser.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";


const web=fileURLToPath(new URL("../web/", import.meta.url));
const id="table-quick-qa";
const owner="synthetic-quick-qa";
const names=["Алексей","Борис","Владимир","Геннадий","Дмитрий","Евгений","Константин Александрович","Иван","Лев","Михаил","Николай","Олег"];
const catalog=names.map((name,i)=>({player_id:"fixture-player-"+i,name,player_name:name}));
let roster=catalog.slice(0,7);
const [a,b,c,d]=catalog;
const openingAmount=1000, nominal=750;
let finishedAt=null, finished=false, eventCount=0, lostAck=false, authEnabled=true, role="user", deleted=false, mayMutate=true;
const epoch=Date.parse("2026-01-01T10:00:00Z");
const nextTime=()=>new Date(epoch+(++eventCount)*1000).toISOString();
const ops=roster.map((p,i)=>({id:"initial-"+i,type:"buy_in",player_id:p.player_id,chips:openingAmount,created_at:nextTime()})).reverse();
const seen=new Map(), committed=[], attempts=[], fixtureErrors=[], adminAttempts=[];
function resetFixture(count,accountRole="user"){
  roster=catalog.slice(0,count);role=accountRole;deleted=false;finished=false;finishedAt=null;mayMutate=true;releaseLedger();
  ops.splice(0,ops.length,...roster.map((p,i)=>({id:"initial-"+i,type:"buy_in",player_id:p.player_id,chips:openingAmount,created_at:nextTime()})).reverse());
  seen.clear();committed.length=0;attempts.length=0;adminAttempts.length=0;
}
let holdNextBuyAck=null, ledgerMode="normal";
const heldLedgerResponses=new Set();
function releaseLedger(){for(const release of heldLedgerResponses)release();heldLedgerResponses.clear();ledgerMode="normal";}
const streams=new Set();
function rows(){
  const reversed=new Set(ops.filter(o=>o.type==="reversal").map(o=>o.reference_id));
  return roster.map(p=>{
    const ps=ops.filter(o=>o.player_id===p.player_id && o.type!=="reversal" && !reversed.has(o.id));
    const sum=type=>ps.filter(o=>o.type===type).reduce((s,o)=>s+o.chips,0);
    const buy_in=sum("buy_in"),cash_out=sum("cash_out");
    return {...p,in_game:!finished&&ps[0]?.type==="buy_in",buy_in,cash_out,profit_money:cash_out-buy_in,profit_chips:cash_out-buy_in,sessions_count:1};
  });
}
function session(){
  const all=rows(),total_buy_in=all.reduce((s,p)=>s+p.buy_in,0),total_cash_out=all.reduce((s,p)=>s+p.cash_out,0);
  return {session_id:id,status:finished?"finished":"active",chip_rate:1,big_blind:100,currency:"RUB",
    total_buy_in,total_cash_out,total_chips:total_buy_in-total_cash_out,created_at:new Date(epoch).toISOString(),
    ...(finished?{finished_at:finishedAt}:{}),can_mutate:mayMutate};
}
function insert(type,player_id,chips,extra={}){
  const operation={id:"operation-"+(eventCount+1),type,player_id,chips,created_at:nextTime(),...extra};
  ops.unshift(operation);
  return operation;
}
function newReceipt(req,operation,extra={}){
  return {operation_id:operation.id,request_id:req.request_id,session_id:id,player_id:operation.player_id,
    type:operation.type,chips:operation.chips,created_at:operation.created_at,...extra};
}
function assertMutation(path,req,params,headers){
  if(headers["x-poker-account"]!==owner) throw Error("wrong account");
  if(typeof req.request_id!=="string"||!req.request_id) throw Error("missing stable request id");
  if(req.session_id!==id&&params.get("session_id")!==id) throw Error("wrong table");
  if(!path.startsWith("/offline/v1/")) throw Error("non-versioned write");
}
const server=createServer(async(req,res)=>{
  const u=new URL(req.url,"http://127.0.0.1"),path=u.pathname;
  const json=(x,status=200)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(x));};
  if(req.method!=="GET"){
    let data="";
    try{
      for await(const chunk of req) data+=chunk;
      const body=JSON.parse(data);
      if(path==="/admin/session"&&req.method==="DELETE"){
        adminAttempts.push({path,method:req.method,sessionId:u.searchParams.get("session_id"),body});
        assert.equal(role,"admin");assert.equal(u.searchParams.get("session_id"),id);assert.ok(body.request_id);
        deleted=true;res.writeHead(204);return res.end();
      }
      attempts.push({path,body});
      assertMutation(path,body,u.searchParams,req.headers);
      if(seen.has(body.request_id)){
        const prior=seen.get(body.request_id);
        assert.equal(path,prior.path);
        assert.deepEqual(body,prior.body,"retries must reuse the durable identity and payload");
        return prior.ack===null?(res.writeHead(200),res.end()):json(prior.ack);
      }
      if(finished) return json({error:"session_finished"},409);
      let ack,operation;
      if(path.endsWith("/operations/buy-in")||path.endsWith("/operations/cash-out")){
        const type=path.endsWith("buy-in")?"buy_in":"cash_out";
        const p=rows().find(p=>p.player_id===body.player_id);
        if(!p||!Number.isSafeInteger(body.chips)||body.chips<=0) return json({error:"invalid_chips"},400);
        if(type==="cash_out"&&(!p.in_game||body.chips>session().total_chips)) return json({error:"cash_out_exceeds_balance"},409);
        operation=insert(type,p.player_id,body.chips,{...(body.occurred_at?{occurred_at:body.occurred_at}:{})});
        ack=newReceipt(body,operation);
      }else if(path.endsWith("/operations/reverse")){
        const target=ops.find(o=>o.id===body.target_operation_id);
        if(!target||target.type==="reversal"||ops.some(o=>o.reference_id===target.id)) return json({error:"operation_already_reversed"},409);
        operation=insert("reversal",target.player_id,target.chips,{reference_id:target.id,
          ...(body.occurred_at?{occurred_at:body.occurred_at}:{})});
        ack=newReceipt(body,operation,{
          target_operation_id:target.id,
          reversed_operation:{operation_id:target.id,session_id:id,player_id:target.player_id,type:target.type,chips:target.chips},
        });
      }else if(path.endsWith("/sessions/finish")){
        if(session().total_chips!==0) return json({error:"session_not_balanced"},409);
        finished=true;finishedAt=nextTime();ack=null;
      }else throw Error("unexpected mutation "+path);
      seen.set(body.request_id,{path,body,ack});committed.push({path,body,ack});
      if(lostAck&&operation?.type==="buy_in"){lostAck=false;return res.destroy();}
      if(holdNextBuyAck&&operation?.type==="buy_in"){
        const held=holdNextBuyAck;holdNextBuyAck=null;await held;
      }
      if(ack===null){res.writeHead(200);return res.end();}
      return json(ack);
    }catch(error){fixtureErrors.push(String(error));return json({error:"fixture_failure"},500);}
  }
  if(path==="/auth/config") return json({enabled:authEnabled,offline_first_version:1,offline_timestamp_version:1});
  if(path==="/auth/me") return json({user:{id:owner,role}});
  if(path==="/account") return json({player:a,onboarding_required:false});
  if(path==="/sessions/events"){
    res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-store"});
    res.write('event: table\ndata: {"kind":"ready"}\n\n');streams.add(res);
    res.on("close",()=>streams.delete(res));return;
  }
  if(path==="/push/config") return json({enabled:false});
  if(path==="/sessions/ledger"){
    if(ledgerMode==="hold")await new Promise(resolve=>heldLedgerResponses.add(resolve));
    if(ledgerMode==="fail")return json({error:"temporarily_unavailable"},503);
    return deleted?json({error:"session_not_found"},404):json({session:session(),players:rows(),operations:ops});
  }
  if(path==="/sessions") return u.searchParams.has("session_id")?(deleted?json({error:"session_not_found"},404):json(session())):json(deleted?[]:[session()]);
  if(path==="/sessions/players") return json(rows());
  if(path==="/sessions/operations") return json(ops);
  if(path==="/sessions/history"){
    const offset=Number(u.searchParams.get("offset")||0),limit=Number(u.searchParams.get("limit")||50);
    const revision=String(eventCount),page=ops.slice(offset,offset+limit);
    return json({operations:page,total:ops.length,has_more:offset+page.length<ops.length,revision});
  }
  if(path==="/players") return json(catalog);
  if(path==="/stats/sessions") return json([session()]);
  if(path==="/stats/players") return json(rows());
  if(path==="/account/players/available") return json({players:catalog});
  if(path.startsWith("/stats/")||path.startsWith("/players/")||path.startsWith("/account/")) return json([]);
  if(path==="/blinds-clock") return json({status:"idle",levels:[],remaining_seconds:0,current_level_index:-1});
  if(["/expenses","/sessions/settlement-transfers"].includes(path))return json([]);
  const file=path==="/"||path==="/profile"||path.startsWith("/session/")?"index.html":path.startsWith("/static/")?path.slice(8):path.slice(1);
  const target=resolve(web,file);
  if(!target.startsWith(resolve(web)+sep))return json({},400);
  try{
    const content=await readFile(target),type={".js":"application/javascript",".html":"text/html",".css":"text/css",".svg":"image/svg+xml",".webmanifest":"application/manifest+json",".png":"image/png"};
    res.writeHead(200,{"content-type":type[extname(target)]||"application/octet-stream"});
    res.end(content);
  }catch{return json({},404);}
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const origin = "http://127.0.0.1:" + server.address().port;
const profile = await mkdtemp(join(tmpdir(),"poker-offline-browser-test-"));
const proc = spawn(process.env.CHROME_BIN || "chromium", ["--headless=new","--disable-gpu","--disable-background-networking",
  "--disable-component-update","--disable-extensions","--no-proxy-server","--no-first-run",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost","--remote-debugging-pipe","--user-data-dir="+profile,
  "about:blank"], {stdio:["ignore","ignore","ignore","pipe","pipe"]});
const changes = new Map(), exceptions = [], exited = once(proc,"exit"); let n = 0, buf = "";
proc.stdio[4].setEncoding("utf8");
proc.stdio[4].on("data", data => {
  buf += data; let pos;
  while ((pos = buf.indexOf("\0")) !== -1) {
    const msg=JSON.parse(buf.slice(0,pos)); buf=buf.slice(pos+1);
    if(msg.method === "Runtime.exceptionThrown") exceptions.push(msg.params.exceptionDetails.exception?.description||msg.params.exceptionDetails.text);
    const waiter=changes.get(msg.id);if(!waiter) continue;
    changes.delete(msg.id);msg.error?waiter.reject(Error(msg.error.message)):waiter.resolve(msg.result);
  }
});
function cdp(method,params={},sessionId) {
  const id=++n;
  return new Promise((resolve,reject) => {
    const timer=setTimeout(()=>{changes.delete(id);reject(Error("CDP timeout "+method));},6000);
    changes.set(id,{resolve:x=>{clearTimeout(timer);resolve(x);},reject:x=>{clearTimeout(timer);reject(x);}});
    proc.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
}
async function tab(width=390,height=844,browserContextId,path="/session/"+id) {
  const {targetId} = await cdp("Target.createTarget",{url:"about:blank",...(browserContextId?{browserContextId}:{})});
  const {sessionId} = await cdp("Target.attachToTarget",{targetId,flatten:true});
  await cdp("Runtime.enable",{},sessionId); await cdp("Page.enable",{},sessionId);
  await cdp("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:true,screenWidth:width,screenHeight:height},sessionId);
  await cdp("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5},sessionId);
  await cdp("Network.enable",{},sessionId);
  await cdp("Page.navigate",{url:origin+path},sessionId);
  return sessionId;
}
async function evalJS(t, expression) {
  const {result,exceptionDetails}=await cdp("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true},t);
  if(exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
}
async function until(t,expression,label) {
  let last;
  for(let i=0;i<500;i++) {
    try {if(last=await evalJS(t,expression)) return;} catch(e) { last=e.message; }
    await delay(50);
  }
  console.error("diagnostic",await evalJS(t,'[location.pathname,document.body.dataset.screen,document.body.innerText.slice(0,800)]').catch(e=>e.message),exceptions);
  throw Error("Did not reach "+label+"; last value: "+JSON.stringify(last));
}

async function point(t,selector){
  return evalJS(t,`(async()=>{
    const selector=${JSON.stringify(selector)},e=document.querySelector(selector);
    if(!e)throw new Error("Missing "+selector);
    e.scrollIntoView({block:"center",behavior:"instant"});
    let previous="",stable=0;
    for(let i=0;i<30;i++){
      await new Promise(requestAnimationFrame);
      const r=e.getBoundingClientRect(),v=window.visualViewport,x=r.x+r.width/2,y=r.y+r.height/2;
      const hit=document.elementFromPoint(x,y),fingerprint=JSON.stringify([r.x,r.y,r.width,r.height,scrollY,
        v.offsetTop,v.height,document.querySelector("#global-sync-bar")?.hidden]);
      if(e.isConnected&&r.width>0&&r.height>0&&e.contains(hit)){
        stable=fingerprint===previous?stable+1:0;
        if(stable>=2)return [x,y];
      }else stable=0;
      previous=fingerprint;
    }
    throw Error("No stable, hit-tested target "+selector);
  })()`);
}
const touchStart=(t,xy)=>cdp("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:xy[0],y:xy[1]}]},t);
const touchEnd=t=>cdp("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]},t);
async function touch(t,xy){
  await touchStart(t,xy);await touchEnd(t);
}
const tap=async(t,selector) => touch(t,await point(t,selector));
// A visual-only test perturbation: put an existing control under a physical
// hit point and verify that the browser really hit it; restore before the next
// deliberate action. Never changes the application's session or queue state.
async function relocateControl(t,selector,xy){
  const previous=await evalJS(t,`(()=>{
    const e=document.querySelector(${JSON.stringify(selector)}),xy=${JSON.stringify(xy)};
    if(!e)throw Error("missing fixture control");
    const summary=e.tagName==="SUMMARY",host=summary?e.parentElement:e,ancestor=summary?host.closest('.session-summary-panel'):null;
    const previous=[host.getAttribute("style"),ancestor?.getAttribute("style")??null];
    if(summary){
      const r=e.getBoundingClientRect();
      host.style.cssText="position:relative;z-index:9999;transition:none;transform:translate("+(xy[0]-r.x-r.width/2)+"px,"+(xy[1]-r.y-r.height/2)+"px)";
      if(ancestor){ancestor.style.position="relative";ancestor.style.zIndex="10000";}
    }else host.style.cssText="position:fixed;left:"+(xy[0]-22)+"px;top:"+(xy[1]-22)+"px;width:44px;height:44px;min-width:44px;min-height:44px;margin:0;transform:none;transition:none;z-index:9999";
    const hit=document.elementFromPoint(xy[0],xy[1]);
    if(!e.contains(hit)){const diagnostic=JSON.stringify({rect:e.getBoundingClientRect().toJSON(),point:xy,hit:hit?.id||hit?.className});[host,ancestor].forEach((el,i)=>{if(el){if(previous[i]===null)el.removeAttribute("style");else el.setAttribute("style",previous[i]);}});throw Error("fixture failed to relocate "+${JSON.stringify(selector)}+diagnostic);}
    return previous;
  })()`);
  return ()=>evalJS(t,`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),summary=e.tagName==="SUMMARY",host=summary?e.parentElement:e,ancestor=summary?host.closest('.session-summary-panel'):null,previous=${JSON.stringify(previous)};[host,ancestor].forEach((el,i)=>{if(el){if(previous[i]===null)el.removeAttribute("style");else el.setAttribute("style",previous[i]);}});})()`);
}

const selector=(name,p)=>`[${name}="${p.player_id}"]`;
const quick=p=>selector("data-session-quick-buy-player",p);
const player=p=>selector("data-session-open-player",p);
const sheetAction=kind=>`[data-session-sheet-action="${kind}"]`;
const confirm="#modal-confirm-btn", cancel="#modal-cancel-btn", amount='#modal-form input[name="chips"]';
const modalOpen='!document.querySelector("#modal-root").hidden';
const stateIs=(t,condition,label)=>until(t,`(async()=>{const {state:s}=await import("/static/js/state.js");return (${condition})})()`,label);
const testVisible=sel=>`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e||e.closest('[hidden]'))return false;
  for(let n=e;n;n=n.parentElement){if(n.matches('details:not([open])')&&!n.querySelector(':scope > summary')?.contains(e))return false;}
  const r=e.getBoundingClientRect();return e.checkVisibility({visibilityProperty:true,contentVisibilityAuto:true})&&r.width>0&&r.height>0})()`;
const visible=(t,sel)=>evalJS(t,testVisible(sel));
const waitVisible=(t,sel,label)=>until(t,testVisible(sel),label||sel);
const menu="#session-actions-more",menuTrigger=menu+" > summary",nominalAction="#session-buy-in-default-btn",addAction="#session-add-player-btn",deleteAction="#admin-delete-session-btn";
const menuOpen=`document.querySelector(${JSON.stringify(menu)}).open`;
async function openTableMenu(t){
  if(!await evalJS(t,menuOpen))await tap(t,menuTrigger);
  await until(t,menuOpen,"table actions expanded");
}
async function selectTableAction(t,selector){
  await openTableMenu(t);await waitVisible(t,selector);await tap(t,selector);
  await until(t,`!${menuOpen}`,"table actions collapsed after selection");
}
async function pressKey(t,key){
  const props={key,code:key,windowsVirtualKeyCode:key==="Escape"?27:13};
  await cdp("Input.dispatchKeyEvent",{type:"keyDown",...props,...(key==="Enter"?{text:"\r",unmodifiedText:"\r"}:{})},t);
  await cdp("Input.dispatchKeyEvent",{type:"keyUp",...props},t);
}
async function noMutationSince(t,attemptsBefore,ledgerBefore,adminBefore=0){
  // Let any queued click/commit microtasks and frame work settle, without
  // testing the network endpoint by bypassing the actual controls.
  await delay(450);
  assert.equal(attempts.length,attemptsBefore,"preview or invalid action sent a write: "+JSON.stringify(attempts.slice(attemptsBefore)));
  assert.equal(committed.length,ledgerBefore,"preview or invalid action changed server ledger");
  assert.equal(adminAttempts.length,adminBefore,"preview/cancel made an administrative mutation");
  assert.equal((await journal(t)).length,0,"preview or invalid action queued a durable command");
}
async function setAmount(t,value){
  await evalJS(t,`(()=>{const e=document.querySelector(${JSON.stringify(amount)});if(!e)throw Error("missing amount");e.value=${JSON.stringify(String(value))};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
}
const journal=t=>evalJS(t,`import('/static/js/scoped-local-db.js').then(m=>m.scopedClient().readOutboxSessionJournal())`);
async function waitClean(t,count,total){
  await stateIs(t,`s.session?.totalChips===${total} && s.sessionPendingCount===0 && s.sessionBlockedCount===0`,"reconciled balance");
  const stop=Date.now()+15000;
  while(Date.now()<stop){
    if(committed.length===count&&session().total_chips===total&&(await journal(t)).length===0)return;
    if(committed.length>count)throw Error("extra committed requests "+JSON.stringify(committed));
    await delay(50);
  }
  throw Error("not reconciled "+JSON.stringify({committed,session:session(),journal:await journal(t)}));
}
async function openSheet(t,p){
  await delay(350); // deliberate new action after any preceding modal-close pointer guard
  await tap(t,player(p));
  await waitVisible(t,'.session-player-sheet',"player-specific actions");
  assert.match(await evalJS(t,'document.querySelector(".session-player-sheet").textContent'),new RegExp(p.name));
}
async function choose(t,kind){
  await waitVisible(t,sheetAction(kind));await tap(t,sheetAction(kind));
}
async function closeDialog(t){
  if(await visible(t,cancel))await tap(t,cancel);
  else{
    await cdp("Input.dispatchKeyEvent",{type:"rawKeyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27},t);
    await cdp("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27},t);
  }
  await until(t,'document.querySelector("#modal-root").hidden',"dialog closed");
  await delay(350); // deliberately separate from a second touch through the previous modal
}
async function targetSizes(t,selectors){
  return evalJS(t,`(async()=>{
    await document.fonts.ready;
    const frame=()=>new Promise(requestAnimationFrame); await frame();await frame();
    const nodes=${JSON.stringify(selectors)}.flatMap(sel=>[...document.querySelectorAll(sel)])
      .filter(e=>!e.closest('[hidden]')&&e.getClientRects().length);
    const finite=nodes.flatMap(e=>e.getAnimations()).filter(a=>a.effect&&Number.isFinite(a.effect.getTiming().iterations));
    await Promise.allSettled(finite.map(a=>a.finished));await frame();await frame();
    return nodes.map(e=>{const r=e.getBoundingClientRect();return {text:e.textContent.trim(),w:r.width,h:r.height}});
  })()`);
}
async function assertTargets(t,selectors){
  const targets=await targetSizes(t,selectors);
  assert.ok(targets.length>0&&targets.every(({w,h})=>Math.min(w,h)>=44),"Touch targets: "+JSON.stringify(targets));
}
async function refresh(t){
  return evalJS(t,`import('/static/js/ui/session.js').then(m=>m.refreshOpenSession({ledger:true}))`);
}
async function setOffline(t,offline){
  await cdp("Network.emulateNetworkConditions",{offline,latency:0,downloadThroughput:offline?0:-1,uploadThroughput:offline?0:-1},t);
  await until(t,`navigator.onLine===${!offline}`,"network emulation");
}
async function observeDurableBatch(t){
  // Observe transaction completion, not the implementation's lock or action
  // method. Both outbox records must become durable in ONE IDB transaction.
  await evalJS(t,`(()=>{
    const key="__quickQaTransactions";if(window[key])throw Error("already instrumented");
    const groups=new WeakMap(),committed=[],proto=IDBObjectStore.prototype, originals={add:proto.add,put:proto.put};
    for(const method of ["add","put"]){
      proto[method]=function(value,...args){
        if(this.name==="outbox"&&value?.kind==="buy_in"&&value?.session_id===${JSON.stringify(id)}){
          let group=groups.get(this.transaction);
          if(!group){
            group=new Set();groups.set(this.transaction,group);
            this.transaction.addEventListener("complete",()=>committed.push([...group]),{once:true});
          }
          group.add(value.request_id);
        }
        return originals[method].call(this,value,...args);
      };
    }
    window[key]={committed,restore(){proto.add=originals.add;proto.put=originals.put;delete window[key]}};
  })()`);
}
async function readBatch(t){
  return evalJS(t,`(()=>{const probe=window.__quickQaTransactions;const result=probe.committed;probe.restore();return result})()`);
}
const rowGeometry=t=>evalJS(t,`(async()=>{
    await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
    const nodes=[...document.querySelectorAll('#players-wrap .player-row')];
    return {rows:nodes.map(e=>{
      const r=e.getBoundingClientRect(),css=getComputedStyle(e).transform,m=css==="none"?new DOMMatrix():new DOMMatrix(css);
      // Existing .clickable-row:hover animates solely its own -1px Y offset.
      // Assert this exact bound and remove ONLY it; a parent's status-driven
      // displacement remains fully in the measured document coordinates.
      if(m.a!==1||m.b!==0||m.c!==0||m.d!==1||m.e!==0||m.f>0||m.f < -1.0001)throw Error("Unexpected row transform "+css);
      const layoutUnit=n=>Math.round(n*64)/64; // Chromium layout precision
      return [layoutUnit(r.x),layoutUnit(r.y+scrollY-m.f),layoutUnit(r.width),layoutUnit(r.height)];
    }),sync:[...document.querySelectorAll('#global-sync-bar,#session-sync-status,#session-sync-status-detail')].map(e=>[e.id,e.hidden,Math.round(e.getBoundingClientRect().height)])};
  })()`);
const warningTrigger="#session-sync-summary-btn",warningDialog="#session-connection-dialog";
async function openConnectionStatus(t){
  await waitVisible(t,warningTrigger,"actionable connection summary");await assertTargets(t,[warningTrigger]);
  await tap(t,warningTrigger);await waitVisible(t,warningDialog,"connection detail dialog");
  assert.ok(await visible(t,"#global-sync-bar")||await visible(t,"#session-sync-status"),"warning summary must reveal meaningful status details");
  assert.equal(await evalJS(t,`document.querySelector(${JSON.stringify(warningDialog)}).matches(":modal")&&document.querySelector(${JSON.stringify(warningDialog)}).contains(document.activeElement)`),true,"connection details use a focused native modal");
  await assertTargets(t,["#session-connection-close"]);
}
async function closeConnectionStatus(t,{touchRepeat=false}={}){
  const xy=touchRepeat?await point(t,"#session-connection-close"):null;
  if(touchRepeat)await touch(t,xy);else await pressKey(t,"Escape");
  await until(t,`!${testVisible(warningDialog)}`,"connection detail closed");
  // Native dialog close dispatch/focus restoration is asynchronous. Verify
  // the restored focus before deliberately delivering a new physical tap,
  // which may itself focus another underlying control without activating it.
  if(await visible(t,warningTrigger))await until(t,`document.activeElement===document.querySelector(${JSON.stringify(warningTrigger)})`,"restore focus to visible connection summary");
  if(touchRepeat){
    await touch(t,xy);
    assert.equal(await evalJS(t,modalOpen),false,"closing connection modal cannot click through into a gameplay dialog");
  }
  await delay(350);
}
const pulseTableConnection=async()=>{
  const deadline=Date.now()+5000;let live;
  do{live=[...streams].filter(stream=>!stream.destroyed&&!stream.writableEnded);if(!live.length)await delay(20);}while(!live.length&&Date.now()<deadline);
  assert.ok(live.length>0,"fixture must establish the real table EventSource");
  for(const stream of live)stream.write('event: heartbeat\ndata: {}\n\n');
};
async function checkChangingConnection(t,total){
  // Simulate ordinary clean→pending→offline→reconciled on the same live
  // table. The user must never find that a different player moved underneath
  // an already chosen on-screen target when status changes.
  const xy=await point(t,quick(a)),initial=await rowGeometry(t);
  let releaseAck;holdNextBuyAck=new Promise(resolve=>releaseAck=resolve);
  try{
    await touch(t,xy);
    await stateIs(t,`s.session?.totalChips===${total+nominal}&&s.sessionPendingCount===1`,"durable pending entry before connection loss");
    const deadline=Date.now()+5000;while(holdNextBuyAck&&Date.now()<deadline)await delay(20);
    assert.equal(holdNextBuyAck,null,"synthetic server held the first acknowledgement");
    assert.deepEqual((await rowGeometry(t)).rows,initial.rows,"clean-to-pending changes row positions");
    await setOffline(t,true);await waitVisible(t,warningTrigger,"offline warning slot remains visible");
    // While an unrelated physical press is in progress, move the actual
    // offline warning trigger underneath the point. It must not be activated
    // by a synthesized click intended for another element.
    await delay(450); // isolate pointer identity from the earlier quick-repeat window
    const neutralPoint=await point(t,'.session-active-roster-heading');await touchStart(t,neutralPoint);
    let restoreWarning;
    try{restoreWarning=await relocateControl(t,warningTrigger,neutralPoint);}
    finally{await touchEnd(t);if(restoreWarning)await restoreWarning();}
    assert.equal(await visible(t,warningDialog),false,"retargeted in-progress touch opened warning details");
    assert.equal((await journal(t)).find(row=>row.sessionId===id)?.commands.length,1);
    const offline=await rowGeometry(t);
    assert.deepEqual(offline.rows,initial.rows,"pending-to-offline shifts players: "+JSON.stringify([initial,offline]));
    await openConnectionStatus(t);
    const warning=await evalJS(t,`document.querySelector(${JSON.stringify(warningDialog)}).innerText`);
    assert.match(warning,/офлайн|нет сети|без сети|offline/i,"actual offline condition explained");
    assert.deepEqual((await rowGeometry(t)).rows,initial.rows,"connection details overlap/shift the underlying table");
    await closeConnectionStatus(t,{touchRepeat:true});
    const durable=(await journal(t)).find(row=>row.sessionId===id);
    assert.equal(durable?.commands.length,1,"repeated close touch must not queue a second offline action");
  }finally{releaseAck();holdNextBuyAck=null;}
  await setOffline(t,false);await evalJS(t,'window.dispatchEvent(new Event("online"))');
  await waitClean(t,1,total+nominal);await until(t,`!${testVisible(warningTrigger)}`,"verified recovered status quiet");
  assert.deepEqual((await rowGeometry(t)).rows,initial.rows,"offline-to-online reconciliation moves players");
  // Real coherent ledger GET fails without changing stored gameplay data.
  ledgerMode="fail";
  try{
    await refresh(t);await stateIs(t,'s.sessionRefreshStatus==="failed"',"actual coherent read failure");await pulseTableConnection();
    await waitVisible(t,warningTrigger,"read failure warning discoverable");
    assert.deepEqual((await rowGeometry(t)).rows,initial.rows,"read failure warning moves player targets");
    await openConnectionStatus(t);
    assert.match(await evalJS(t,`document.querySelector(${JSON.stringify(warningDialog)}).innerText`),/свер|не удалось|провер|повтор|retry|verify|verification|failed/i,"coherent read failure is explained and actionable");
    await closeConnectionStatus(t);
  }finally{releaseLedger();}
  await refresh(t);await stateIs(t,'s.sessionRefreshStatus==="fresh"&&s.sessionDataSource==="server"',"read recovered");await pulseTableConnection();
  await until(t,`!${testVisible(warningTrigger)}`,"clean recovered warning summary disappears");
  assert.deepEqual((await rowGeometry(t)).rows,initial.rows,"read recovery moves player targets");
  // Simulate elapsed >45s in a disposable browser clock, NOT by setting
  // application state. Withhold future canonical reads and deliver a real
  // SSE heartbeat to exercise the production freshness renderer. There are
  // no new operations or invented permissions.
  ledgerMode="hold";
  try{
    await evalJS(t,'window.__qaRealNow=Date.now;Date.now=()=>window.__qaRealNow()+46000');
    await pulseTableConnection();
    await stateIs(t,'Date.now()-Date.parse(s.sessionLastConfirmedAt)>45000&&s.sessionRefreshStatus!=="failed"&&s.apiReachable===true',"verified server view has aged past 45 seconds");
    await waitVisible(t,warningTrigger,"stale-but-connected status must be discoverable");
    assert.deepEqual((await rowGeometry(t)).rows,initial.rows,"45s stale status moves player targets");
    await openConnectionStatus(t);
    assert.match(await evalJS(t,`document.querySelector(${JSON.stringify(warningDialog)}).innerText`),/свер|давно|не обнов|провер|verify|verification|stale/i,"stale-but-connected condition is not mislabeled as healthy");
    await closeConnectionStatus(t);
  }finally{await evalJS(t,'Date.now=window.__qaRealNow;delete window.__qaRealNow');releaseLedger();}
  await refresh(t);await stateIs(t,'s.sessionRefreshStatus==="fresh"&&s.sessionDataSource==="server"',"fresh table after clock fixture restored");await pulseTableConnection();
  await until(t,`!${testVisible(warningTrigger)}`,"stale warning clears only on verified recovery");
  assert.deepEqual((await rowGeometry(t)).rows,initial.rows,"recovery after stale status moves player targets");
  assert.equal(committed.length,1,"only one intended buy-in across all connection transitions");
  assert.equal((await journal(t)).length,0,"no duplicate or stranded commands after recovery");
  console.log("PASS stable row layout while online-pending, offline-pending, ledger read error, and stale >45s; all warnings reachable and one exact buy-in");
}
// The screenshot complaint concerned the always-visible clutter, not loss of
// capabilities. Re-enter fresh 0/1/12-player tables through the actual PWA
// session route, with isolated storage per scenario and admin privileges only
// in these synthetic fixtures. Exercise hidden actions via the visible menu.
async function compactTableScenario(count,width,height){
  resetFixture(count,"admin");
  const {browserContextId}=await cdp("Target.createBrowserContext",{});
  try{
    const fromLobby=count===1&&width===390;
    const t=await tab(width,height,browserContextId,fromLobby?"/":"/session/"+id),total=count*openingAmount;
    if(fromLobby){
      await until(t,`document.body.dataset.screen==="lobby"&&document.querySelector("#active-session-select").value===${JSON.stringify(id)}&&${testVisible("#open-workspace-btn")}`,"PWA home shows current session");
      await tap(t,"#open-workspace-btn");
      await until(t,`location.pathname===${JSON.stringify("/session/"+id)}`,"continue current session as user does");
    }
    await stateIs(t,`s.session?.id===${JSON.stringify(id)} && s.players.length===${count} && s.session.totalChips===${total} && s.adminMode && s.replayIdentityVerified && s.localRuntimeStatus==="available"`,"verified compact fixture");
    await until(t,'!!navigator.serviceWorker.controller && document.querySelector("#global-sync-bar").hidden',"quiet healthy fixture");
    assert.equal(await evalJS(t,`document.documentElement.scrollWidth<=innerWidth+1&&document.querySelectorAll('#players-wrap .player-row').length===${count}`),true);
    assert.equal(await evalJS(t,'document.querySelector("#active-roster-count").textContent'),String(count));
    assert.equal(await evalJS(t,menuOpen),false);
    await assertTargets(t,[menuTrigger]);
    assert.match(await evalJS(t,`document.querySelector(${JSON.stringify(menuTrigger)}).getAttribute('aria-label')||''`),/действ|меню|actions|menu/i);
    for(const selector of [nominalAction,addAction,deleteAction,"#finish-session-hint","#session-last-record"])
      assert.equal(await visible(t,selector),false,`${selector} must not occupy the normal table`);
    assert.equal(await visible(t,"#finish-session-btn"),true,"finish remains discoverable");
    assert.equal(await evalJS(t,'document.querySelector("#operations-panel").open'),false,"journal remains collapsed on phone");
    assert.equal(await evalJS(t,'document.querySelector("#session-operations-count").textContent'),String(count));
    if(count)await assertTargets(t,[quick(a),player(a)]);
    // Keyboard and trusted touch both expose the native disclosure, and Escape
    // returns focus to its named trigger rather than keeping focus hidden.
    await evalJS(t,`document.querySelector(${JSON.stringify(menuTrigger)}).focus({preventScroll:true})`);
    await pressKey(t,"Enter");await until(t,menuOpen,"keyboard expands table menu");
    for(const action of [nominalAction,addAction,deleteAction])await waitVisible(t,action);
    await assertTargets(t,[nominalAction,addAction,deleteAction]);
    await pressKey(t,"Escape");await until(t,`!${menuOpen}`,"Escape closes table menu");
    assert.equal(await evalJS(t,`document.activeElement===document.querySelector(${JSON.stringify(menuTrigger)})`),true);
    // Opening the disclosure is popup-only: it must not shift the underlying
    // table/row actions, especially while another finger is about to tap.
    const menuPoint=await point(t,menuTrigger);
    const geometry=()=>evalJS(t,`(async()=>{
      await document.fonts.ready;await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
      const header=document.querySelector('.session-quick-actions').getBoundingClientRect();
      return {header:[header.width,header.height],rows:[document.querySelector('.session-players-panel'),...document.querySelectorAll('#players-wrap .player-row')].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y+scrollY,r.width,r.height]})};
    })()`);
    const closedGeometry=await geometry();
    await touch(t,menuPoint);await until(t,menuOpen,"touch opens actions");
    const expandedGeometry=await geometry();
    assert.deepEqual(expandedGeometry,closedGeometry,"opening menu shifted the roster (previous/current): "+JSON.stringify([closedGeometry,expandedGeometry]));
    await tap(t,'.session-active-roster-heading');await until(t,`!${menuOpen}`,"outside tap closes table menu");
    assert.deepEqual(await geometry(),closedGeometry,"closing menu shifted roster");
    await noMutationSince(t,0,0);
    // Add and set nominal remain accessible, including an empty table. Opening
    // and cancellation are previews only; no direct/queued operations.
    await selectTableAction(t,addAction);await waitVisible(t,'#modal-form select[name="player_id"]');
    await closeDialog(t);await noMutationSince(t,0,0);
    await selectTableAction(t,nominalAction);await waitVisible(t,amount);
    await setAmount(t,nominal);await tap(t,confirm);await until(t,`!${modalOpen}`,"nominal saved");
    await noMutationSince(t,0,0);
    if(count)assert.match(await evalJS(t,`document.querySelector(${JSON.stringify(quick(a))}).textContent`),/750/);
    assert.equal(await visible(t,"#finish-session-hint"),false,"nominal configuration did not expose a blocker");
    await tap(t,"#finish-session-btn");await until(t,modalOpen,"finish review on demand");
    assert.ok(await visible(t,".session-finish-review"));
    if(count){
      const description=await evalJS(t,'document.querySelector("#modal-description").textContent');
      assert.match(description,/Сначала выведите оставшиеся фишки|First record the rest of the chips/i);
      assert.ok(description.replace(/[^0-9]/g,"").includes(String(total)),"actual remaining chips in review");
      assert.equal(await visible(t,confirm),false,"nonzero balance must not expose a finish confirmation");
    }else{
      await waitVisible(t,confirm,"zero balance may explicitly confirm finish");
      assert.equal(await evalJS(t,`document.querySelector(${JSON.stringify(confirm)}).disabled`),false);
    }
    await closeDialog(t);await noMutationSince(t,0,0);
    assert.equal(await visible(t,"#finish-session-hint"),false,"cancelled review does not leave a permanent warning");
    // Deletion must be an admin menu action, not an always-visible red block.
    // A rapid repeated physical tap at its old coordinates must never submit
    // a delete or any other ledger operation without explicit confirmation.
    await openTableMenu(t);const oldPoint=await point(t,deleteAction);
    await touch(t,oldPoint);await until(t,modalOpen,"delete confirmation from the menu");
    await until(t,`!${menuOpen}`,"delete selected from the menu");
    await touch(t,oldPoint);await noMutationSince(t,0,0);
    if(!await evalJS(t,modalOpen)){
      // The first verified confirmation may have been dismissed by this
      // outside tap. Deliberately reopen to test the separate cancel control.
      await selectTableAction(t,deleteAction);await until(t,modalOpen,"new delete confirmation");
    }
    assert.match(await evalJS(t,'document.querySelector("#modal-description").textContent'),/все её операции|все ее операции|all its operations/i);
    assert.match(await evalJS(t,'document.querySelector("#modal-description").textContent'),/нельзя отменить|cannot be undone/i);
    await waitVisible(t,confirm);await assertTargets(t,[confirm,cancel]);
    await noMutationSince(t,0,0);await closeDialog(t);await noMutationSince(t,0,0);
    assert.equal(await visible(t,deleteAction),false,"closing confirmation does not reopen clutter");
    assert.equal(await evalJS(t,`document.activeElement===document.querySelector(${JSON.stringify(menuTrigger)})`),true,"restore focus to visible menu trigger");
    if(count===12&&width===390)await checkChangingConnection(t,total);
    if(count===1&&width===390){
      // On a cached, verified table, common actions remain available offline;
      // destructive administrative deletion may not be queued or executed.
      await setOffline(t,true);await openConnectionStatus(t);await closeConnectionStatus(t);
      await openTableMenu(t);
      for(const action of [nominalAction,addAction])await waitVisible(t,action);
      if(await visible(t,deleteAction)&&!await evalJS(t,`document.querySelector(${JSON.stringify(deleteAction)}).disabled`)){
        await selectTableAction(t,deleteAction);await delay(450);assert.equal(await evalJS(t,modalOpen),false,"offline delete confirmation must not allow deletion");
      } else await pressKey(t,"Escape");
      await selectTableAction(t,addAction);await waitVisible(t,'#modal-form select[name="player_id"]');
      // A real preceding offline admin warning must not cover the modal's
      // cancellation control, even on a shorter available keyboard viewport.
      if(await visible(t,"#page-notice")){
        const separated=()=>evalJS(t,`(()=>{const n=document.querySelector('#page-notice').getBoundingClientRect(),c=document.querySelector('#modal-cancel-btn').getBoundingClientRect();return n.bottom<=c.top||n.top>=c.bottom||n.right<=c.left||n.left>=c.right})()`);
        assert.equal(await separated(),true,"notice overlaps Cancel");
        await cdp("Emulation.setDeviceMetricsOverride",{width:390,height:410,deviceScaleFactor:1,mobile:true,screenWidth:390,screenHeight:844},t);
        await evalJS(t,'new Promise(requestAnimationFrame).then(()=>new Promise(requestAnimationFrame))');
        assert.equal(await separated(),true,"notice overlaps Cancel on keyboard-sized viewport");
        await closeDialog(t);
        await cdp("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true,screenWidth:390,screenHeight:844},t);
      }else await closeDialog(t);
      await noMutationSince(t,0,0);
      await setOffline(t,false);await evalJS(t,'window.dispatchEvent(new Event("online"))');
      await until(t,'document.querySelector("#global-sync-bar").hidden',"reconnected quiet table");
      await tap(t,quick(a));await waitClean(t,1,total+nominal);await waitVisible(t,"#session-last-record");
      await waitVisible(t,"#session-undo-last-btn");
      assert.match(await evalJS(t,'document.querySelector("#session-last-record-text").textContent'),/Алексей/);
      assert.match(await evalJS(t,'document.querySelector("#session-last-record-text").textContent'),/750/);
      await assertTargets(t,["#session-undo-last-btn"]);
      assert.equal(await evalJS(t,'document.querySelector("#session-operations-count").textContent'),"2");
      // A receipt is temporary; the game log remains complete and reversible.
      await until(t,`!${testVisible("#session-last-record")}`,"recent compact receipt expires");
      await tap(t,"#operations-panel > summary");
      const actual=committed[0].ack.operation_id;
      await waitVisible(t,`[data-reverse-operation="${actual}"]`);
      assert.equal(await evalJS(t,'document.querySelector("#session-operations-count").textContent'),"2");
      assert.equal(committed.length,1);
      // Explicitly confirm deletion only against this synthetic table, making
      // sure the existing admin permission, target, request and navigation
      // contract still works after relocating the trigger.
      await selectTableAction(t,deleteAction);await waitVisible(t,confirm);
      await noMutationSince(t,1,1);
      await tap(t,confirm);await until(t,'document.body.dataset.screen==="lobby"',"confirmed synthetic deletion navigates home");
      assert.equal(adminAttempts.length,1);assert.equal(adminAttempts[0].sessionId,id);assert.ok(deleted);
      assert.equal(committed.length,1);
    }
  }finally{await cdp("Target.disposeBrowserContext",{browserContextId});}
  console.log(`PASS compact table ${width}×${height}, ${count} players: hidden clutter, accessible menu, preview/cancel safety`);
}
async function restrictedTableScenario(accountRole,isFinished){
  resetFixture(1,accountRole);
  if(isFinished){insert("cash_out",a.player_id,openingAmount);finished=true;finishedAt=nextTime();}
  else mayMutate=false;
  const {browserContextId}=await cdp("Target.createBrowserContext",{});
  try{
    const t=await tab(375,667,browserContextId);
    await stateIs(t,`s.session?.id===${JSON.stringify(id)} && s.session.status===${JSON.stringify(isFinished?"finished":"active")} && s.players.length===1 && s.authChecked && s.adminMode===${accountRole==="admin"} && s.session.canMutate===${mayMutate}`,"restricted fixture");
    await until(t,'!!navigator.serviceWorker.controller',"fixture shell ready");
    for(const selector of [nominalAction,addAction,"#finish-session-btn","#session-last-record",quick(a),player(a)])
      assert.equal(await visible(t,selector),false,`${selector} must not be a gameplay action on restricted/finished table`);
    assert.equal(await visible(t,deleteAction),false,"delete never permanent");
    if(isFinished){
      await waitVisible(t,"#session-finished-preview","finished game results retained");
      assert.match(await evalJS(t,'document.querySelector("#session-finished-preview").textContent'),/Алексей/);
      assert.equal(await evalJS(t,'document.querySelector("#session-finished-preview .settlement-balance-row strong").classList.contains("profit-neutral")'),true);
    }else await waitVisible(t,"#session-read-only-hint","read-only notice remains actionable");
    if(accountRole==="admin"&&isFinished){
      await waitVisible(t,menuTrigger,"finished admin menu available");
      await openTableMenu(t);await waitVisible(t,deleteAction);await assertTargets(t,[menuTrigger,deleteAction]);
      for(const selector of [nominalAction,addAction])assert.equal(await visible(t,selector),false,"finished menu only administrative actions");
      await selectTableAction(t,deleteAction);await waitVisible(t,confirm);
      assert.match(await evalJS(t,'document.querySelector("#modal-description").textContent'),/нельзя отменить|cannot be undone/i);
      await noMutationSince(t,0,0);await closeDialog(t);
      assert.equal(await visible(t,deleteAction),false);
      assert.equal(await evalJS(t,`document.activeElement===document.querySelector(${JSON.stringify(menuTrigger)})`),true);
    }else{
      assert.equal(await visible(t,menuTrigger),false,"non-admin read-only/finished table has no empty action menu");
      assert.equal(await visible(t,"#admin-reopen-session-btn"),false);
    }
    await noMutationSince(t,0,0);
  }finally{await cdp("Target.disposeBrowserContext",{browserContextId});}
  console.log(`PASS restricted table ${accountRole}, ${isFinished?"finished":"read-only"}: permission and results retained, no writes`);
}
try {
  for(const [accountRole,isFinished] of [["admin",true],["user",true],["user",false]])await restrictedTableScenario(accountRole,isFinished);
  for(const [count,width,height] of [[0,375,667],[0,390,844],[1,375,667],[1,390,844],[12,375,667],[12,390,844]])await compactTableScenario(count,width,height);
  resetFixture(7);
  const device=await tab(390,844);
  await stateIs(device,`s.session?.id===${JSON.stringify(id)} && s.session?.totalChips===${roster.length*openingAmount} && s.players.length===7 && s.replayIdentityVerified===true && s.localRuntimeStatus==="available"`,"verified durable table");
  await until(device,'!!navigator.serviceWorker.controller',"offline shell installed");
  await until(device,'document.querySelector("#global-sync-bar").hidden',"healthy sync is quiet");
  const staleMode=await evalJS(device,`[...document.querySelectorAll('[data-session-action-mode]')].some(e=>!e.closest('[hidden]')&&e.getClientRects().length>0)`);
  assert.equal(staleMode,false,"global rebuy/cashout mode must not be visible");
  await waitVisible(device,player(a),"player row");

  // Unset standard amount is a configuration flow, never a surprise buy-in.
  let baseline=roster.length*openingAmount;
  await tap(device,quick(a));
  await waitVisible(device,amount,"set explicit session default");
  assert.equal(await evalJS(device,`document.querySelector(${JSON.stringify(amount)}).value`),"");
  await closeDialog(device);
  await noMutationSince(device,0,0);
  await selectTableAction(device,nominalAction);
  await waitVisible(device,amount);
  await setAmount(device,nominal);
  await tap(device,confirm);
  await until(device,'document.querySelector("#modal-root").hidden',"default saved");
  await noMutationSince(device,0,0);
  assert.match(await evalJS(device,`document.querySelector(${JSON.stringify(quick(a))}).textContent`),/750/);
  await assertTargets(device,[quick(a),player(a),menuTrigger]);
  await openTableMenu(device);await assertTargets(device,[nominalAction,addAction]);
  assert.equal(await visible(device,deleteAction),false,"non-admin may not have deletion in the popover");await pressKey(device,"Escape");

  // Reproduce the actual synchronized-warning collapse race: in Chromium
  // a trusted touch's pointerup may retain implicit capture A, yet the
  // synthesized click is hit-tested on a different row B/C if layout moves.
  // Inject only a visual fixture spacer of two rows (no game state change).
  // A retargeted quick buy-in MUST NOT be dispatched; no retry click.
  for(const action of [quick,player]){
    const before=[attempts.length,committed.length];
    const previousAnchor=await evalJS(device,`(()=>{
      const previous=document.documentElement.style.overflowAnchor;
      document.documentElement.style.overflowAnchor="none";
      const spacer=document.createElement("div");spacer.id="qa-layout-shift";
      spacer.style.cssText="height:112px;pointer-events:none;";
      const layout=document.querySelector(".layout");layout.before(spacer);return previous;
    })()`);
    const movedPoint=await point(device,action(a));
    const hitPlayer=await evalJS(device,`(()=>{const e=document.elementFromPoint(...${JSON.stringify(movedPoint)});
      return e?.closest('[data-session-quick-buy-player],[data-session-open-player]')?.dataset.openPlayer
        ||e?.closest('[data-session-quick-buy-player]')?.dataset.sessionQuickBuyPlayer
        ||e?.closest('[data-session-open-player]')?.dataset.sessionOpenPlayer})()`);
    assert.equal(hitPlayer,a.player_id);
    await touchStart(device,movedPoint);
    try {
      await evalJS(device,`(async()=>{document.getElementById("qa-layout-shift").remove();
        await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame)})()`);
      const newHit=await evalJS(device,`(()=>{const e=document.elementFromPoint(...${JSON.stringify(movedPoint)});
        return e?.closest('[data-session-quick-buy-player]')?.dataset.sessionQuickBuyPlayer
          ||e?.closest('[data-session-open-player]')?.dataset.sessionOpenPlayer})()`);
      assert.ok(newHit&&newHit!==a.player_id,"fixture must physically move another player's target into the same point");
    } finally {await touchEnd(device);await evalJS(device,`document.documentElement.style.overflowAnchor=${JSON.stringify(previousAnchor)}`);}
    await noMutationSince(device,...before);
    assert.equal(await evalJS(device,'document.querySelector("#modal-root").hidden'),true,
      "retargeted touch opened a different player's action sheet");
  }

  // The trusted keyboard activation of a deliberately focused player remains
  // accessible after a canceled pointer gesture; the guard is pointer-only.
  await evalJS(device,`document.querySelector(${JSON.stringify(player(a))}).focus({preventScroll:true})`);
  assert.equal(await evalJS(device,`document.activeElement===document.querySelector(${JSON.stringify(player(a))})`),true);
  // Chromium needs the Enter keypress text for native button activation;
  // rawKeyDown alone only dispatches keydown and never the trusted click.
  await cdp("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13,text:"\r",unmodifiedText:"\r"},device);
  await cdp("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13},device);
  await waitVisible(device,".session-player-sheet","keyboard opens the intended player");
  assert.match(await evalJS(device,'document.querySelector(".session-player-sheet").textContent'),/Алексей/);
  await closeDialog(device);
  await noMutationSince(device,0,0);

  // A true physical double tap (same hit point, rapid second tap) must not
  // become two intentional entries. No extra confirmation modal on standard.
  // Hold a real server acknowledgement after its single durable mutation to
  // exercise ordinary healthy syncing, rather than relying on luck to catch
  // UI movement between the physical touches. Geometry must stay stable even
  // when the local pending projection and verified server view alternate.
  const xy=await point(device,quick(a));
  const beforeAck=await rowGeometry(device);let releaseAck;
  holdNextBuyAck=new Promise(resolve=>releaseAck=resolve);
  let pendingGeometry;
  try{
    await touch(device,xy);await delay(35);await touch(device,xy);
    await stateIs(device,`s.session?.totalChips===${baseline+nominal}&&s.sessionPendingCount===1`,"durable buy-in while online server response is held");
    const deadline=Date.now()+5000;while(holdNextBuyAck&&Date.now()<deadline)await delay(20);
    assert.equal(holdNextBuyAck,null,"synthetic server received the one buy-in and held its response");
    assert.equal(committed.length,1);
    pendingGeometry=await rowGeometry(device);
  }finally{releaseAck();holdNextBuyAck=null;}
  await waitClean(device,1,baseline+nominal);
  await until(device,'document.querySelector("#global-sync-bar").hidden',"healthy reconciled table");
  const afterAck=await rowGeometry(device);
  assert.deepEqual(pendingGeometry.rows,beforeAck.rows,"ordinary pending entry shifts player hit targets: "+JSON.stringify([beforeAck,pendingGeometry]));
  assert.deepEqual(afterAck.rows,beforeAck.rows,"acknowledgement shifts player hit targets: "+JSON.stringify([beforeAck,afterAck]));
  await delay(450);
  assert.equal(committed.length,1,"accidental double tap created two entries");
  assert.equal(attempts.length,1,"ordinary quick action unexpectedly sent multiple requests");
  assert.equal(committed[0].body.player_id,a.player_id);
  assert.equal(committed[0].body.chips,nominal);
  assert.equal(await evalJS(device,'document.querySelector("#modal-root").hidden'),true);
  baseline+=nominal;

  // A second *intentional* quick entry is legal after the feedback interval.
  // Simulate a true accidental repeated tap at the same coordinate, but move
  // a different player's button into that point BETWEEN the two gestures.
  // Pointer identity alone cannot reject the second gesture in this case.
  await until(device,'document.querySelector("#global-sync-bar").hidden',"verified first entry");
  await evalJS(device,`(()=>{
    const trace=window.__spatialTapTrace=[];
    document.addEventListener("pointerdown",e=>{const b=e.target.closest?.("[data-session-quick-buy-player]");
      if(b)trace.push({player:b.dataset.sessionQuickBuyPlayer,x:e.clientX,y:e.clientY,time:performance.now()});},true);
  })()`);
  const second=await point(device,quick(a));
  // Even a non-financial disclosure must not open when the second physical
  // tap at a just-accepted quick action's coordinates is visually retargeted.
  const disclosure="#session-table-info > summary";
  assert.equal(await evalJS(device,'document.querySelector("#session-table-info").open'),false);
  await evalJS(device,`(()=>{window.__spatialDisclosureTrace=[];document.addEventListener("pointerdown",e=>{if(e.target.closest?.(${JSON.stringify(disclosure)}))window.__spatialDisclosureTrace.push({x:e.clientX,y:e.clientY,time:performance.now()})},true);})()`);
  await touch(device,second);
  const restoreDisclosure=await relocateControl(device,disclosure,second);
  try{await touch(device,second);}finally{await restoreDisclosure();}
  assert.equal(await evalJS(device,'document.querySelector("#session-table-info").open'),false,"second tap retargeted to table parameters and unexpectedly expanded layout");
  const disclosureTrace=await evalJS(device,'[window.__spatialTapTrace[0],window.__spatialDisclosureTrace[0]]');
  assert.ok(disclosureTrace[1]&&Math.hypot(disclosureTrace[1].x-disclosureTrace[0].x,disclosureTrace[1].y-disclosureTrace[0].y)<=8&&disclosureTrace[1].time-disclosureTrace[0].time<=400,"real retargeted disclosure touch must be at the original point in the guard window");
  const oldPanelStyles=await evalJS(device,`(()=>{
    const panel=document.querySelector(".session-players-panel");
    const styles=[panel.style.transform,panel.style.transition];
    panel.style.transition="none";return styles;
  })()`);
  try {
    await evalJS(device,`(()=>{
      const panel=document.querySelector(".session-players-panel"),q=document.querySelector(${JSON.stringify(quick(c))}),xy=${JSON.stringify(second)};
      panel.style.transform="none";const r=q.getBoundingClientRect();
      panel.style.transform="translateY("+(xy[1]-r.y-r.height/2)+"px)";
      const hit=document.elementFromPoint(xy[0],xy[1])?.closest("[data-session-quick-buy-player]");
      if(hit?.dataset.sessionQuickBuyPlayer!==${JSON.stringify(c.player_id)})throw Error("between-tap fixture did not relocate another player");
    })()`);
    await touch(device,second);
  } finally {
    await evalJS(device,`(()=>{const panel=document.querySelector(".session-players-panel");panel.style.transform=${JSON.stringify(oldPanelStyles[0])};panel.style.transition=${JSON.stringify(oldPanelStyles[1])};})()`);
  }
  // An intentional tap on a different row at a different point must still
  // work; the spatial guard is not a global lock on adding chips.
  const distinctPoint=await point(device,quick(d));
  assert.ok(Math.hypot(distinctPoint[0]-second[0],distinctPoint[1]-second[1])>8);
  await touch(device,distinctPoint);
  const trace=await evalJS(device,'window.__spatialTapTrace.slice(0,3)');
  assert.deepEqual(trace.map(x=>x.player),[a.player_id,c.player_id,d.player_id],
    "fixture must send physical gestures to A then retarget C then distinct D");
  assert.ok(trace[1].time-trace[0].time<=400,"retargeted second gesture must be within repeat interval");
  await waitClean(device,3,baseline+2*nominal);
  assert.deepEqual(committed.slice(1).map(x=>[x.body.player_id,x.body.chips]),[[a.player_id,nominal],[d.player_id,nominal]],
    "spatial repeat must not write C; different coordinate D must remain usable");
  baseline+=nominal; // The second intended A entry remains after undoing D.
  await waitVisible(device,"#session-last-record");
  const own=committed[2].ack.operation_id;
  // Real OperationDTO ledger rows omit request_id: only the mutation receipt
  // has it. Do not accidentally let the fixture mask a lost receipt mapping.
  assert.equal(ops.find(o=>o.id===own).request_id,undefined);

  // A different device's later record cannot change the user-facing undo
  // target. Simulate only server ledger state, then exercise the actual UI.
  const unrelated=insert("buy_in",b.player_id,300);
  await refresh(device);
  await stateIs(device,`s.operations.some(o=>o.id===${JSON.stringify(unrelated.id)})`,"later unrelated record visible");
  await waitVisible(device,"#session-undo-last-btn");
  assert.match(await evalJS(device,'document.querySelector("#session-last-record-text").textContent'),new RegExp(d.name));
  await tap(device,"#session-undo-last-btn");
  // Undo either explicitly confirms the identified operation or immediately
  // reverses it. If a sheet appears it must still identify the same person.
  await until(device,`!document.querySelector("#modal-root").hidden || (async()=>{const {state:s}=await import("/static/js/state.js");return s.session?.totalChips===${baseline+300}})()`,"targeted undo");
  if(await evalJS(device,modalOpen)){
    assert.match(await evalJS(device,'document.querySelector("#modal-root").textContent'),new RegExp(d.name));
    await tap(device,confirm);
  }
  await waitClean(device,4,baseline+300);
  assert.equal(committed[3].body.target_operation_id,own,"undo reversed an unrelated newer operation");
  assert.equal(rows().find(p=>p.player_id===b.player_id).buy_in,openingAmount+300);

  // Explicit double: queue offline. Verify exact session/account/player/nominal
  // and observe a single durable commit containing both *distinct* IDs.
  await setOffline(device,true);
  await openConnectionStatus(device);await closeConnectionStatus(device);
  await openSheet(device,c);
  await assertTargets(device,['.session-player-sheet button']);
  await observeDurableBatch(device);
  const twoAttempts=attempts.length,twoCommitted=committed.length;
  const doublePoint=await point(device,sheetAction("double"));
  await touch(device,doublePoint);
  // A second touch at the old sheet position must not fall through onto
  // a different player's quick button or a newly opened confirmation.
  await delay(35);await touch(device,doublePoint);
  const localTotal=baseline+300+2*nominal;
  await stateIs(device,`s.session?.totalChips===${localTotal} && s.sessionPendingCount===2`,"explicit double recorded offline");
  const queued=(await journal(device)).find(x=>x.sessionId===id);
  assert.ok(queued);
  assert.equal(queued.commands.length,2);
  assert.equal(await evalJS(device,'document.querySelector("#modal-root").hidden'),true,"double tap through sheet opened another dialog");
  assert.equal(queued.snapshot.session.totalChips,localTotal);
  assert.ok(queued.commands.every(x=>x.kind==="buy_in"&&x.payload.player_id===c.player_id&&x.payload.chips===nominal));
  const twoIDs=queued.commands.map(x=>x.request_id);
  assert.equal(new Set(twoIDs).size,2,"double must have two distinct request ids");
  const batches=await readBatch(device);
  assert.equal(batches.length,1,"double writes must become durable in one transaction: "+JSON.stringify(batches));
  assert.deepEqual(new Set(batches[0]),new Set(twoIDs));
  assert.equal(attempts.length,twoAttempts,"offline double leaked API requests");
  assert.equal(committed.length,twoCommitted);
  // Real service-worker navigation, not a JS state reset.
  const timeOrigin=await evalJS(device,'performance.timeOrigin');
  await cdp("Page.reload",{ignoreCache:false},device);
  await until(device,`performance.timeOrigin!==${timeOrigin}`,"offline document reload");
  await stateIs(device,`s.session?.totalChips===${localTotal} && s.sessionPendingCount===2`,"restored two durable entries");
  assert.equal(await evalJS(device,'!!navigator.serviceWorker.controller && performance.getEntriesByType("navigation")[0].workerStart>0 && navigator.onLine===false'),true);
  const restored=(await journal(device)).find(x=>x.sessionId===id);
  assert.deepEqual(restored.commands.map(x=>x.request_id),twoIDs);
  assert.match(await evalJS(device,`document.querySelector(${JSON.stringify(quick(c))}).textContent`),/750/,"session standard not preserved after reload");

  // Intentionally lose the first acknowledgement after committing it. Retry
  // must not duplicate either entry or substitute a new request ID.
  lostAck=true;
  await setOffline(device,false);
  await evalJS(device,'window.dispatchEvent(new Event("online"))');
  await waitClean(device,twoCommitted+2,localTotal);
  const pair=committed.slice(twoCommitted);
  assert.deepEqual(new Set(pair.map(x=>x.body.request_id)),new Set(twoIDs));
  assert.ok(pair.every(x=>x.body.player_id===c.player_id&&x.body.chips===nominal));
  assert.ok(attempts.filter(x=>x.body.request_id===twoIDs[0]).length>=2,"lost ACK was not retried");
  await until(device,'document.querySelector("#global-sync-bar").hidden',"verified sync quiet after reconciliation");

  // Other amount is an explicit confirmation; invalid amount must never be
  // queued, and viewport constraints apply on a small iPhone with keyboard.
  await cdp("Emulation.setDeviceMetricsOverride",{width:375,height:667,deviceScaleFactor:1,mobile:true,screenWidth:375,screenHeight:667},device);
  let safeAreaTested=false;
  try {
    await cdp("Emulation.setSafeAreaInsetsOverride",{insets:{top:44,bottom:34,left:0,right:0}},device);
    safeAreaTested=true;
  }catch(error){console.log("CDP safe-area override unavailable:",error.message);}
  assert.equal(await evalJS(device,'document.documentElement.scrollWidth <= innerWidth+1'),true);
  await openSheet(device,a);await choose(device,"other");await waitVisible(device,amount);
  await delay(350); // deliberate typed confirmation, beyond sheet click-through guard
  const oldAttempts=attempts.length,oldCommitted=committed.length;
  await setAmount(device,"0");
  if(await visible(device,confirm))await tap(device,confirm);
  await until(device,modalOpen,"invalid zero must leave confirmation open");
  await noMutationSince(device,oldAttempts,oldCommitted);
  await setAmount(device,125);
  await cdp("Emulation.setDeviceMetricsOverride",{width:375,height:390,deviceScaleFactor:1,mobile:true,screenWidth:375,screenHeight:667},device);
  await until(device,`(()=>{const e=document.querySelector(${JSON.stringify(confirm)}),r=e.getBoundingClientRect(),v=window.visualViewport;
    return r.height>=44&&r.top>=v.offsetTop&&r.bottom<=v.offsetTop+v.height-(${safeAreaTested}?34:0)+1})()`,"footer fits keyboard and safe area");
  await assertTargets(device,['#modal-root button']);
  await tap(device,confirm);
  await waitClean(device,oldCommitted+1,localTotal+125);
  assert.equal(committed.at(-1).body.chips,125);
  await cdp("Emulation.setDeviceMetricsOverride",{width:375,height:667,deviceScaleFactor:1,mobile:true,screenWidth:375,screenHeight:667},device);
  // The next intended gesture follows the distinct resize/keyboard event and
  // fresh ledger settling; the adversarial in-gesture layout shift is tested above.
  await until(device,'document.querySelector("#modal-root").hidden && document.querySelector("#global-sync-bar").hidden',"custom entry verified and keyboard dismissed");

  // Cashout never prefills a speculative amount; entire table shortcut is
  // unavailable while multiple players remain. No zero write before migration.
  await openSheet(device,a);await choose(device,"cashout");await waitVisible(device,amount);
  await delay(350); // test actual validation, not the preceding sheet tap guard
  assert.equal(await evalJS(device,`document.querySelector(${JSON.stringify(amount)}).value`),"");
  const total=session().total_chips;
  assert.equal(await visible(device,`[data-modal-preset-value="${total}"]`),false,"all-table shortcut must not be presented while multiple players remain");
  for(const value of [0,-1,total+1]){
    const before=[attempts.length,committed.length];
    await setAmount(device,value);if(await visible(device,confirm))await tap(device,confirm);
    await until(device,modalOpen,"invalid cashout must leave confirmation open");
    await noMutationSince(device,...before);
  }
  await setAmount(device,125);
  await tap(device,confirm);
  await waitClean(device,oldCommitted+2,total-125);
  assert.equal(rows().find(p=>p.player_id===a.player_id).in_game,false);
  await openSheet(device,a);
  const cashoutControl=sheetAction("cashout");
  if(await visible(device,cashoutControl)){
    assert.equal(await evalJS(device,`document.querySelector(${JSON.stringify(cashoutControl)}).disabled`),true,"exited player can be cashed out twice");
  }
  await closeDialog(device);
  const rejoinBefore=[attempts.length,committed.length];
  if(await visible(device,quick(a))){
    await tap(device,quick(a));await until(device,modalOpen,"rejoin requires explicit intent");
    await closeDialog(device);
  }
  await noMutationSince(device,...rejoinBefore);

  await tap(device,"#finish-session-btn");
  await until(device,modalOpen,"unbalanced finish review");
  // No finish request must be possible before all chips are accounted for.
  if(await visible(device,confirm)){
    const info=await evalJS(device,`(()=>{const e=document.querySelector(${JSON.stringify(confirm)});return {disabled:e.disabled,text:e.textContent}})()`);
    assert.ok(info.disabled||!/завершить|finish/i.test(info.text),"finish enabled on an unbalanced table");
  }
  await closeDialog(device);
  await noMutationSince(device,...rejoinBefore);

  // Simulate other correctly completed exit records. The remaining player is
  // the *only* one offered the full-table shortcut; simply opening is read-only.
  for(const p of rows().filter(p=>p.in_game&&p.player_id!==c.player_id))insert("cash_out",p.player_id,Math.min(p.buy_in,session().total_chips));
  await refresh(device);const lastTotal=session().total_chips;
  await stateIs(device,`s.session?.totalChips===${lastTotal} && s.players.filter(p=>p.in_game).length===1`,"only last remaining player");
  await openSheet(device,c);await choose(device,"cashout");await waitVisible(device,amount);
  assert.equal(await evalJS(device,`document.querySelector(${JSON.stringify(amount)}).value`),"");
  await waitVisible(device,`[data-modal-preset-value="${lastTotal}"]`,"last-player full-table shortcut");
  await tap(device,`[data-modal-preset-value="${lastTotal}"]`);
  assert.equal(await evalJS(device,`document.querySelector(${JSON.stringify(amount)}).value`),String(lastTotal));
  await noMutationSince(device,...rejoinBefore);
  await tap(device,confirm);
  await waitClean(device,rejoinBefore[1]+1,0);
  assert.ok(rows().every(p=>!p.in_game),"all exit records were confirmed");
  assert.equal(committed.at(-1).body.chips,lastTotal);
  const finishBefore=[attempts.length,committed.length];
  await delay(350);
  await tap(device,"#finish-session-btn");
  await until(device,modalOpen,"balanced finish review");
  await waitVisible(device,confirm,"explicit finish confirmation");
  assert.equal(await evalJS(device,`document.querySelector(${JSON.stringify(confirm)}).disabled`),false);
  await noMutationSince(device,...finishBefore);
  await closeDialog(device);
  await noMutationSince(device,...finishBefore);

  // The legacy/public online path does not have a durable authenticated
  // command journal. It must fall back to explicit confirmation; double
  // cannot be offered as a misleading pair of independent HTTP writes.
  // Inject a remote rejoin on the fixture (no real application write).
  insert("buy_in",c.player_id,1000);
  authEnabled=false;
  const {browserContextId}=await cdp("Target.createBrowserContext",{});
  try {
    const direct=await tab(390,844,browserContextId);
    await stateIs(direct,`!s.authUiEnabled && s.authChecked && s.session?.id===${JSON.stringify(id)} && s.sessionDataSource==="server" && s.session.totalChips===1000`,"public online table");
    await selectTableAction(direct,nominalAction);await waitVisible(direct,amount);
    await setAmount(direct,600);await tap(direct,confirm);
    await until(direct,'document.querySelector("#modal-root").hidden',"public default saved");
    await delay(350);
    const directBefore=[attempts.length,committed.length];
    await tap(direct,quick(c));await waitVisible(direct,amount,"online-only requires explicit buy-in");
    assert.equal(await evalJS(direct,`document.querySelector(${JSON.stringify(amount)}).value`),"600");
    await delay(350);
    assert.deepEqual([attempts.length,committed.length],directBefore,"public quick action sent an implicit write");
    await closeDialog(direct);
    await openSheet(direct,c);
    const double=sheetAction("double");
    if(await visible(direct,double))assert.equal(await evalJS(direct,`document.querySelector(${JSON.stringify(double)}).disabled`),true);
    await closeDialog(direct);
    assert.deepEqual([attempts.length,committed.length],directBefore);
  } finally {await cdp("Target.disposeBrowserContext",{browserContextId});}
  assert.deepEqual(fixtureErrors,[]);
  assert.deepEqual(exceptions,[]);
  console.log("PASS quick-table: explicit default; accidental double-tap once; exact target undo; atomic offline 2×, SW reload & lost-ACK reconciliation; 375/390, keyboard and safe area; invalid/cashout/exit/finish review and online-only fallback safety.");
} finally {
  try {
    proc.kill("SIGTERM");
    await Promise.race([exited, delay(2500)]);
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
      await Promise.race([exited, delay(1000)]);
    }
  } finally {
    releaseLedger();
    server.closeAllConnections();
    server.close();
    await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
  }
}
