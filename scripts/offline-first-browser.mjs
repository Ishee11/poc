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
const player = { player_id: "8bb7e35e-0e61-47d9-95cc-22d65b268609", player_name: "Synthetic-Test-Player", name: "Synthetic-Test-Player", in_game:true, buy_in: 50, cash_out: 0, profit_chips:-50, profit_money:-50 };
let user = "A", partialOutage = false, recoveringMe = 0, recoveringWrites = 0, unexpectedWrites = 0;
const newGames = new Map();
const server = createServer(async (req,res) => {
  const path = new URL(req.url,"http://127.0.0.1").pathname;
  const json = (x, status=200) => { res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(x)); };
  const lane = req.headers["x-fixture-lane"];
  if (lane === "recovery" && path === "/auth/config" && partialOutage) return; // simulates only this GET hanging
  if (lane === "recovery" && path === "/auth/me") recoveringMe++;
  if (lane === "recovery" && ["/offline/v1/sessions/start","/offline/v1/sessions/start-with-buy-in"].includes(path) && req.method==="POST") {
    let raw=""; for await (const chunk of req) raw+=chunk;
    const cmd=JSON.parse(raw);
    assert.equal(req.headers["x-poker-account"],"A"); newGames.set(cmd.client_id,cmd.default_buy_in_chips);recoveringWrites++;
    return json({session_id:cmd.client_id,...(path.endsWith("start-with-buy-in") && {default_buy_in_chips:cmd.default_buy_in_chips})});
  }
  if (req.method==="POST" && (path.startsWith("/offline/v1/") || path.startsWith("/sessions/") || path.startsWith("/operations/"))) { unexpectedWrites++; return json({},400); }
  if (path === "/sessions/ledger" && newGames.has(new URL(req.url,"http://127.0.0.1").searchParams.get("session_id")))
    return json({session:{session_id:new URL(req.url,"http://127.0.0.1").searchParams.get("session_id"),
      default_buy_in_chips:newGames.get(new URL(req.url,"http://127.0.0.1").searchParams.get("session_id")),
      status:"active",chip_rate:1,big_blind:2,currency:"RUB",total_buy_in:0,total_cash_out:0,total_chips:0,created_at:"2026-01-01T10:00:00Z",can_mutate:true},players:[],operations:[]});
  if (path === "/fixture-blank") { res.writeHead(200,{"content-type":"text/html"}); return res.end("<!doctype html><title>Fixture</title>"); }
  if (path === "/auth/config") return json({enabled:true,offline_first_version:1});
  if (path === "/auth/me") return user ? json({user:{id:user,role:"user"}}) : json({},401);
  if (path === "/auth/logout") { user = null;return json({}); }
  if (path === "/account") return json({player,onboarding_required:false});
  if (path === "/sessions/events") { res.writeHead(200,{"content-type":"text/event-stream"});return res.write(": test stream\n\n"); }
  if (path === "/sessions/ledger") return user === "A" ? json({session:{session_id:id,status:"active",chip_rate:1,big_blind:2,currency:"RUB",
    total_buy_in:50,total_cash_out:0,total_chips:50,created_at:"2026-01-01T10:00:00Z",can_mutate:true},players:[player],operations:[]}) : json({},403);
  if (path === "/sessions") return user === "A" ? json({session_id:id,status:"active",chip_rate:1,big_blind:2,currency:"RUB",
    total_buy_in:50,total_cash_out:0,total_chips:50,created_at:"2026-01-01T10:00:00Z",can_mutate:true}) : json({},403);
  if (path === "/sessions/players") return user === "A" ? json([player]) : json({},403);
  if (path === "/sessions/operations") return user === "A" ? json([]) : json({},403);
  if (path === "/players/unlinked" || path === "/account/players/available") return json({players:[]});
  if (path === "/admin/accounts") return json({accounts:[],total:0});
  if (path.startsWith("/stats/") || path.startsWith("/players") || path.startsWith("/account/")) return json([]);
  let file = (path === "/" || path === "/profile" || path.startsWith("/session/")) ? "index.html"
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
async function tab(noDB=false,{browserContextId,lane,path="/session/"+id,newWindow=false}={}) {
  const {targetId} = await cdp("Target.createTarget",{url:"about:blank",browserContextId,...(newWindow?{newWindow:true}:{})});
  const {sessionId} = await cdp("Target.attachToTarget",{targetId,flatten:true});
  await cdp("Runtime.enable",{},sessionId);await cdp("Page.enable",{},sessionId);
  if(lane) {
    await cdp("Network.enable",{},sessionId);
    await cdp("Network.setExtraHTTPHeaders",{headers:{"X-Fixture-Lane":lane}},sessionId);
    // Keep actual refresh lifecycle and timeout logic; only compress wall-clock
    // cost of waiting for the periodic visible-page tick and hung HTTP timer.
    await cdp("Page.addScriptToEvaluateOnNewDocument",{source:
      'const interval=window.setInterval.bind(window), timeout=window.setTimeout.bind(window);window.setInterval=(cb,ms,...a)=>interval(cb,ms===15000?600:ms,...a);window.setTimeout=(cb,ms,...a)=>timeout(cb,ms===5000?200:ms,...a);'},sessionId);
  }
  if(noDB) await cdp("Page.addScriptToEvaluateOnNewDocument",{source:
    'Object.defineProperty(window,"indexedDB",{get:()=>({open(){throw new Error("storage disabled for test");}})})'},sessionId);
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
  for(let i=0;i<80;i++) {
    try {if(last=await evalJS(t,expression)) return;} catch(e) { last=e.message; }
    await delay(50);
  }
  console.error("diagnostic",await evalJS(t,'(async()=>{const s=(await import("/static/js/state.js")).state;return [s.authChecked,s.authUser?.id,s.session?.totalChips,s.sessionLocalRevision,s.localRuntimeStatus,s.sessionRefreshStatus,document.getElementById("stat-total-chips")?.textContent];})()').catch(e=>e.message),exceptions);
  throw Error("Did not reach "+label+"; last value: "+JSON.stringify(last));
}
const state = '(await import("/static/js/state.js")).state';
try {
  const lobby=await tab(false,{path:"/"});
  await until(lobby,'Boolean(navigator.serviceWorker?.controller)',"first-install lobby receives an active controller");
  assert.equal(await evalJS(lobby,'performance.getEntriesByType("navigation")[0].type'),"navigate");
  console.log("PASS: clean lobby installs the shell and is controlled without navigating during activation");
  // Fresh, independent storage: we can prove no past outbox was ever used.
  const isolatedContext = await cdp("Target.createBrowserContext");
  const unavailable = await tab(true, {browserContextId:isolatedContext.browserContextId});
  await until(unavailable,'(async()=>{const s='+state+';return s.authChecked && s.localRuntimeStatus==="unavailable" && s.session?.totalChips===50 && document.body.dataset.screen==="session";})()', "online-only display when fresh IndexedDB is disabled");
  console.log("PASS: online-only session still opens with IndexedDB disabled on a proven clean profile");
  // But the original account has already initialized a durable store.
  await until(lobby,'(async()=>{const s='+state+';return s.localRuntimeStatus==="available"&&Boolean(localStorage.getItem("poker-local-instance-v1:account:A"));})()', "known storage marker");
  const deniedUsed = await tab(true);
  await until(deniedUsed,'(async()=>{const s='+state+';return s.authChecked && s.localRuntimeStatus==="frozen"&&s.storageNeedsRecovery;})()', "previously initialized user with denied IDB freezes");
  const beforeDeniedWrites=unexpectedWrites;
  assert.equal(await evalJS(deniedUsed,'(async()=>{const identity=await import("/static/js/offline-identity.js");return identity.gameWritesSupported()||identity.canReplay()})()'),false);
  await evalJS(deniedUsed,'document.getElementById("start-session-toggle")?.click();document.querySelector("[data-session-quick-buy-player]")?.click();');
  await delay(400);
  assert.equal(unexpectedWrites,beforeDeniedWrites);
  console.log("PASS: previously initialized account with inaccessible DB freezes; no direct write");
  // Completely remove the DB while retaining the localStorage instance
  // mirror. New DB opening successfully is not evidence that the old queue was empty.
  const evictionContext=await cdp("Target.createBrowserContext"), eviction=await tab(false,{browserContextId:evictionContext.browserContextId});
  await until(eviction,'(async()=>{const s='+state+';return s.localRuntimeStatus==="available"&&Boolean(localStorage.getItem("poker-local-instance-v1:account:A"));})()', "instance before eviction");
  const instance=await evalJS(eviction,'localStorage.getItem("poker-local-instance-v1:account:A")');
  // Navigate away from the app first, so an in-flight background refresh
  // cannot reopen its connection during the synthetic eviction.
  await cdp("Page.navigate",{url:origin+"/fixture-blank"},eviction);
  await until(eviction,'location.pathname==="/fixture-blank"&&document.readyState==="complete"', "fixture document without app");
  await evalJS(eviction,`(async()=>{await new Promise((ok,err)=>{const r=indexedDB.deleteDatabase("poker-session-local-v3-"+encodeURIComponent("account:A"));r.onsuccess=ok;r.onerror=()=>err(r.error);});return true;})()`);
  await cdp("Page.navigate",{url:origin+"/session/"+id},eviction);
  await until(eviction,'(async()=>{const s='+state+';return s.authChecked&&s.localRuntimeStatus==="frozen"&&s.localStorageLossDetected&&!s.outboxQueueKnown;})()', "evicted DB is not silently adopted");
  assert.equal(await evalJS(eviction,'localStorage.getItem("poker-local-instance-v1:account:A")'),instance);
  assert.equal(await evalJS(eviction,'(async()=>{const identity=await import("/static/js/offline-identity.js");return identity.gameWritesSupported()||identity.canReplay()})()'),false);
  console.log("PASS: deleted DB is distinguished from inaccessible clean storage; adoption requires acknowledgement");
  const a = await tab(false,{newWindow:true}), b = await tab(false,{newWindow:true});
  for(const t of [a,b]) await until(t,'(async()=>{const s='+state+';return s.session?.id==="'+id+'" && s.localRuntimeStatus==="available" && document.body.dataset.screen==="session";})()', "authenticated session");
  // Exercise an actual cross-tab IDB transaction; the other tab's UI must
  // reflect it without manual refresh, with no server signal.
  await delay(350);
  const written = await evalJS(a,'(async()=>{const c=(await import("/static/js/scoped-local-db.js")).scopedClient(); const s=await c.readSessionSnapshot("'+id+'");s.session.totalChips=57;s.local_revision++;return c.writeServerSnapshotIfRevision(s,s.local_revision-1);})()');
  assert.equal(written,true,"controlled transaction must commit");
  await until(b,'document.getElementById("stat-total-chips")?.textContent==="57"', "cross-tab durable snapshot");
  console.log("PASS: the second tab rehydrates a newer committed revision");
  // Same-origin auth storage change as produced by a different tab's login.
  user="B";
  await evalJS(a,'(async()=>{const {saveOfflineGrant}=await import("/static/js/offline-identity.js");saveOfflineGrant({id:"B"});return true;})()');
  await until(b,'(async()=>{const s='+state+';return s.authChecked && s.authUser?.id==="B" && !s.session && !document.querySelector("#players-wrap")?.textContent.includes("Synthetic-Test-Player");})()', "switch to B without A's table");
  console.log("PASS: another-account tab cannot display previous user’s cached table");
  // Legacy outbox stays quarantined. No payload, actor or table is exposed.
  const legacyView=await evalJS(a,'(async()=>{const {LOCAL_DB_NAME,createLocalDatabaseClient,readLegacyOutboxCount}=await import("/static/js/offline-db.js");const db=createLocalDatabaseClient({name:LOCAL_DB_NAME});const now=new Date().toISOString();await db.writeLocalSessionBatch({session_id:"legacy-private",session:{id:"legacy-private"},players:[],operations:[],cached_at:now,local_revision:1,last_server_refresh_status:"local"},[{request_id:"no-automatic-replay",session_id:"legacy-private",sequence:1,kind:"finish_session",payload:{session_id:"legacy-private"},created_at:now,status:"pending",attempts:0,last_attempt_at:null,next_attempt_at:null,last_error_kind:null}],null);return await readLegacyOutboxCount();})()');
  assert.equal(legacyView,1);
  const old=await tab();
  await until(old,'document.getElementById("legacy-outbox-warning")?.hidden === false',"legacy warning");
  assert.doesNotMatch(await evalJS(old,'document.body.innerText'),/legacy-private|no-automatic-replay/);
  console.log("PASS: an unowned legacy queue is counted and warned about without leaking or replaying it");
  user="A";
  const {browserContextId}=await cdp("Target.createBrowserContext"), recovery=await tab(false,{browserContextId,lane:"recovery"});
  await until(recovery,'(async()=>{const s='+state+';return s.authChecked && s.serverOfflineVersion===1 && s.session?.id==="'+id+'" && s.localRuntimeStatus==="available";})()', "initial compatible account");
  partialOutage=true;
  const beforeMe=recoveringMe;
  await evalJS(recovery,'window.dispatchEvent(new Event("online"))');
  for(let i=0;i<160 && recoveringMe<=beforeMe;i++) await delay(50);
  assert.ok(recoveringMe>beforeMe,"/auth/me succeeds despite /auth/config timeout");
  // Use the application's own command path while single-endpoint outage remains.
  await evalJS(recovery,'(async()=>{await (await import("/static/js/ui/session.js")).startLocalSession({chipRate:1,bigBlind:2,currency:"RUB"});return true;})()');
  assert.equal(recoveringWrites,0,"unknown live capability must not send");
  partialOutage=false; // no online or visibility notification
  await until(recovery,'(async()=>{const s='+state+';return s.serverOfflineVersion===1 && !!s.session?.id && !s.session.localStartPending && s.session?.id!=="'+id+'";})()', "automatic retry after partial outage");
  assert.equal(recoveringWrites,1);
  console.log("PASS: a timed-out config with healthy auth/ledger recovers and drains exactly once without a connectivity event");
  await cdp("Network.emulateNetworkConditions",{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0},recovery);
  await evalJS(recovery,'const normalNow=Date.now.bind(Date);Date.now=()=>normalNow()+86400001;document.dispatchEvent(new Event("visibilitychange"));');
  await until(recovery,'(async()=>{const s='+state+';return !s.authChecked&&!s.authUser&&!s.session&&document.body.dataset.screen==="lobby";})()', "expired authenticated view cleared offline");
  console.log("PASS: an authenticated tab left open offline past the grant expiry loses access to the private view");
  assert.deepEqual(exceptions,[]);
} finally {
  proc.kill("SIGTERM"); await Promise.race([exited, delay(2500)]);
  server.closeAllConnections();server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
