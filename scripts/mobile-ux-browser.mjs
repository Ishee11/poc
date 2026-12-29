// Optional Chromium regression for mobile UX. Launch with CHROME_BIN=chromium node scripts/mobile-ux-browser.mjs; loopback synthetic API only.
// Optional regression test: CHROME_BIN=chromium node scripts/offline-first-browser.mjs.
// Uses a disposable browser profile, synthetic players, no real sessions/VPS.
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
const id = "1330ca69-a27a-4f48-984e-09cfea725d2b";
const names = ["Алексей","Борис","Владимир","Геннадий","Дмитрий","Евгений","Константин Александрович"];
const players=names.map((name,i)=>({player_id:"8bb7e35e-0e61-47d9-95cc-22d65b26860"+i,name,player_name:name,in_game:true,buy_in:5000,cash_out:0,profit_money:-5000,profit_chips:-5000,sessions_count:1}));
const operations=players.map((p,i)=>({id:"9330ca69-a27a-4f48-984e-09cfea725d2"+i, type:"buy_in", player_id:p.player_id,chips:5000,created_at:"2026-01-01T10:0"+i+":00Z"})).reverse();
const player = players[0];
const available = [...players,{name:"Иван",player_name:"Иван",player_id:"fictional-extra-id"},{name:"Павел",player_name:"Павел",player_id:"fictional-extra-id-2"}];
let finished = false;
const total = 35000;
const session = () => ({session_id:id,status:finished?"finished":"active",chip_rate:1,big_blind:100,currency:"RUB",
total_buy_in:total,total_cash_out:finished?total:0,total_chips:finished?0:total,created_at:"2026-01-01T10:00:00Z",finished_at:finished?"2026-01-01T13:00:00Z":undefined,can_mutate:true});
let posts = 0;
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
  if (path === "/sessions/ledger") { return json({session:session(),players:players.map(p=>finished?{...p,in_game:false,cash_out:5000,profit_money:0,profit_chips:0}:p),operations}); }
  if (path === "/sessions") return json(req.url.includes("session_id=")?session():[session()]);
  if (path === "/sessions/players") return json(players);
  if (path === "/sessions/operations") return json(operations);
  if (path === "/players") return json(available);
  if(path==="/stats/sessions") return json([session()]);
  if(path==="/stats/players") return json(available.map(p=>({...p,sessions_count:1,profit_money:p.profit_money||0})));
  if (path==="/account/players/available") return json({players:available});
  if (path.startsWith("/stats/") || path.startsWith("/players") || path.startsWith("/account/")) return json([]);
  let file = (path === "/" || path === "/profile" || path.startsWith("/session/") || path.startsWith("/blinds")) ? "index.html"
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
  await cdp("Page.navigate",{url:origin+"/session/"+id},sessionId);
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
try {
  const device = await tab();
  await until(device,'document.querySelectorAll("#players-wrap .player-row").length===7 && !!document.querySelector("[data-session-open-player]")', "synthetic game");
  await until(device,'(async()=>{const s=(await import("/static/js/state.js")).state;return s.sessionDataSource==="server"&&s.localRuntimeStatus==="available"&&s.outboxQueueKnown===true&&document.querySelector("#global-sync-bar")?.hidden===true;})()', "healthy session without informational sync bar");
  const enterAmount=value=>evalJS(device,`(()=>{const e=document.querySelector('#modal-form input[name=chips]');e.value=${JSON.stringify(String(value))};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const openPlayer=async()=>{await tap(device,"[data-session-open-player]");await until(device,'!!document.querySelector(".session-player-sheet")',"player sheet");};
  const openTableMenu=async()=>{if(!await evalJS(device,'document.querySelector("#session-actions-more").open'))await tap(device,"#session-actions-more > summary");await until(device,'document.querySelector("#session-actions-more").open',"table actions expanded");};
  await openTableMenu();await tap(device,"#session-buy-in-default-btn");
  await until(device,'!!document.querySelector("#modal-form input[name=chips]")',"explicit default");
  await enterAmount(5000);
  await tap(device,"#modal-confirm-btn");
  await until(device,'document.querySelector("#modal-root").hidden',"default saved locally");
  await delay(350); // separate history actions from the configuration gesture
  const completeRows=()=>evalJS(device,`(()=>{const q=document.querySelector(".session-quick-actions").getBoundingClientRect();const banner=document.getElementById("session-last-record"),limit=banner&&!banner.hidden&&["fixed","sticky"].includes(getComputedStyle(banner).position)?Math.min(innerHeight,banner.getBoundingClientRect().top):innerHeight;return [...document.querySelectorAll("#players-wrap .player-row")].filter(e=>{const r=e.getBoundingClientRect();return r.top>=q.bottom-2&&r.bottom<=limit+1}).length;})()`);
  const count=await completeRows();
  assert.equal(count,7,`only ${count} complete player cards at 390×844`);
  assert.equal(await evalJS(device,'getComputedStyle(document.getElementById("session-open-results-btn")).display==="none"'),true,"standalone calculations button should be hidden during active play");
  await openTableMenu();
  // Hover translates a menu button by up to 1px over 180ms; Chromium may
  // report 43.9999px during that fractional transform. As in the design
  // system test, settle the finite animation, never weaken the 44px target.
  const menuTargets=await evalJS(device,`(async()=>{
    await document.fonts.ready;const nodes=[...document.querySelectorAll("#session-actions-more > summary, #session-add-player-btn, #session-buy-in-default-btn")];
    const frame=()=>new Promise(requestAnimationFrame);await frame();await frame();
    const finite=nodes.flatMap(e=>e.getAnimations()).filter(a=>a.effect&&Number.isFinite(a.effect.getTiming().iterations));
    await Promise.allSettled(finite.map(a=>a.finished));await frame();await frame();
    return nodes.map(e=>{const r=e.getBoundingClientRect();return {id:e.id||e.tagName,w:r.width,h:r.height}});
  })()`);
  assert.ok(menuTargets.length===3&&menuTargets.every(({w,h})=>Math.min(w,h)>=44),"Actual menu touch target sizes: "+JSON.stringify(menuTargets));
  await tap(device,"#session-actions-more > summary");
  await until(device,'!document.querySelector("#session-actions-more").open',"table actions closed");
  // The last-record banner refers only to the user's new writes. Historical
  // entries remain individually reversible through the expanded operation log.
  await tap(device,"#operations-panel summary");
  await until(device,'!!document.querySelector("[data-reverse-operation]")',"historical operations");
  await tap(device,"[data-reverse-operation]");
  await until(device,'!!document.querySelector("#modal-confirm-btn")',"specific operation undo confirmation");
  assert.match(await evalJS(device,'document.getElementById("modal-description").textContent'),/Константин Александрович/);
  await tap(device,"#modal-cancel-btn");
  if(await evalJS(device,'document.getElementById("operations-panel").open'))await tap(device,"#operations-panel summary");
  await delay(350); // next player sheet is deliberate, not a second touch
  await evalJS(device,"window.scrollTo(0,0)");
  assert.equal(await evalJS(device,'[...document.querySelectorAll("#players-wrap [data-session-quick-buy-player], #players-wrap [data-session-open-player]")].every(e=>{const r=e.getBoundingClientRect();return Math.min(r.width,r.height)>=44})'),true);
  // Simulate scroll and check the fixed interaction band remains visible.
  await evalJS(device,"window.scrollTo(0,document.documentElement.scrollHeight)");
  await delay(80);
  assert.equal(await evalJS(device,'(()=>{const q=document.querySelector(".session-quick-actions").getBoundingClientRect(),g=document.querySelector("#global-sync-bar").getBoundingClientRect();return q.y>=g.bottom-2 && q.y>=0 && q.bottom<innerHeight})()'),true);
  await evalJS(device,"window.scrollTo(0,0)");
  await openPlayer();
  await tap(device,'[data-session-sheet-action="cashout"]');
  await until(device,'!!document.querySelector("#modal-form input[name=chips]")', "cash out dialog");
  assert.equal(await evalJS(device,'document.querySelector(".modal").getAttribute("role")==="dialog" && document.querySelector(".modal").getAttribute("aria-modal")==="true" && document.querySelector(".app").inert'),true);
  const first = await evalJS(device,'[document.querySelector("#modal-description").textContent,document.querySelector("#modal-confirm-btn").textContent,document.querySelector("#modal-form input[name=chips]").value]');
  assert.equal(first[2],"");
  assert.match(first[0],/35[\s\u00a0]000/);
  assert.equal(await evalJS(device,`!!document.querySelector('[data-modal-preset-value="35000"]')`),false);
  await enterAmount(5000);
  assert.match(await evalJS(device,'document.querySelector("#modal-confirm-btn").textContent'),/5[\s\u00a0]000/);
  assert.equal(await evalJS(device,'document.querySelector("#modal-form input[name=chips]").value'),"5000");
  await tap(device,"#modal-cancel-btn");
  assert.equal(await evalJS(device,'!document.querySelector(".app").inert'),true);
  // This is a new deliberate gesture, not a second touch falling through
  // from the recently dismissed player-action sheet.
  await delay(350);
  await openTableMenu();await tap(device,"#session-add-player-btn");
  await until(device,'!!document.querySelector("#modal-form select")', "add player dialog");
  await evalJS(device,'(()=>{const e=document.querySelector("#modal-form select");e.value="__new__";e.dispatchEvent(new Event("change",{bubbles:true}));})()');
  // Simulated available screen after the keyboard appears: footer must be
  // fully visible while the body can scroll independently.
  await cdp("Emulation.setDeviceMetricsOverride",{width:390,height:410,deviceScaleFactor:1,mobile:true,screenWidth:390,screenHeight:844},device);
  await delay(100);
  assert.equal(await evalJS(device,'(()=>{const e=document.querySelector("#modal-confirm-btn"),r=e.getBoundingClientRect(),fields=document.querySelector(".modal-fields");return r.top>=0 && r.bottom<=410 && fields.scrollHeight>=fields.clientHeight && getComputedStyle(fields).overflowY==="auto"})()'),true);
  await tap(device,"#modal-cancel-btn");
  await cdp("Emulation.setDeviceMetricsOverride",{width:375,height:667,deviceScaleFactor:1,mobile:true,screenWidth:375,screenHeight:667},device);
  await evalJS(device,"window.scrollTo(0,0)");
  await delay(100);
  assert.equal(await evalJS(device,'document.documentElement.scrollWidth <= innerWidth+1'),true);
  assert.ok(await completeRows()>=6,"six complete player cards at 375×667");
  // Desktop reveals the existing, single ledger to the right of the players.
  await cdp("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false,screenWidth:1440,screenHeight:900},device);
  await until(device,'document.getElementById("operations-panel").open',"desktop expanded history");
  await evalJS(device,"window.scrollTo(0,0)");
  await delay(120);
  assert.equal(await evalJS(device,'(()=>{const p=document.querySelector(".session-players-panel").getBoundingClientRect(),o=document.querySelector("#operations-panel").getBoundingClientRect(),s=document.querySelector(".session-summary-panel").getBoundingClientRect();return o.x>=p.right&&s.x>=p.right&&o.top<innerHeight&&document.querySelectorAll("#operations-wrap").length===1&&document.querySelectorAll("#players-wrap").length===1})()'),true);
  assert.equal(await completeRows(),7,"all desktop players visible");
  await cdp("Emulation.setDeviceMetricsOverride",{width:768,height:900,deviceScaleFactor:1,mobile:true,screenWidth:768,screenHeight:900},device);
  await until(device,'!document.getElementById("operations-panel").open',"tablet collapsed history");
  assert.equal(await evalJS(device,'document.documentElement.scrollWidth <= innerWidth+1'),true);
  await cdp("Emulation.setDeviceMetricsOverride",{width:375,height:667,deviceScaleFactor:1,mobile:true,screenWidth:375,screenHeight:667},device);
  await evalJS(device,"window.scrollTo(0,0)");
  await delay(100);
  // A trip to the blind clock should return to the same table and standard
  // amount, with no stale global action mode or forced lobby visit.
  await tap(device,"#header-blinds-clock-btn");
  await until(device,'document.body.dataset.screen==="blinds" && document.querySelector("#blinds-current-blinds").textContent==="10 / 20"', "blind clock");
  assert.match(await evalJS(device,'document.getElementById("blinds-back-home-btn").getAttribute("aria-label")'),/игре|game/i);
  await cdp("Network.enable",{},device);
  await cdp("Network.emulateNetworkConditions",{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0},device);
  await until(device,'!document.getElementById("blinds-stale-end").hidden', "expired cached level");
  await tap(device,"#blinds-back-home-btn");
  await until(device,'document.body.dataset.screen==="session" && location.pathname==="/session/'+id+'"', "return offline to original game");
  assert.equal(await evalJS(device,'[...document.querySelectorAll("[data-session-action-mode]")].some(e=>!e.closest("[hidden]")&&e.getClientRects().length)'),false);
  assert.match(await evalJS(device,'document.querySelector("[data-session-quick-buy-player]").textContent'),/5[\s\u00a0]000/);
  await until(device,'!document.querySelector("#session-sync-summary-btn").hidden',"compact offline warning visible");
  await tap(device,"#session-sync-summary-btn");
  await until(device,'document.querySelector("#session-connection-dialog").open && !document.querySelector("#global-sync-bar").hidden',"offline details reachable");
  await tap(device,"#session-connection-close");
  await until(device,'!document.querySelector("#session-connection-dialog").open',"offline details closed");
  await cdp("Network.emulateNetworkConditions",{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1},device);
  await tap(device,"#header-account-btn");
  await until(device,'document.body.dataset.screen==="account" && !document.getElementById("account-footer-actions").hidden',"profile readiness");
  await tap(device,"#account-offline-preflight-btn");
  await until(device,'document.getElementById("offline-preflight-dialog")?.open',"readiness details still reachable");
  await evalJS(device,'document.getElementById("offline-preflight-dialog").close()');
  assert.equal(posts,0,"UI preview should not submit game operations");
  assert.deepEqual(exceptions,[]);
  console.log("PASS: quiet verified status, visible offline warning, mobile rows/touch/sticky/undo, desktop single ledger, readiness in profile, modal amounts and timer return (390×844 / 390×410 / 375×667 / 768×900 / 1440×900).");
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
