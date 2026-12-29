// Browser regression from the second offline audit. All data is synthetic and
// served from a disposable fixture. Use Chrome developer protocol, not the
// user's existing browser, and never reach the live app.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
const directory = process.argv[2];
const origin = "http://127.0.0.1:" + (await readFile(directory + "/mock-port", "utf8")).trim();
const devtools = "http://127.0.0.1:" + (await readFile(directory + "/chrome-test/DevToolsActivePort", "utf8")).split("\n")[0];

async function browserPage(tab) {
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const commands = new Map();
  let sequence = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data), waiter = commands.get(message.id);
    if (!waiter) return;
    commands.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(Error(message.error.message));
    else waiter.resolve(message.result);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      commands.delete(id);
      reject(Error("CDP timeout: " + method));
    }, 35000);
    commands.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => {
    const result = await call("Runtime.evaluate", {expression, awaitPromise:true, returnByValue:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? "Script failed");
    return result.result.value;
  };
  const network = offline => call("Network.emulateNetworkConditions", {
    offline, latency:0, downloadThroughput:-1, uploadThroughput:-1,
  });
  await call("Page.enable");
  await call("Network.enable");
  return {call, evaluate, network, close:() => socket.close()};
}

async function newBrowserWindow(url) {
  // A background browser tab is deliberately suspended by the app. Two
  // separate visible windows exercise genuinely concurrent user input.
  const info=await (await fetch(devtools+"/json/version")).json();
  const socket=new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let targetId;
  try {
    targetId=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("Target.createTarget timeout")),6000);
      socket.onmessage=({data})=>{
        const msg=JSON.parse(data);
        if(msg.id!==1)return;
        clearTimeout(timer);
        if(msg.error)reject(Error(msg.error.message));
        else resolve(msg.result.targetId);
      };
      socket.send(JSON.stringify({id:1,method:"Target.createTarget",params:{url,newWindow:true}}));
    });
  } finally {socket.close();}
  for(let i=0;i<60;i++){
    const tabs=await (await fetch(devtools+"/json/list")).json();
    const tab=tabs.find(t=>t.id===targetId);
    if(tab)return tab;
    await sleep(50);
  }
  throw Error("No visible test window");
}

const tabs = await (await fetch(devtools+"/json/list")).json();
const page = await browserPage(tabs.find(tab => tab.type === "page"));
const evaluate = page.evaluate;
const browserState = "(await import('/static/js/state.js')).state";
let other;
const control = params => fetch(origin + "/__ctl?" + new URLSearchParams(params));
const mode = name => fetch(origin + "/__mode?m=" + name);
const stats = async () => (await fetch(origin + "/__stats")).json();

async function until(page, expression, timeout = 12000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { if (last = await page.evaluate(expression)) return last; }
    catch (error) { last = error.message; }
    await sleep(50);
  }
  throw Error("Condition failed: " + expression + "; last=" + JSON.stringify(last));
}
const stateIs = (expr, timeout, tab = page) =>
  until(tab, "(async()=>{const s="+browserState+";return "+expr+"})()", timeout);
async function statsUntil(test, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const current = await stats();
    if (test(current)) return current;
    await sleep(50);
  }
  throw Error("Fixture condition not reached: " + test);
}
async function openTable(id) {
  await evaluate(`(async()=>{await (await import('/static/js/ui/session.js')).openSession(${JSON.stringify(id)},{replace:true});return true})()`);
  await stateIs(`s.session?.id===${JSON.stringify(id)} && document.body.dataset.screen==='session'`);
}
async function lobby() {
  await evaluate("history.pushState({},'','/');window.dispatchEvent(new PopStateEvent('popstate'))");
  await until(page,"document.body.dataset.screen==='lobby'");
}
async function click(selector, tab = page) {
  await until(tab, `!!document.querySelector(${JSON.stringify(selector)})`);
  await tab.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}
