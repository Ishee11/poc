// Synthetic, isolated browser contract for the approved Poker visual layout.
// Run: CHROME_BIN=chromium node scripts/visual-regression-browser.mjs
// No production traffic, no real players/payments, no installed browser profile.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const ids={live:"1330ca69-a27a-4f48-984e-09cfea725d25",active:"1330ca69-a27a-4f48-984e-09cfea725d21",finished:"1330ca69-a27a-4f48-984e-09cfea725d22",empty:"1330ca69-a27a-4f48-984e-09cfea725d23",stress:"1330ca69-a27a-4f48-984e-09cfea725d24"};
const names=["Алексей","Борис","Владимир","Геннадий","Дмитрий","Евгений","Константин"];
const longName="СинтетическоеСверхдлинноеИмяИгрокаБезПробелов".repeat(2);
const players=(key)=>key==="empty"?[]:names.map((name,i)=>{
  const buy=key==="stress"?123456789:5000;
  const cash=key==="live"?[0,6500,5000,0,0,0,0][i]:key==="finished"?[2000,11000,5000,5000,5000,4000,3000][i]:0;
  const n=key==="stress"&&i===0?longName:name;
  return {player_id:"8bb7e35e-0e61-47d9-95cc-22d65b26860"+i,name:n,player_name:n,rank:key==="live"?{code:"shark",label:"Акула"}:undefined,in_game:key!=="finished"&&!cash,buy_in:buy,cash_out:cash,profit_money:cash-buy,profit_chips:cash-buy,sessions_count:1};
});
function fixture(key) {
  const p=players(key), done=key==="finished", total_buy_in=p.reduce((s,x)=>s+x.buy_in,0),total_cash_out=p.reduce((s,x)=>s+x.cash_out,0);
  return {session:{session_id:ids[key],status:done?"finished":"active",chip_rate:key==="live"?10:1,big_blind:100,currency:"RUB",total_buy_in,total_cash_out,total_chips:total_buy_in-total_cash_out,created_at:"2026-01-01T10:00:00Z",finished_at:done?"2026-01-01T13:00:00Z":undefined,can_mutate:true},
    players:p,operations:p.map((x,i)=>({id:"9330ca69-a27a-4f48-984e-09cfea725d2"+i,type:"buy_in",player_id:x.player_id,chips:x.buy_in,created_at:"2026-01-01T10:0"+i+":00Z"})).reverse()};
}
const sessions=Object.fromEntries(Object.keys(ids).map(k=>[ids[k],fixture(k)]));
const available=players("active");
const statsRows=players("stress").map((p,i)=>({...p,player_name:p.name,profit_money:i===0?-123456789:i===1?123456789:5000,profit_chips:i===0?-123456789:i===1?123456789:5000,sessions_count:25,total_buy_in:987654321,total_buy_in_money:987654321,avg_buy_in_per_session:12345678,avg_buy_in_money_per_session:12345678,positive_streak:123,last_activity_at:"2026-01-01T10:00:00Z"}));
let posts=0, reads=0, viewFailure=false;
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,"http://127.0.0.1"),path=url.pathname;
  const json=(x,status=200)=>{res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(x));};
  if(req.method!=="GET"){posts++;return json({error:"visual_fixture_read_only"},400);}
  if(path==="/auth/config")return json({enabled:true,offline_first_version:1,offline_timestamp_version:1});
  if(path==="/auth/me")return json({user:{id:"synthetic-visual",role:"user"}});
  if(path==="/account")return json({player:available[0],onboarding_required:false});
  if(path==="/sessions/events"){res.writeHead(200,{"content-type":"text/event-stream"});return res.write(": fixture stream\n\n");}
  if(path==="/blinds-clock")return json({status:"running",remaining_seconds:120,current_level_index:0,levels:[{small_blind:10,big_blind:20,duration_minutes:2}]});
  if(path==="/push/config")return json({enabled:false});
  const table=sessions[url.searchParams.get("session_id")];
  if(path==="/sessions/ledger"){reads++;return table?json(table):json({},404);}
  if(path==="/sessions")return json(table?.session??Object.values(sessions).map(x=>x.session));
  if(path==="/sessions/players")return json(table?.players??[]);
  if(path==="/sessions/operations")return json(table?.operations??[]);
  if(path==="/players")return json(available);
  if(viewFailure&&["/stats/sessions","/stats/players","/stats/player"].includes(path))return json({error:"temporary_fixture_failure"},503);
  if(path==="/stats/sessions")return json(Object.values(sessions).map(x=>x.session));
  if(path==="/stats/players")return json(statsRows);
  if(path==="/stats/player"){const player=statsRows.find(p=>p.player_id===url.searchParams.get("player_id"));return player?json({player,total_sessions_count:0,visible_sessions_count:0,sessions:[]}):json({},404);}
  if(path==="/account/players/available"||path==="/players/unlinked")return json({players:available});
  if(path.startsWith("/stats/")||path.startsWith("/players/")||path.startsWith("/account/")){if(path!=="/players/stats")return json([]);}
  const file=path==="/"||path==="/profile"||path==="/players/stats"||path.startsWith("/player/")||path.startsWith("/session/")||path.startsWith("/blinds")?"index.html":path.startsWith("/static/")?path.slice(8):path.slice(1);
  const target=resolve(web,file);
  if(!target.startsWith(resolve(web)+sep))return json({},400);
  try {const data=await readFile(target),type={".js":"application/javascript",".html":"text/html",".css":"text/css",".svg":"image/svg+xml",".webmanifest":"application/manifest+json",".png":"image/png"};res.writeHead(200,{"content-type":type[extname(target)]||"application/octet-stream","cache-control":"no-store"});res.end(data);}
  catch{json({},404);}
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
async function tab(path) {
  const {targetId} = await cdp("Target.createTarget",{url:"about:blank"});
  const {sessionId} = await cdp("Target.attachToTarget",{targetId,flatten:true});
  await cdp("Runtime.enable",{},sessionId); await cdp("Page.enable",{},sessionId);
  await cdp("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true,screenWidth:390,screenHeight:844},sessionId);
  await cdp("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5},sessionId);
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
  for(let i=0;i<200;i++) {
    try {if(last=await evalJS(t,expression)) return;} catch(e) { last=e.message; }
    await delay(50);
  }
  console.error("diagnostic",await evalJS(t,'[location.pathname,document.body.dataset.screen,document.body.innerText.slice(0,800)]').catch(e=>e.message),exceptions);
  throw Error("Did not reach "+label+"; last value: "+JSON.stringify(last));
}
const tap=async(tab,selector)=>{
  const box= await evalJS(tab,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error("Missing "+${JSON.stringify(selector)});e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
  await cdp("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:box[0],y:box[1]}]},tab);
  await cdp("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]},tab); await delay(100);
};
const failures=[];
async function check(label, test) {
  try {const detail=await test(); console.log("PASS",label,detail??"");}
  catch(e){failures.push(label+": "+e.message); console.error("FAIL",label,e.message);}
}
const stateExpr='(await import("/static/js/state.js")).state';
const visibility=`e=>{if(!e||!e.getClientRects().length)return false;for(let p=e;p;p=p.parentElement){const s=getComputedStyle(p);if(p.hidden||s.display==="none"||s.visibility==="hidden")return false;if(p.tagName==="DETAILS"&&!p.open&&e!==p&&!p.querySelector(':scope > summary')?.contains(e))return false;}return true;}`;
const digits=x=>String(x).replace(/[^0-9]/g,"");
async function metrics(t,width,height,mobile=true){
  await cdp("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile,screenWidth:width,screenHeight:height},t);
  await cdp("Emulation.setTouchEmulationEnabled",{enabled:mobile,maxTouchPoints:mobile?5:1},t);
  await evalJS(t,"window.scrollTo(0,0)");
  await delay(200);
  assert.deepEqual(await evalJS(t,"[innerWidth,innerHeight]"),[width,height]);
}
async function navigate(t,path,condition,label){
  await cdp("Page.navigate",{url:origin+path},t);
  await until(t,condition,label);
  await evalJS(t,"window.scrollTo(0,0)"); await delay(200);
}
const rows=key=>`(async()=>{const s=${stateExpr};return s.authChecked&&s.session?.id===${JSON.stringify(ids[key])}&&s.sessionDataSource==="server"&&s.localRuntimeStatus==="available"&&document.querySelectorAll("#players-wrap .player-row").length===${players(key).length};})()`;
const activeButtons='#screen-session button,#screen-session summary,#global-sync-bar button';
async function countRows(t){
  return evalJS(t,`(()=>{const v=${visibility};const rects=[...document.querySelectorAll('.app-header,#global-sync-bar,.session-quick-actions')].filter(v).map(e=>e.getBoundingClientRect());const floor=Math.max(0,...rects.map(r=>r.bottom));const limit=innerHeight;const cards=[...document.querySelectorAll('#players-wrap .player-row')].filter(v).map(e=>e.getBoundingClientRect());return {floor,limit,rows:cards.map(r=>[Math.round(r.top),Math.round(r.bottom)]),visible:cards.filter(r=>r.top>=floor-1&&r.bottom<=limit+1&&r.left>=-1&&r.right<=innerWidth+1).length,height:innerHeight}})()`);
}
async function touchTargets(t,selector=activeButtons){
  const bad=await evalJS(t,`(()=>{const v=${visibility};return [...document.querySelectorAll(${JSON.stringify(selector)})].filter(v).map(e=>{const r=e.getBoundingClientRect();return {name:e.id||e.getAttribute('aria-label')||e.textContent.trim().slice(0,80),w:Math.round(r.width*10)/10,h:Math.round(r.height*10)/10}}).filter(x=>Math.min(x.w,x.h)<43.9)})()`);
  assert.deepEqual(bad,[],"reachable action areas smaller than 44 CSS px");
}
async function noOverflow(t){
  const dims=await evalJS(t,'[document.documentElement.scrollWidth,innerWidth]');assert.ok(dims[0]<=dims[1]+1,`horizontal page overflow ${dims}`);
}
async function noDuplicateId(t){
  assert.deepEqual(await evalJS(t,'(()=>{const seen=new Set(),dupes=new Set();for(const e of document.querySelectorAll("[id]")){if(seen.has(e.id))dupes.add(e.id);seen.add(e.id)}return [...dupes]})()'),[]);
}
async function dialogNoBusy(t,trigger){
  assert.equal(await evalJS(t,`(()=>{const e=document.querySelector(${JSON.stringify(trigger)});return e?.getAttribute("aria-busy")==="true"||e?.dataset.loading==="true"||e?.classList.contains("is-loading")||document.querySelector("#modal-root")?.dataset.submitting==="true"})()`),false,"pre-confirmation modal must not show request-in-progress");
}
const playerTrigger='[data-session-open-player]';
const openPlayer=async t=>{await tap(t,playerTrigger);await until(t,'!!document.querySelector(".session-player-sheet")',"player sheet");};
const enterAmount=(t,value)=>evalJS(t,`(()=>{const e=document.querySelector('#modal-form input[name=chips]');e.value=${JSON.stringify(String(value))};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
try {
  const device=await tab("/session/"+ids.active);
  await until(device,rows("active"),"active fixture seven players");
  await until(device,`(async()=>{const s=${stateExpr};return s.replayIdentityVerified===true})()`,"offline grant initialized");
  await metrics(device,390,844);
  // Explicit configuration is local preference, not a financial operation.
  await tap(device,"#session-actions-more > summary");
  await until(device,'document.querySelector("#session-actions-more").open',"table actions expanded");
  await tap(device,"#session-buy-in-default-btn");
  await until(device,'!!document.querySelector("#modal-form input[name=chips]")',"standard setup");
  await enterAmount(device,5000);
  await tap(device,"#modal-confirm-btn");
  await until(device,'document.querySelector("#modal-root").hidden',"standard saved");
  assert.equal(posts,0);
  await check("390×844: all seven player cards fully visible, unobscured by sticky actions",async()=>{const r=await countRows(device);assert.equal(r.visible,7,JSON.stringify(r));return JSON.stringify(r.rows)});
  await check("390: minimum 44px active controls; no horizontal page overflow",async()=>{await touchTargets(device);await noOverflow(device);});
  await check("healthy active game hides informational synchronization bars",async()=>{const shown=await evalJS(device,`(()=>{const v=${visibility};return ["#global-sync-bar","#session-sync-status","#session-sync-status-detail","#session-sync-summary-btn"].filter(s=>v(document.querySelector(s)))})()`);assert.deepEqual(shown,[]);});
  await check("active game has no separate calculations CTA",async()=>{const shown=await evalJS(device,`(()=>{const v=${visibility};return v(document.getElementById("session-open-results-btn"))})()`);assert.equal(shown,false);});
  await metrics(device,375,667);
  await check("375×667: six fully visible players",async()=>{const r=await countRows(device);assert.ok(r.visible>=6,JSON.stringify(r));return JSON.stringify(r.rows)});
  await check("375: minimum 44px active controls and responsive layout",async()=>{await touchTargets(device);await noOverflow(device)});
  await metrics(device,1440,900,false);
  await check("1440: player list and summary/ledger areas form two nonoverlapping columns; all IDs unique",async()=>{
    const layout=await evalJS(device,`(()=>{const v=${visibility},p=document.querySelector('.session-players-panel').getBoundingClientRect();const sides=[...document.querySelectorAll('.session-summary-panel,#operations-panel')].filter(v).map(e=>{const r=e.getBoundingClientRect();return {id:e.id||e.className,left:r.left,right:r.right,top:r.top,bottom:r.bottom}});return {p:{left:p.left,right:p.right,top:p.top,bottom:p.bottom},sides}})()`);
    assert.ok(layout.sides.some(r=>(r.right<=layout.p.left+2||r.left>=layout.p.right-2)&&Math.min(r.bottom,layout.p.bottom)>Math.max(r.top,layout.p.top)),JSON.stringify(layout));await noDuplicateId(device);await noOverflow(device);
  });
  await metrics(device,390,844);
  await check("forced-colors actions distinguish amounts, other value and cashout without hue",async()=>{
    await cdp("Emulation.setEmulatedMedia",{features:[{name:"forced-colors",value:"active"}]},device);
    try {
      assert.equal(await evalJS(device,"matchMedia('(forced-colors: active)').matches"),true);
      await openPlayer(device);
      const data=await evalJS(device,`(()=>{const v=${visibility},actions=[...document.querySelectorAll(".session-player-sheet [data-session-sheet-action]")].filter(v);return {labels:Object.fromEntries(actions.map(e=>[e.dataset.sessionSheetAction,e.innerText.trim()])),globalMode:[...document.querySelectorAll("[data-session-action-mode]")].some(v)}})()`);
      assert.equal(data.globalMode,false);
      assert.ok(["cashout","double","other","standard"].every(key=>key in data.labels));
      assert.ok(Object.values(data.labels).every(Boolean)&&new Set(Object.values(data.labels)).size===Object.keys(data.labels).length);
      assert.match(data.labels.standard,/5[\s\u00a0]000/);
      assert.match(data.labels.double,/10[\s\u00a0]000/);
      assert.match(data.labels.cashout,/к[эе]ш.?аут|вывести/i);
      await touchTargets(device,'.session-player-sheet button');
      await tap(device,"#modal-cancel-btn");
      await until(device,'document.querySelector("#modal-root").hidden',"player sheet closed");
      await delay(350); // subsequent preview represents a separate gesture
    } finally {await cdp("Emulation.setEmulatedMedia",{features:[]},device);}
  });
  await check("confirmation preview is not a request, cancel emits no writes",async()=>{
    const before=posts, trigger=playerTrigger;
    await openPlayer(device);await tap(device,'[data-session-sheet-action="cashout"]');
    await until(device,'!!document.querySelector("#modal-form input[name=chips]")',"cash-out preview");
    assert.equal(await evalJS(device,'document.querySelector("#modal-form input[name=chips]").value'),"");
    try {await dialogNoBusy(device,trigger);await touchTargets(device,'#modal-root button');assert.equal(posts,before);}
    finally{await tap(device,"#modal-cancel-btn");await until(device,'document.getElementById("modal-root").hidden',"cancel dismissed");}
    assert.equal(posts,before);assert.equal(await evalJS(device,`(async()=>{const s=${stateExpr};return s.sessionPendingCount})()`),0);
  });
  await navigate(device,"/session/"+ids.finished,rows("finished"),"finished seven with nonzero result");
  await check("finished game: 35000 total contributions and withdrawals, 0 remaining but nonzero balances",async()=>{
    const data=await evalJS(device,`(()=>{const v=${visibility};return {counts:[...document.querySelectorAll('#stat-buy-in,#stat-cash-out')].filter(v).map(e=>e.innerText),profits:[...document.querySelectorAll('#session-finished-preview .settlement-balance-row')].filter(v).map(e=>{const amount=e.querySelector('strong');return {name:e.querySelector('span').innerText,amount:amount.innerText,tone:amount.className}}),mutations:[...document.querySelectorAll('#players-wrap [data-session-quick-buy-player],#players-wrap [data-session-open-player],#session-add-player-btn,#finish-session-btn')].filter(v).length}})()`);
    assert.deepEqual(data.counts.map(digits),["35000","35000"]);assert.equal(data.mutations,0);
    assert.equal(data.profits.length,7,JSON.stringify(data));
    const moneyText=s=>s.replace(/\s+/g,'').replace(/₽$/,'').replace('−','-');
    const actual=Object.fromEntries(data.profits.map(x=>[x.name,{amount:moneyText(x.amount),tone:x.tone}]));
    const expected=Object.fromEntries(names.map((name,i)=>{const amount=[-3000,6000,0,0,0,-1000,-2000][i];return[name,{amount:amount>0?"+"+amount:String(amount),tone:amount>0?"profit-positive":amount<0?"profit-negative":"profit-neutral"}]}));
    assert.deepEqual(actual,expected,"all seven inline player balances, signs and neutral zero must match the ledger");
    // A completed game's primary KPI must be nonzero total contributed money;
    // a small neutral zero remainder may stay visible as secondary context.
    const summary=await evalJS(device,`(()=>{const v=${visibility},hero=document.getElementById('stat-total-money'),rem=document.getElementById('stat-total-chips');const size=e=>e?parseFloat(getComputedStyle(e).fontSize):0;return{hero:v(hero)?hero.innerText:'',heroSize:size(hero),remainder:v(rem)?rem.innerText:'',remainderSize:size(rem),warn:rem?.closest('.stat')?.classList.contains('on-table-warning'),clear:rem?.closest('.stat')?.classList.contains('on-table-clear')}})()`);
    assert.equal(digits(summary.hero),"35000",JSON.stringify(summary));
    if(summary.remainder){assert.equal(digits(summary.remainder),"0");assert.ok(summary.heroSize>=summary.remainderSize*1.35,JSON.stringify(summary));assert.equal(summary.warn,false);assert.equal(summary.clear,false);}
    return JSON.stringify(summary);
  });
  await check("finished game shows inline player results, no separate calculations CTA or proposed transfers",async()=>{const data=await evalJS(device,`(()=>{const v=${visibility};return{cta:v(document.getElementById("session-open-results-btn")),panel:v(document.querySelector("#session-finished-preview"))||v(document.querySelector("#session-settlement-panel")),transfers:[...document.querySelectorAll("#session-finished-preview .settlement-transfer-row,#settlement-wrap .settlement-transfer-row")].filter(v).length,archive:v(document.querySelector("#session-historical-transfers")),roster:v(document.getElementById("finished-roster-details")),text:document.querySelector("#screen-session").innerText}})()`);assert.equal(data.cta,false);assert.equal(data.panel,true);assert.equal(data.transfers,0);assert.equal(data.archive,false);assert.equal(data.roster,false);assert.doesNotMatch(data.text,/Предлагаемые переводы|Подробнее о расчёте и архив|Ранее сохранённые переводы|Подробности по игрокам|Suggested transfers|Calculation details and archive|Previously saved transfers|Player details/);await noDuplicateId(device);});
  await navigate(device,"/session/"+ids.finished+"/results",`(async()=>{const s=${stateExpr};return ["results","session"].includes(document.body.dataset.screen)&&s.session?.id===${JSON.stringify(ids.finished)}&&s.sessionDataSource==="server"&&document.querySelectorAll('#settlement-wrap .settlement-balance-row').length===7})()`,"finished settlement results");
  await check("results route retains all player amounts but not suggested transfers",async()=>{
    const data=await evalJS(device,`(()=>{const v=${visibility};const panel=document.querySelector('#session-settlement-panel');return {text:panel.innerText,rows:panel.querySelectorAll('.settlement-balance-row').length,transfers:panel.querySelectorAll('.settlement-transfer-row,.settlement-transfer-note').length,paymentButtons:[...panel.querySelectorAll('button')].filter(v).filter(e=>/оплатить|погасить|pay now|mark paid/i.test(e.innerText)).length}})()`);
    assert.equal(data.rows,7);assert.equal(data.transfers,0);assert.equal(data.paymentButtons,0);assert.doesNotMatch(data.text,/Предлагаемые переводы|Suggested transfers/);await noOverflow(device);
  });
  await navigate(device,"/players/stats",`(async()=>{const s=${stateExpr};return document.body.dataset.screen==="players-stats"&&s.playersStatsRows?.length===7&&s.playersStatsViewStatus==="fresh"})()`,"statistics with long name and large values");
  await metrics(device,768,1024,false);
  await check("healthy statistics hides informational synchronization bars",async()=>{const shown=await evalJS(device,`(()=>{const v=${visibility};return ["#global-sync-bar","#players-stats-cache-status"].filter(s=>v(document.querySelector(s)))})()`);assert.deepEqual(shown,[]);});
  await check("768 statistics: each visible table cell/card contained, no inaccessible clipped columns",async()=>{
    const data=await evalJS(device,`(()=>{const v=${visibility},wrap=document.querySelector('#players-stats-wrap');const table=wrap.querySelector('table'),visibleTable=v(table);const bad=[];if(visibleTable){const tr=table.getBoundingClientRect();if(tr.left<0||tr.right>innerWidth+1)bad.push('table outside viewport');for(const e of table.querySelectorAll('td,th')){if(!v(e))continue;const r=e.getBoundingClientRect();if(r.left<-1||r.right>innerWidth+1||e.scrollWidth>e.clientWidth+1)bad.push(e.innerText.slice(0,80));const range=document.createRange();range.selectNodeContents(e);for(const q of range.getClientRects())if(q.left<r.left-1||q.right>r.right+1)bad.push('text: '+e.innerText.slice(0,80));}}else {const cards=[...wrap.querySelectorAll('[data-open-player]')].filter(v);if(cards.length!==7)bad.push('missing responsive player cards');for(const e of cards){const r=e.getBoundingClientRect();if(r.left<0||r.right>innerWidth+1||e.scrollWidth>e.clientWidth+1)bad.push(e.innerText.slice(0,80));}}return{table:visibleTable,bad,text:wrap.innerText}})()`);
    assert.equal(data.bad.length,0,JSON.stringify(data.bad.slice(0,12)));assert.ok(digits(data.text).includes("123456789"));await noOverflow(device);await noDuplicateId(device);
  });
  await check("768 statistics expansion exposes all five detailed metrics and player navigation",async()=>{
    const selector='.stats-overview-row[data-stats-toggle]';
    const info=await evalJS(device,`(()=>{const row=document.querySelector(${JSON.stringify(selector)});if(!row)return null;row.click();const id=row.getAttribute('aria-controls');return{id,expanded:row.getAttribute('aria-expanded')}})()`);
    assert.ok(info?.id&&info.expanded==='true',JSON.stringify(info));
    const detail=await evalJS(device,`(()=>{const v=${visibility};const e=document.getElementById(${JSON.stringify(info.id)});const g=e?.querySelector('.stats-detail-grid');return {visible:v(e),items:[...(g?.children||[])].filter(v).length,profile:v(e?.querySelector('[data-stat-open-player]')),text:g?.innerText}})()`);
    assert.equal(detail.visible,true);assert.ok(detail.items>=5,JSON.stringify(detail));assert.equal(detail.profile,true);await noOverflow(device);await noDuplicateId(device);
  });
  await check("temporary statistics failure retains expanded cached metrics and visible retry",async()=>{
    const previous=await evalJS(device,`document.querySelector('[data-stats-toggle][aria-expanded=true]')?.dataset.statsToggle`);assert.ok(previous);
    viewFailure=true;
    try {
      await evalJS(device,`(async()=>{await (await import('/static/js/ui/player.js')).loadPlayersStatsPage();return true})()`);
      const observed=await evalJS(device,`(async()=>{const s=${stateExpr},e=document.querySelector('#players-stats-cache-status');return {status:s.playersStatsViewStatus,count:s.playersStatsRows.length,hidden:e.hidden,retry:!!e.querySelector('button'),expanded:document.querySelector('[data-stats-toggle][aria-expanded=true]')?.dataset.statsToggle}})()`);
      assert.deepEqual(observed,{status:"cached",count:7,hidden:false,retry:true,expanded:previous});
    } finally {viewFailure=false;}
  });
  await metrics(device,390,844);
  await navigate(device,"/player/"+available[0].player_id,`(async()=>{const s=${stateExpr};return document.body.dataset.screen==="player"&&s.authChecked&&s.playerDetailViewStatus==="fresh"})()`,"fresh player detail");
  await check("healthy player detail hides informational view bar; stale data remains actionable",async()=>{
    const fresh=await evalJS(device,`(()=>{const e=document.querySelector('#player-detail-cache-status');return {hidden:e.hidden,text:e.textContent}})()`);assert.equal(fresh.hidden,true);assert.match(fresh.text,/\d{2}\.\d{2}\.\d{4}/);
    viewFailure=true;
    try {
      await evalJS(device,`(async()=>{const s=${stateExpr};await(await import('/static/js/ui/player.js')).loadPlayerDetail(s.selectedPlayerId,{replace:true,preserveFilters:true});return true})()`);
      const stale=await evalJS(device,`(async()=>{const s=${stateExpr},e=document.querySelector('#player-detail-cache-status');return {status:s.playerDetailViewStatus,hidden:e.hidden,retry:!!e.querySelector('button'),retained:!!s.selectedPlayerDetail}})()`);
      assert.deepEqual(stale,{status:"cached",hidden:false,retry:true,retained:true});
    } finally {viewFailure=false;}
  });
  await navigate(device,"/",`(async()=>{const s=${stateExpr};return document.body.dataset.screen==="lobby"&&s.authChecked&&s.lobbyViewStatus==="fresh"})()`,"healthy lobby");
  await check("healthy lobby hides informational synchronization bars",async()=>{const shown=await evalJS(device,`(()=>{const v=${visibility};return ["#global-sync-bar","#lobby-cache-status"].filter(s=>v(document.querySelector(s)))})()`);assert.deepEqual(shown,[]);});
  await check("temporary lobby failure preserves cached session list and visible retry",async()=>{
    const before=await evalJS(device,`(async()=>{const s=${stateExpr};return s.overviewSessionPageItems.map(x=>x.session_id)})()`);assert.ok(before.length>0);
    viewFailure=true;
    try {
      await evalJS(device,`(async()=>{await(await import('/static/js/ui/lobby.js')).loadSessions();return true})()`);
      const stale=await evalJS(device,`(async()=>{const s=${stateExpr},e=document.querySelector('#lobby-cache-status');return{status:s.lobbyViewStatus,ids:s.overviewSessionPageItems.map(x=>x.session_id),hidden:e.hidden,retry:!!e.querySelector('button')}})()`);assert.deepEqual(stale,{status:"cached",ids:before,hidden:false,retry:true});
    } finally {viewFailure=false;}
  });
  await navigate(device,"/session/"+ids.live,rows("live"),"partial cash-outs at ten chips per ruble");
  await check("active ranks, statuses and signed cash balances follow the game rate",async()=>{
    const result=await evalJS(device,`(()=>{
      const v=${visibility};
      return [...document.querySelectorAll('#players-wrap .player-row')].slice(0,3).map(row=>{
        const money=row.querySelector('[data-player-profit]');
        const status=row.querySelector('[data-player-status]');
        return [v(row.querySelector('.player-rank-shark')),v(status),status.classList.contains('in-game'),v(money),money.className,money.textContent.replaceAll(' ','').replaceAll(' ','')];
      });
    })()`);
    assert.deepEqual(result,[
      [true,true,true,true,"profit-negative","−500₽"],
      [true,true,false,true,"profit-positive","+150₽"],
      [true,true,false,true,"profit-neutral","0₽"]
    ]);
    await noOverflow(device);
  });
  await navigate(device,"/session/"+ids.empty,rows("empty"),"empty active fixture");
  await check("empty game: no phantom rows, add-player enabled, zero remainder genuine",async()=>{
    assert.equal(await evalJS(device,`(()=>{const v=${visibility};const e=document.querySelector('#session-add-player-btn');return v(e)&&!e.disabled&&document.querySelectorAll('#players-wrap .player-row').length===0})()`),true);
    assert.equal(digits(await evalJS(device,"document.getElementById('stat-total-chips').innerText")),"0");await noOverflow(device);
  });
  await navigate(device,"/session/"+ids.stress,rows("stress"),"long-name large-sum game");
  await check("stress: very long name and 864197523 chips do not overlap action targets",async()=>{
    const data=await evalJS(device,`(()=>{const v=${visibility};return [...document.querySelectorAll('#players-wrap .player-row')].filter(v).map(row=>{const r=row.getBoundingClientRect(),a=[...row.querySelectorAll('[data-session-quick-buy-player]')].find(v),main=row.querySelector('.row-main')?.getBoundingClientRect(),q=a?.getBoundingClientRect();return {name:row.querySelector('[data-player-name], [data-session-open-player]')?.textContent.length||0,box:[r.left,r.right],overlap:!!(q&&main&&main.right>q.left+1&&main.bottom>q.top&&main.top<q.bottom),target:q?Math.min(q.width,q.height):0}})})()`);
    assert.equal(data.length,7);assert.ok(data.some(x=>x.name>=longName.length));assert.ok(data.every(x=>!x.overlap&&x.target>=43.9&&x.box[0]>=-1&&x.box[1]<=391),JSON.stringify(data));assert.equal(digits(await evalJS(device,"document.getElementById('stat-total-chips').innerText")),"864197523");await noOverflow(device);
  });
  // Use the ordinary durable write path while Chromium is truly offline. No
  // server mutation is possible, and all IDB/fixture state is discarded.
  await navigate(device,"/session/"+ids.active,rows("active"),"active fixture before offline write");
  await check("offline commit starts busy only after confirm; expanded ledger and queue evidence survive refresh",async()=>{
    const before=posts;
    await cdp("Network.enable",{},device);
    await evalJS(device,`document.getElementById('operations-panel').open=true`);
    await cdp("Network.emulateNetworkConditions",{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0},device);
    await until(device,"navigator.onLine===false","actually offline");
    await until(device,`(()=>{const v=${visibility};return v(document.querySelector('#session-sync-summary-btn'))})()`,"actionable offline warning remains visible");
    await tap(device,"#session-sync-summary-btn");
    await until(device,'document.querySelector("#session-connection-dialog").open',"offline details reachable");
    assert.equal(await evalJS(device,`(()=>{const v=${visibility};return v(document.querySelector("#global-sync-bar"))})()`),true);
    await tap(device,"#session-connection-close");
    await until(device,'!document.querySelector("#session-connection-dialog").open',"offline details closed");
    await delay(350);
    await openPlayer(device);
    await tap(device,'[data-session-sheet-action="other"]');
    await until(device,'!!document.querySelector("#modal-form input[name=chips]")',"offline custom buy-in preview");
    await enterAmount(device,5000);
    // Deliberate typed confirmation follows the short sheet click-through
    // guard. The separate quick-table test exercises the actual rapid taps.
    await delay(350);
    await evalJS(device,`window.__submitEvidence=[];new MutationObserver(records=>{for(const r of records){if(r.attributeName==='data-submitting')window.__submitEvidence.push({old:r.oldValue,now:r.target.dataset.submitting});}}).observe(document.querySelector('#modal-root'),{attributes:true,attributeOldValue:true,attributeFilter:['data-submitting']})`);
    await tap(device,"#modal-confirm-btn");
    await until(device,`(async()=>{const s=${stateExpr};return s.sessionPendingCount===1&&s.session?.totalChips===40000&&document.getElementById('modal-root').hidden})()`,"one durable local command");
    assert.ok(await evalJS(device,"window.__submitEvidence.length>0"),"confirmed action should expose submission state");
    await tap(device,"#session-sync-summary-btn");
    await until(device,'document.querySelector("#session-connection-dialog").open',"pending detailed state reachable");
    const evidence=await evalJS(device,`(()=>{const v=${visibility};const p=document.getElementById('operations-panel');return{open:p.open,pending:v(document.querySelector('#global-sync-bar'))&&document.getElementById('global-sync-bar').innerText,indicator:document.querySelector('#session-sync-status').dataset.syncStatus,row:!!p.querySelector('.operation-pending,.operation-sync-label')}})()`);
    await tap(device,"#session-connection-close");
    assert.equal(evidence.open,true);assert.match(evidence.pending,/1/);assert.match(evidence.indicator,/offline_pending/);assert.ok(evidence.row);assert.equal(posts,before);
  });
  await check("all scenarios synthetic only, no server writes or uncaught exceptions",()=>{assert.equal(posts,0);assert.ok(reads>0);assert.deepEqual(exceptions,[]);});
  if(failures.length)throw Error(`${failures.length} visual regression(s):\n${failures.join("\n")}`);
} finally {
  try {proc.kill("SIGTERM");await Promise.race([exited,delay(2500)]);if(proc.exitCode===null&&proc.signalCode===null){proc.kill("SIGKILL");await Promise.race([exited,delay(1000)]);}}
  finally {server.closeAllConnections();server.close();await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});}
}
