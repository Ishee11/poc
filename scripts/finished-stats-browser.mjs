// Chromium regression for compact finished and statistics views. Run with
// CHROME_BIN=chromium node scripts/finished-stats-browser.mjs; localhost only.
// Uses a disposable browser profile, synthetic players, no real sessions/VPS.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile, mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const id = "1330ca69-a27a-4f48-984e-09cfea725d2b";
const names = ["Алексей","Борис","Владимир","Геннадий","Дмитрий","Евгений","Константин Александрович"];
const payoffs = [7500,6500,6000,5000,4500,3500,2000];
const players=names.map((name,i)=>({player_id:"8bb7e35e-0e61-47d9-95cc-22d65b26860"+i,name,player_name:name,in_game:true,buy_in:5000,cash_out:0,profit_money:-5000,profit_chips:-5000,sessions_count:1}));
const finishedPlayers = players.map((p,i)=>({...p,in_game:false,cash_out:payoffs[i],profit_money:payoffs[i]-5000,profit_chips:payoffs[i]-5000}));
const player = players[0];
const available = [...players,{name:"Иван",player_name:"Иван",player_id:"fictional-extra-id"},{name:"Павел ОдинОченьДлинныйНепрерывныйЭлементИмени",player_name:"Павел ОдинОченьДлинныйНепрерывныйЭлементИмени",player_id:"fictional-extra-id-2"}];
let finished = false, empty = false;
const total = 35000;
const session = () => ({session_id:id,status:finished?"finished":"active",chip_rate:1,big_blind:100,currency:"RUB",
total_buy_in:total,total_cash_out:finished?total:0,total_chips:finished?0:total,created_at:"2026-01-01T10:00:00Z",finished_at:finished?"2026-01-01T13:00:00Z":undefined,can_mutate:true});
function operations(){return players.flatMap((p,i)=>[{id:"purchase-"+i,type:"buy_in",player_id:p.player_id,chips:5000,created_at:`2026-01-01T10:0${i}:00Z`},...(finished?[{id:"cash-out-"+i,type:"cash_out",player_id:p.player_id,chips:payoffs[i],created_at:`2026-01-01T12:0${i}:00Z`}]:[])]).sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at));}
const statMoney=[2500,1500,1000,0,-500,-1500,-3000,86520000,-9876543210];
const stats = available.map((p,i)=>({...p,sessions_count:12-i,profit_money:statMoney[i],profit_chips:statMoney[i],last_activity_at:"2026-01-01T13:00:00Z",avg_buy_in_per_session:5000,avg_buy_in_money_per_session:5000,positive_streak:i%2}));
const historyIds=["1","2"].map(i=>`7330ca69-a27a-4f48-984e-09cfea725d2${i}`);
const playerDetail = {player:{...stats[0],total_buy_in:10000,total_cash_out:12500,sessions_count:2,money_by_currency:[{currency:"RUB",total_buy_in_money:5000,total_cash_out_money:7500,profit_money:2500,avg_profit_per_session:2500,roi_percent:50}]},total_sessions_count:2,visible_sessions_count:2,sessions:historyIds.map((session_id,i)=>({session_id,status:"finished",chip_rate:1,big_blind:100,currency:i?"USD":"RUB",session_created_at:"2026-01-01T10:00:00Z",session_finished_at:"2026-01-01T13:00:00Z",last_activity_at:"2026-01-01T13:00:00Z",buy_in_chips:5000,cash_out_chips:i?5000:7500,profit_chips:i?0:2500,profit_money:i?0:2500}))};
let posts = 0, archiveReads = 0;
const server = createServer(async (req,res) => {
  const path = new URL(req.url,"http://127.0.0.1").pathname;
  const json = (x, status=200) => { res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(x)); };
  if (req.method !== "GET") { posts++; return json({},400); }
  if (path === "/auth/config") return json({enabled:true,offline_first_version:1});
  if (path === "/auth/me") return json({user:{id:"synthetic-A",role:"user"}});
  if (path === "/account") return json({player,onboarding_required:false});
  if (path === "/sessions/events") { res.writeHead(200,{"content-type":"text/event-stream"});return res.write(": test stream\n\n"); }
  if (path === "/blinds-clock") return json({status:"running",remaining_seconds:2,current_level_index:0,
levels:[{small_blind:10,big_blind:20,duration_minutes:2},{small_blind:20,big_blind:40,duration_minutes:3}]});
  if (path === "/push/config") return json({enabled:false});
  if (path === "/sessions/ledger") { return json({session:session(),players:finished?finishedPlayers:players,operations:operations()}); }
  if (path === "/sessions") return json(req.url.includes("session_id=")?session():[session()]);
  if (path === "/sessions/players") return json(finished?finishedPlayers:players);
  if (path === "/sessions/operations") return json(operations());
  if(path==="/sessions/history")return json({operations:operations(),total:operations().length,has_more:false,revision:"synthetic"});
  if (path === "/players") return json(available);
  if(path==="/stats/sessions") return json([session()]);
  if(path==="/stats/players") return json(empty?[]:stats);
  if(path==="/stats/player") return json(playerDetail);
  if(path==="/settlement-transfers") {
    archiveReads++;
    return json([{id:"archived-synthetic-transfer",from:players[0].player_id,to:players[1].player_id,amount:123}]);
  }
  if (path==="/account/players/available") return json({players:available});
  if (path.startsWith("/stats/") || path==="/players/unlinked" || path.startsWith("/account/")) return json([]);
  let file = (path === "/" || path === "/profile" || path.startsWith("/session/") || path.startsWith("/blinds") || path.startsWith("/player/") || path==="/players/stats") ? "index.html"
    : path.startsWith("/static/") ? path.slice(8) : path.slice(1);
  const target = resolve(web,file);
  if (!target.startsWith(resolve(web)+sep)) return json({},400);
  try {
    const data = await readFile(target), type = {".js":"application/javascript",".html":"text/html",".css":"text/css",
      ".svg":"image/svg+xml",".webmanifest":"application/manifest+json",".png":"image/png"};
    res.writeHead(200,{"content-type":type[extname(target)]||"application/octet-stream"});res.end(data);
  } catch { json({},404); }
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
async function tab() {
  const {targetId} = await cdp("Target.createTarget",{url:"about:blank"});
  const {sessionId} = await cdp("Target.attachToTarget",{targetId,flatten:true});
  await cdp("Runtime.enable",{},sessionId); await cdp("Page.enable",{},sessionId);
  await cdp("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true,screenWidth:390,screenHeight:844},sessionId);
  await cdp("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5},sessionId);
  await cdp("Page.addScriptToEvaluateOnNewDocument",{source:`localStorage.setItem("poker-ui-language","ru")`},sessionId);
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
async function noOverflow(t,what) {
  const rects = await evalJS(t,`(()=>({width:innerWidth,document:document.documentElement.scrollWidth,tables:[...document.querySelectorAll('.screen.active .table-wrap')].filter(e=>e.getBoundingClientRect().width>0).map(e=>[e.scrollWidth,e.clientWidth]),overflow:[...document.querySelectorAll('.screen.active .table-wrap *')].filter(e=>e.getBoundingClientRect().width>0 && (e.scrollWidth>e.clientWidth+1 || e.getBoundingClientRect().right>e.closest('.table-wrap').getBoundingClientRect().right+1)).slice(0,20).map(e=>[e.tagName,e.className,e.innerText?.slice(0,100),e.getBoundingClientRect().width,e.clientWidth,e.scrollWidth,e.getBoundingClientRect().right])}))()`);
  assert.ok(rects.document<=rects.width+1,`${what} page overflows: ${JSON.stringify(rects)}`);
  for(const [w,cw] of rects.tables) assert.ok(w<=cw+1,`${what} table overflow ${w}/${cw} ${JSON.stringify(rects.overflow)}`);
}
async function snapshot(t,file) {
  const out=process.env.POKER_SCREENSHOT_DIR;
  if(!out) return;
  await mkdir(out,{recursive:true});
  const shot=await cdp("Page.captureScreenshot",{format:"png",fromSurface:true},t);
  await writeFile(join(out,file+".png"),Buffer.from(shot.data,"base64"));
}
try {
  const browser=await tab();
  async function visit(path,wait){await cdp('Page.navigate',{url:origin+path},browser);await until(browser,wait,path);}
  for(const [w,h] of [[390,844],[768,1024],[1440,900]]) {
    await cdp("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:w===390,screenWidth:w,screenHeight:h},browser);
    finished=false;
    await visit('/session/'+id,'document.querySelectorAll("#players-wrap .player-row").length===7 && document.querySelector("#session-results-hint")?.textContent?.includes("после завершения")');
    assert.equal(await evalJS(browser,'document.querySelector("#session-finished-preview").hidden'),true);
    assert.equal(await evalJS(browser,'(()=>{const e=document.getElementById("finished-roster-details");return !e.hidden&&e.open})()'),true);
    await visit('/session/'+id+'/results','document.body.dataset.screen==="results" && document.querySelector("#settlement-wrap")?.innerText.includes("после завершения")');
    assert.equal(await evalJS(browser,'document.querySelectorAll("#settlement-wrap .settlement-balance-row").length'),0);
    finished=true;
    const beforeArchive=archiveReads;
    const finalWait='document.body.dataset.screen==="session" && !document.querySelector("#session-finished-preview").hidden && document.querySelectorAll("#session-finished-preview .settlement-balance-row").length===7 && !document.querySelector("#session-finished-preview .settlement-preliminary")';
    await visit('/session/'+id,finalWait);
    assert.equal(await evalJS(browser,'document.querySelector("#stat-total-money").textContent.replace(/\\s/g,"")'),"35000₽");
    assert.equal(await evalJS(browser,'document.querySelector("#stat-total-chips").textContent'),"0");
    const balances=await evalJS(browser,'[...document.querySelectorAll("#session-finished-preview .settlement-balance-row strong")].map(e=>e.textContent.replace(/\\s/g,""))');
    assert.deepEqual(balances,["+2500₽","+1500₽","+1000₽","0₽","−500₽","−1500₽","−3000₽"]);
    assert.equal(await evalJS(browser,'document.querySelector("#session-finished-preview .settlement-balance-row .profit-neutral").textContent.replace(/\\s/g,"")'),"0₽");
    assert.equal(await evalJS(browser,'document.querySelectorAll("#session-finished-preview .settlement-transfer-row,#session-finished-preview .settlement-transfer-note").length'),0);
    assert.doesNotMatch(await evalJS(browser,'document.querySelector("#screen-session").innerText'),/Предлагаемые переводы|Подробнее о расчёте и архив|Ранее сохранённые переводы|Подробности по игрокам/);
    assert.equal(await evalJS(browser,'document.getElementById("finished-roster-details").hidden && !document.getElementById("finished-roster-details").open'),true);
    assert.equal(await evalJS(browser,'document.querySelector("#session-historical-transfers").hidden'),true);
    assert.equal(archiveReads,beforeArchive);
    await noOverflow(browser,"finished "+w); await snapshot(browser,w+"-finished");
    await visit('/session/'+id+'/results','document.body.dataset.screen==="results" && document.querySelectorAll("#settlement-wrap .settlement-balance-row").length===7');
    assert.deepEqual(await evalJS(browser,'[...document.querySelectorAll("#settlement-wrap .settlement-balance-row strong")].map(e=>e.textContent.replace(/\\s/g,""))'),balances);
    assert.equal(await evalJS(browser,'document.querySelectorAll("#settlement-wrap .settlement-transfer-row,#settlement-wrap .settlement-transfer-note").length'),0);
    await noOverflow(browser,"results "+w); await snapshot(browser,w+"-results");
    // Previously saved transfers are not lost. They are read on demand
    // within the old direct results route only, with no mutation controls.
    assert.equal(archiveReads,beforeArchive);
    await evalJS(browser,'document.getElementById("historical-transfers").open=true');
    await until(browser,'document.getElementById("historical-transfers-content").innerText.includes("123")',"read-only archived transfer");
    assert.equal(archiveReads,beforeArchive+1);
    assert.equal(await evalJS(browser,'document.querySelectorAll("#historical-transfers-content .settlement-transfer-row").length'),1);
    assert.equal(await evalJS(browser,'document.querySelectorAll("#historical-transfers-content button").length'),0);
    await evalJS(browser,'document.getElementById("historical-transfers").open=false');
    await visit('/players/stats','document.body.dataset.screen==="players-stats" && document.querySelectorAll(".stats-overview-row").length===9');
    const firstStats=await evalJS(browser,'[...document.querySelectorAll(".stats-overview-row .stats-money-cell strong")].map(e=>e.textContent.replace(/\\s/g,""))');
    assert.deepEqual(firstStats,["+86520000₽","+2500₽","+1500₽","+1000₽","0₽","-500₽","-1500₽","-3000₽","-9876543210₽"]);
    assert.equal(await evalJS(browser,'document.querySelector(".stats-overview-row .profit-neutral").textContent.replace(/\\s/g,"")'),"0₽");
    await noOverflow(browser,"stats "+w);await snapshot(browser,w+"-stats");
    await evalJS(browser,'document.querySelector(".stats-overview-row").click()');
    assert.equal(await evalJS(browser,'!document.querySelector(".stats-detail-row").hidden && document.querySelector(".stats-detail-row dl").children.length===5'),true);
    await noOverflow(browser,"expanded stats "+w);
    await evalJS(browser,`document.querySelector('[data-stats-toggle="${player.player_id}"]').click();document.querySelector('[data-stat-open-player="${player.player_id}"]').click()`);
    await until(browser,'document.body.dataset.screen==="player" && !!document.querySelector(".player-sessions-disclosure") && document.querySelector("#player-detail-cache-status").textContent.startsWith("Обновлено")',"profile opened");
    await evalJS(browser,'document.querySelector(".player-sessions-disclosure").open=true');
    assert.match(await evalJS(browser,'document.querySelector(".player-sessions-disclosure").innerText'),/0\s*\$/);
    await noOverflow(browser,"player history "+w);await snapshot(browser,w+"-player-history");
    empty=true;
    await visit('/players/stats','document.body.dataset.screen==="players-stats" && document.querySelector("#players-stats-cache-status").textContent.startsWith("Обновлено") && document.querySelector("#players-stats-wrap").className==="empty" && document.querySelector("#players-stats-summary").textContent.includes("0")');
    await noOverflow(browser,"empty stats "+w);empty=false;
  }
  assert.equal(posts,0); assert.deepEqual(exceptions,[]);
  console.log("PASS: finished preview/results, signed exact amounts, neutral zero, compact statistics, expandable details, player history and empty state (390/768/1440).");
} finally {
  try {
    proc.kill("SIGTERM");
    await Promise.race([exited, delay(2500)]);
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
      await Promise.race([exited, delay(1000)]);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
  }
}