const rebuySelector = '[data-session-open-player="fixture-player"]';
const otherBuySelector = '[data-session-sheet-action="other"]';
async function prepareRebuy(chips, tab = page) {
  await click(rebuySelector,tab);
  await click(otherBuySelector,tab);
  await until(tab,"!!document.querySelector('#modal-form [name=chips]')");
  await tab.evaluate(`(()=>{const el=document.querySelector('[name="chips"]');el.value='${Number(chips)}';
    el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
}
async function confirm(tab = page) {
  await click("#modal-confirm-btn",tab);
  await until(tab,"!document.querySelector('#modal-form')");
}
async function rebuy(chips) {
  await prepareRebuy(chips);
  const started = Date.now();
  await confirm();
  assert.ok(Date.now()-started < 2500, "modal should commit locally");
}
async function reloadOffline() {
  await page.network(true);
  await until(page,"navigator.onLine===false");
  const old = await evaluate("performance.timeOrigin");
  await page.call("Page.reload",{ignoreCache:false});
  await until(page,"performance.timeOrigin!==" + old);
  assert.ok(await until(page,"Boolean(navigator.serviceWorker.controller) && navigator.onLine===false"));
}
const lobbyOK = "s.overviewSessionPageItems.some(p=>p.session_id==='fixture-session') && s.overviewPlayersAll.some(p=>p.player_id==='fixture-player'&&p.sessions_count===9&&p.profit_money===1234)";
const lobbyTotal = chips => `s.overviewSessionPageItems.some(r=>r.session_id==='fixture-session'&&r.total_buy_in-r.total_cash_out===${chips})`;
const table = "fixture-session";
const conflictTable = "table-with-concurrent-buyin";
const queue = () => evaluate(`(async()=>{const c=(await import('/static/js/scoped-local-db.js')).scopedClient();
 return c.listSessionProjectionCommands('fixture-session')})()`);
async function diagnostic() {
  return evaluate(`(async()=>{const s=${browserState};return {
    auth:s.authUser?.id,confirmed:s.authChecked,screen:document.body.dataset.screen,
    session:s.session?.id,total:s.session?.totalChips,source:s.sessionDataSource,
    pending:s.sessionPendingCount,blocked:s.sessionBlockedCount,replay:s.sessionReplayStatus,
    refresh:s.sessionRefreshStatus,lobby:s.overviewSessionPageItems?.map(r=>[r.session_id,r.total_buy_in,r.local_pending]),
    body:document.body.innerText.slice(0,1200)
  }})()`);
}

try {
  await page.call("Page.navigate",{url:origin + "/"});
  await stateIs(lobbyOK);
  await until(page,"Boolean(navigator.serviceWorker.controller)");
  // All three damaged HTTP 200 cases previously silently replaced persistent
  // sessions and statistics with an empty list/zero. Test repeatable cache-only
  // startup after every bad result.
  for (const bad of ["partial-body","malformed-json","invalid-shape","stall-body"]) {
    await mode(bad);
    const started = Date.now();
    const outcomes = await evaluate(`(async()=>{const l=await import('/static/js/ui/lobby.js'); const p=await import('/static/js/ui/player.js');
      return (await Promise.all([l.loadSessions(),p.loadPlayersOverview()])).flat().filter(Boolean)
        .map(r=>[r.status,r.ok,r.errorKind])})()`);
    assert.ok(outcomes.some(r=>r[1]===false), bad+" must be an error");
    if (bad === "stall-body") assert.ok(Date.now()-started < 8000, "read body deadline");
    await stateIs(lobbyOK);
    await reloadOffline();
    await stateIs(lobbyOK);
    await mode("fast");
    await page.network(false);
    await stateIs("s.replayIdentityVerified===true");
    console.log("PASS cache-safe",bad,"followed by real offline reload");
  }

  // A single auth denial while the connection, config and identity are fine:
  // revalidate owner, reuse original ID, do not request login again.
  await control({silent_stream:"yes"});
  await openTable(table);
  await stateIs("s.sessionDataSource==='server' && s.replayIdentityVerified===true");
  let before = await stats();
  await control({deny_next:401,deny_path:"/offline/v1/operations/buy-in"});
  await prepareRebuy(100);
  // Deterministically reproduce a clean server snapshot refresh immediately
  // before the local command CAS. Both transactions share the snapshots and
  // outbox stores, so IndexedDB orders the fixture's competing revision write
  // ahead of the application's already-prepared projection. No game data or
  // outbox entry is changed by the fixture.
  await evaluate(`(()=>{
    const nativeTransaction=IDBDatabase.prototype.transaction;
    const race=window.__fixtureRevisionRace={armed:true,committed:false,aborted:false};
    race.restore=()=>{IDBDatabase.prototype.transaction=nativeTransaction;};
    IDBDatabase.prototype.transaction=function(stores,mode,...args){
      const names=typeof stores==="string"?[stores]:Array.from(stores);
      if(race.armed && mode==="readwrite" && names.includes("session_snapshots") &&
         names.includes("outbox") && names.includes("sync_state") &&
         this.name.includes("fixture-account") && document.querySelector("#modal-root")?.dataset.submitting==="true"){
        race.armed=false; race.restore();
        const competing=nativeTransaction.call(this,["session_snapshots","outbox"],"readwrite");
        const store=competing.objectStore("session_snapshots");
        const request=store.get("fixture-session");
        request.addEventListener("success",()=>{
          const current=request.result;
          if(!current){competing.abort();return;}
          race.oldRevision=current.local_revision;
          race.newRevision=current.local_revision+1;
          store.put({...current,local_revision:race.newRevision});
        });
        competing.addEventListener("complete",()=>{race.committed=true;});
        const application=nativeTransaction.call(this,stores,mode,...args);
        application.addEventListener("abort",()=>{race.aborted=true;});
        return application;
      }
      return nativeTransaction.call(this,stores,mode,...args);
    };
  })()`);
  const firstCommitStarted=Date.now();
  try {
    await confirm();
    assert.ok(Date.now()-firstCommitStarted < 2500, "revision rebase must commit locally");
    const race=await evaluate("(()=>{const r=window.__fixtureRevisionRace;return [r.armed,r.committed,r.aborted,r.newRevision-r.oldRevision]})()");
    assert.deepEqual(race,[false,true,true,1],"the real local CAS aborted after the competing revision and was rebuilt");
  } finally { await evaluate("window.__fixtureRevisionRace?.restore()"); }
  await stateIs("s.session?.totalChips===1100");
  let after = await statsUntil(s=>s.sessions[table].total_chips===1100,35000);
  await stateIs("s.sessionPendingCount===0&&s.sessionBlockedCount===0");
  const authAttempts=after.attempts.slice(before.attempts.length);
  assert.ok(authAttempts.length >= 2 && authAttempts.every(x=>x.rid===authAttempts[0].rid));
  assert.ok(after.gets["/auth/me"] > before.gets["/auth/me"], "must confirm the same owner");
  assert.equal(after.seen, before.seen+1);
  console.log("PASS local revision race and temporary 401 auto-recovered, one effect");

  // SSE ready was delivered. The socket now blackholes all messages; without
  // a separate freshness check this client remained 'fresh' forever.
  await stateIs("s.sessionDataSource==='server'",35000);
  before=await stats();
  await fetch(origin+"/__remote-buyin?chips=300");
  const started=Date.now();
  await stateIs("s.session?.totalChips===1400",35000);
  after=await stats();
  assert.ok((after.gets["/sessions/ledger"]||0) > (before.gets["/sessions/ledger"]||0));
  console.log("PASS silent SSE freshness recovered ms",Date.now()-started);

  // The user stays 'online' but writes receive 503. Neither the lobby read
  // nor fresh app shell navigation may replace a pending projection.
  await mode("writes-fail");
  await rebuy(500);
  await stateIs("s.sessionPendingCount===1&&s.session?.totalChips===1900");
  await lobby();
  await stateIs(lobbyTotal(1900));
  await sleep(550);
  assert.ok(await stateIs(lobbyTotal(1900)+"&&s.sessionPendingCount===1"));
  await reloadOffline();
  await stateIs(lobbyTotal(1900)+"&&s.sessionPendingCount===1");
  await openTable(table);
  await stateIs("s.session?.totalChips===1900&&s.sessionPendingCount===1");
  await mode("fast");
  await page.network(false);
  await stateIs("s.sessionPendingCount===0&&s.session?.totalChips===1900",35000);
  console.log("PASS pending projection remains visible in offline lobby after reload");

  // A 409 on A must not clog B. Their queues are separate, but the client
  // still exports and keeps the original rejected finish until explicit review.
  await openTable(conflictTable);
  await stateIs("s.sessionDataSource==='server'&&s.session?.totalChips===0");
  await page.network(true);
  await click("#finish-session-btn");
  await confirm();
  await stateIs("s.session?.status==='finished'&&s.sessionPendingCount===1");
  for (const [width,height] of [[375,667],[390,844]]) {
    await page.call("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:true,screenWidth:width,screenHeight:height});
    await until(page,`(()=>{const box=s=>document.querySelector(s).getBoundingClientRect(), title=box(".app-brand h1"),
      note=box("#workspace-game-time-note"), status=box("#workspace-status"), brand=box(".app-brand");
      return note.width>0 && note.bottom<=status.top && title.width<=brand.width &&
        title.left>=brand.left-1 && title.right<=brand.right+1 && document.documentElement.scrollWidth<=innerWidth+1;
    })()`);
    assert.match(await evaluate("document.querySelector('#workspace-status').textContent"),/ждёт подтверждения|awaiting confirmation/);
  }
  await fetch(origin+"/__other-client-buyin");
  await openTable(table);
  await rebuy(100);
  await stateIs("s.session?.totalChips===2000&&s.sessionPendingCount===2");
  await page.network(false);
  await statsUntil(s=>s.sessions[table].total_chips===2000,35000);
  await stateIs("s.sessionPendingCount===0&&s.sessionBlockedCount===1");
  assert.equal((await stats()).sessions[conflictTable].total_chips,100);
  assert.notEqual(await evaluate("document.getElementById('screen-session').dataset.conflict"),"true","another table's rejection must not become this table's balance");
  console.log("PASS rejected finish does not starve independent table");
  await openTable(conflictTable);
  for (const [width,height] of [[375,667],[390,844]]) {
    await page.call("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:true,screenWidth:width,screenHeight:height});
    await evaluate("window.scrollTo(0,0)");
    await until(page,`(()=>{const el=s=>document.querySelector(s),box=s=>el(s).getBoundingClientRect(),
      card=box("#session-sync-status"),l=box("#session-conflict-local-chips"),r=box("#session-conflict-server-chips"),
      action=box("#session-sync-status-action"),brand=box(".app-brand"),title=box(".app-brand h1");
      return el("#screen-session").dataset.conflict==="true" && el("#session-conflict-local-chips").textContent==="0" &&
      el("#session-conflict-server-chips").textContent==="100" && el("#session-conflict-server-label").textContent.match(/последний ответ|last server reply/) &&
      title.left>=brand.left-1 && title.right<=brand.right+1 && card.top>=0 && l.right<=r.left && action.top>=Math.max(l.bottom,r.bottom) &&
      action.bottom<=innerHeight+1 && action.height>=44 && document.documentElement.scrollWidth<=innerWidth+1 &&
      box("#stat-total-chips-card").height===0 && !document.body.innerText.match(/ждёт подтверждения|awaiting confirmation/);
    })()`);
    await click('#session-sync-status-action[data-sync-action="review"]');
    await until(page,`(()=>{const dialog=document.querySelector("#poker-conflict-review[open]"),apply=document.querySelector("#conflict-review-discard");
      if(!dialog||!apply)return false;
      const title=document.querySelector("#conflict-heading"),r=dialog.getBoundingClientRect(),b=apply.getBoundingClientRect();
      return document.querySelector("#conflict-review-local-chips").textContent==="0" && document.querySelector("#conflict-review-server-chips").textContent==="100" &&
        document.querySelector("#conflict-review-server-status").textContent.match(/на момент проверки|at the time of this check/) &&
        getComputedStyle(title).color!=="rgb(0, 0, 0)" && r.left>=0 && r.right<=innerWidth+1 && b.bottom<=innerHeight+1 && b.height>=44 &&
        !document.querySelector("#conflict-review-technical").open && document.querySelector("#conflict-review-export").classList.contains("secondary");
    })()`);
    await click("#poker-conflict-review .conflict-review-header button");
    await until(page,"!document.querySelector('#poker-conflict-review[open]')");
    await stateIs("s.sessionBlockedCount===1");
  }
  console.log("PASS separate local and last server 409 amounts; compact review at 375×667 and 390×844");
  // A stale 409 is only evidence from the rejection, not a fresh server read.
  await page.network(true);
  await click('#session-sync-status-action[data-sync-action="review"]');
  await until(page,`(()=>{const e=document.querySelector("#conflict-review-server-status");
    return e && e.textContent.match(/Нет подтверждённых данных|No verified server data/) &&
      document.querySelector("#conflict-review-server-chips").textContent==="—" &&
      !document.querySelector("#conflict-review-discard");
  })()`);
  await click("#poker-conflict-review .conflict-review-header button");
  await stateIs("s.sessionBlockedCount===1");
  await page.network(false);
  await click('#session-sync-status-action[data-sync-action="review"]');
  const review = "Array.from(document.querySelectorAll('#poker-conflict-review[open] button')).find(b => /Отменить мою попытку завершения|Discard my finish attempt/.test(b.textContent))";
  await until(page,"Boolean("+review+")");
  await evaluate("("+review+").click()");
  await stateIs("s.session?.status==='active'&&s.session.totalChips===100&&s.sessionBlockedCount===0");
  await openTable(table);
  await stateIs("s.sessionDataSource==='server'&&s.session?.totalChips===2000");

  // 100 actual modal confirmations, double-tapped, while completely offline.
  // Stress the durable queue without the network; one click pair is one command.
  before=await stats();
  await page.network(true);
  const count=100;
  const times=await evaluate(`(async()=>{
    const s=${browserState},times=[];
    const until=async f=>{const end=performance.now()+3000;while(!f()&&performance.now()<end)await new Promise(r=>setTimeout(r,1));if(!f())throw Error('modal timed out')};
    for(let i=0;i<${count};i++){
      const before=s.session.totalChips;
      document.querySelector(${JSON.stringify(rebuySelector)}).click();
      await until(()=>document.querySelector(${JSON.stringify(otherBuySelector)}));
      document.querySelector(${JSON.stringify(otherBuySelector)}).click();
      await until(()=>document.querySelector('#modal-form [name=chips]'));
      const el=document.querySelector('[name="chips"]');el.value='10';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));
      const button=document.querySelector('#modal-confirm-btn'),started=performance.now();
      button.click();button.click();
      await until(()=>!document.querySelector('#modal-form')&&s.session.totalChips===before+10);
      times.push(performance.now()-started);
    }
    return times.sort((a,b)=>a-b);
  })()`);
  await stateIs("s.sessionPendingCount===100 && s.session?.totalChips===3000");
  assert.equal((await queue()).length,count);
  console.log("PASS 100 offline double-taps, p50/p95/max ms",
    Math.round(times[50]),Math.round(times[95]),Math.round(times.at(-1)));
  await control({post_delay:0.25});
  await page.network(false);
  const flushStart=Date.now();
  await stateIs("s.sessionPendingCount===0&&s.sessionBlockedCount===0&&s.session?.totalChips===3000",65000);
  after=await stats();
  assert.equal(after.seen,before.seen+count);
  assert.equal(after.attempts.length,before.attempts.length+count);
  assert.equal(after.sessions[table].total_chips,3000);
  console.log("PASS 100-command serial replay ms",Date.now()-flushStart);

  // A stable history page token must not append a second page from a
  // different ledger revision.
  let history=await evaluate(`(async()=>{const r=await (await import('/static/js/api.js')).getSessionHistory('fixture-session');return r.body})()`);
  assert.equal(history.operations.length,50);
  assert.ok(history.total>50 && history.has_more);
  await fetch(origin+"/__remote-buyin?chips=100");
  const stale=await evaluate(`(async()=>{const r=await (await import('/static/js/api.js')).getSessionHistory('fixture-session',{offset:50,revision:${JSON.stringify(history.revision)}});return {status:r.status,ok:r.ok}})()`);
  assert.deepEqual(stale,{status:409,ok:false});
  console.log("PASS history revision rejects inconsistent second page");

  // Two real tabs share the same database. Both commit; then freeze the
  // active sender mid-response, let its lease expire, and resume after the
  // other tab has recovered it. The late ACK must not corrupt a newer lease.
  await control({post_delay:0.6});
  await openTable(table);
  await stateIs("s.session?.totalChips===3100&&s.sessionDataSource==='server'");
  const newTab=await newBrowserWindow(origin+"/session/"+table);
  other=await browserPage(newTab);
  await stateIs("s.session?.totalChips===3100&&s.sessionDataSource==='server'",15000,other);
  assert.deepEqual(await Promise.all([page.evaluate("document.visibilityState"),other.evaluate("document.visibilityState")]),["visible","visible"]);
  await Promise.all([page.network(true),other.network(true)]);
  await Promise.all([prepareRebuy(200,page),prepareRebuy(200,other)]);
  await Promise.all([click("#modal-confirm-btn",page),click("#modal-confirm-btn",other)]);
  // Both offline tabs must commit with their original confirmations. A
  // single local revision collision is rebased; never silently click again
  // or create another command to make this regression pass.
  await Promise.all([until(page,"!document.querySelector('#modal-form')"),
    until(other,"!document.querySelector('#modal-form')")]);
  await stateIs("s.session?.totalChips===3500&&s.sessionPendingCount===2");
  await stateIs("s.session?.totalChips===3500&&s.sessionPendingCount===2",15000,other);
  before=await stats();
  // Only B is visible; let it claim the first operation.
  await other.call("Page.bringToFront");
  await other.network(false);
  await statsUntil(s=>s.attempts.length>before.attempts.length);
  await other.call("Page.setWebLifecycleState",{state:"frozen"});
  await page.call("Page.bringToFront");
  await page.network(false);
  await statsUntil(s=>s.sessions[table].total_chips===3500,50000);
  await stateIs("s.sessionPendingCount===0&&s.sessionBlockedCount===0&&s.session?.totalChips===3500",50000);
  await other.call("Page.setWebLifecycleState",{state:"active"});
  await other.call("Page.bringToFront");
  // Chromium CDP thaw alone leaves the document hidden even if focus is
  // restored. A genuinely hidden page must remain suspended. Restore its
  // native window to fire a real visibilitychange, as a user would do.
  if (await other.evaluate("document.visibilityState")==="hidden") {
    const {windowId}=await other.call("Browser.getWindowForTarget");
    await other.call("Browser.setWindowBounds",{windowId,bounds:{windowState:"minimized"}});
    await sleep(100);
    await other.call("Browser.setWindowBounds",{windowId,bounds:{windowState:"normal"}});
    await other.call("Page.bringToFront");
  }
  await until(other,"document.visibilityState==='visible'");
  await stateIs("s.sessionPendingCount===0&&s.sessionBlockedCount===0&&s.session?.totalChips===3500&&!s.storageSuspended",20000,other);
  after=await stats();
  assert.equal(after.seen,before.seen+2);
  assert.equal(after.sessions[table].total_chips,3500);
  const resumed=after.attempts.slice(before.attempts.length);
  assert.equal(new Set(resumed.map(a=>a.rid)).size,2,"both durable identities, no new command on retry");
  const original=resumed[0], reclaimed=resumed.find(a=>a.rid===original.rid && a!==original);
  assert.ok(reclaimed,"the first sender really lost its lease before the second acknowledged");
  assert.ok(reclaimed.t-original.t>=25000,"an active lease cannot be stolen");
  assert.equal(reclaimed.occurred_at,original.occurred_at);
  console.log("PASS concurrent tabs / frozen sender lease recovery",
    "unique",after.seen-before.seen,"POST attempts",resumed.length,"lease ms",reclaimed.t-original.t);
} catch(error) {
  console.error(error.stack,await diagnostic().catch(()=>null));
  process.exitCode=1;
} finally {
  page.close();
  other?.close();
}
