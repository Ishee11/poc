// Read-only, loopback-only synthetic browser regression.
// CHROME_BIN=chromium node scripts/design-system-browser.mjs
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
const id = "1430ca69-a27a-4f48-984e-09cfea725d2b";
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
async function tab(width, height) {
  const {targetId} = await cdp("Target.createTarget",{url:"about:blank"});
  const {sessionId} = await cdp("Target.attachToTarget",{targetId,flatten:true});
  await cdp("Runtime.enable",{},sessionId); await cdp("Page.enable",{},sessionId);
  await cdp("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:width<600,screenWidth:width,screenHeight:height},sessionId);
  if (width < 600) await cdp("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5},sessionId);
  await cdp("Emulation.setLocaleOverride",{locale:"en_US"},sessionId);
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

const contrast = (a,b) => {
  const lum = rgb => rgb.match(/[\d.]+/g).slice(0,3).map(Number)
    .map(v => { const x=v/255; return x<=.04045 ? x/12.92 : ((x+.055)/1.055)**2.4; })
    .reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
  const x=lum(a),y=lum(b);
  return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);
};
const ready = t => until(t, 'document.querySelectorAll("#players-wrap .player-row").length===7 && !!document.querySelector("[data-session-open-player]")', "synthetic table");
const tapMobileOrClick = async(t,width,selector) => width<600 ? tap(t,selector) : evalJS(t,`document.querySelector(${JSON.stringify(selector)}).click()`);
const enterAmount=(t,value)=>evalJS(t,`(()=>{const e=document.querySelector('#modal-form input[name=chips]');e.value=${JSON.stringify(String(value))};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
const playerTrigger='[data-session-open-player]';
const cashoutAction='[data-session-sheet-action="cashout"]';
try {
  for (const [width,height] of [[390,844],[1440,900]]) {
    const device = await tab(width,height);
    await ready(device);
    assert.match(await evalJS(device,'document.querySelector("#stat-chip-rate").textContent'),/1\s*₽\s*=\s*1 фишка/);
    const pluralRates=await evalJS(device,`import('/static/js/utils.js').then(m=>[2,5,21,111].map(n=>m.formatChipRate(n,"RUB")))`);
    assert.deepEqual(pluralRates,['1 ₽ = 2 фишки','1 ₽ = 5 фишек','1 ₽ = 21 фишка','1 ₽ = 111 фишек']);
    await tapMobileOrClick(device,width,'#session-actions-more > summary');
    await until(device,'document.querySelector("#session-actions-more").open',"table actions expanded");
    await tapMobileOrClick(device,width,'#session-buy-in-default-btn');
    await until(device,'!!document.querySelector("#modal-form input[name=chips]")',"explicit standard setup");
    await enterAmount(device,1500);
    await tapMobileOrClick(device,width,'#modal-confirm-btn');
    await until(device,'document.querySelector("#modal-root").hidden',"standard saved");
    await delay(350); // a separate intentional gesture after configuration closed
    await cdp('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'active'}]},device);
    // The global mode no longer exists. Distinct actions must remain legible
    // by their explicit names and amounts without relying on colored fills.
    await tapMobileOrClick(device,width,playerTrigger);
    await until(device,'!!document.querySelector(".session-player-sheet")',"player actions in forced colors");
    const actions=await evalJS(device,`[...document.querySelectorAll(".session-player-sheet [data-session-sheet-action]")].filter(e=>!e.closest('[hidden]')&&e.getClientRects().length).map(e=>[e.dataset.sessionSheetAction,e.innerText.trim()])`);
    const labels=Object.fromEntries(actions);
    assert.ok(["cashout","double","other","standard"].every(key=>key in labels));
    assert.ok(Object.values(labels).every(Boolean)&&new Set(Object.values(labels)).size===Object.keys(labels).length);
    assert.match(labels.standard,/1[\s\u00a0]500/);
    assert.match(labels.double,/3[\s\u00a0]000/);
    assert.match(labels.cashout,/к[эе]ш.?аут|вывести/i);
    assert.equal(await evalJS(device,`[...document.querySelectorAll("[data-session-action-mode]")].some(e=>!e.closest('[hidden]')&&e.getClientRects().length>0)`),false);
    await cdp('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'none'}]},device);

    await tapMobileOrClick(device,width,cashoutAction);
    await until(device,'!!document.querySelector("#modal-form input[name=chips]")','cash out dialog');
    assert.equal(posts,0);
    assert.equal(await evalJS(device,'[...document.querySelectorAll("#players-wrap button")].some(b=>b.dataset.loading==="true")'),false);
    assert.equal(await evalJS(device,'document.querySelector(".app").inert'),true);
    assert.match(await evalJS(device,'document.querySelector("#modal-description").textContent'),/Игрок: Алексей/);
    const fields = await evalJS(device,`(()=>{const e=document.querySelector("#modal-form input[name=chips]"),s=getComputedStyle(e);
      return {color:s.borderTopColor,max:e.max,height:e.getBoundingClientRect().height,modalColor:getComputedStyle(document.querySelector(".modal")).backgroundColor};})()`);
    assert.ok(contrast(fields.color,fields.modalColor)>=3,"Editable field boundary contrast");
    assert.equal(fields.max,"35000");
    assert.ok(fields.height>=44);
    assert.equal(await evalJS(device,'document.querySelector("#modal-form input[name=chips]").value'),"","cash-out starts blank");
    assert.equal(await evalJS(device,`!!document.querySelector('[data-modal-preset-value="35000"]')`),false,
      "full table shortcut only belongs to the last player");
    await enterAmount(device,35000);
    assert.equal(await evalJS(device,'document.querySelector("#modal-form input[name=chips]").value'),"35000");
    assert.match(await evalJS(device,'document.getElementById("modal-confirm-btn").textContent'),/35[\s\u00a0]000/);
    // A mobile tap also moves :hover. Chromium reports fractional rounding
    // (e.g. 43.999938px for a 44px button) while translateY is transitioning.
    // Wait for the ordinary-motion dialog to settle, not for targets to pass.
    const buttonSizes = await evalJS(device,`(async()=>{
      const root=document.querySelector("#modal-root");
      const frame=()=>new Promise(requestAnimationFrame);
      await document.fonts.ready;
      await frame();
      await frame();
      const finite=root.getAnimations({subtree:true}).filter(a=>
        a.effect && Number.isFinite(a.effect.getTiming().iterations));
      await Promise.allSettled(finite.map(a=>a.finished));
      await frame();
      await frame();
      return [...root.querySelectorAll("button:not([hidden])")].filter(e=>!e.closest("[hidden]")&&e.getClientRects().length).map(e=>{
        const r=e.getBoundingClientRect();
        return {text:e.textContent,width:r.width,height:r.height};
      });
    })()`);
    assert.ok(buttonSizes.length > 0 && buttonSizes.every(e=>Math.min(e.width,e.height)>=44),
      "Modal targets must be at least 44 CSS px: "+JSON.stringify(buttonSizes));
    assert.equal(await evalJS(device,`(()=>{const e=document.querySelector("#modal-form input[name=chips]");e.value="35001";e.dispatchEvent(new Event('input',{bubbles:true}));return e.validity.rangeOverflow})()`),true);
    assert.equal(posts,0,"preview, nominal setup and unconfirmed amount do not write");
    await tapMobileOrClick(device,width,'#modal-cancel-btn');
    assert.equal(posts,0);
    await cdp('Page.navigate',{url:origin+'/'},device);
    await until(device,'document.body.dataset.screen==="lobby" && document.querySelector("#lobby-latest-chip-rate").textContent.includes("фишка")',"active lobby");
    await until(device,'/Обновлено/.test(document.querySelector("#lobby-cache-status").textContent)',"fresh lobby data");
    assert.match(await evalJS(device,'document.querySelector("#lobby-cache-status").textContent'),/\d{2}\.\d{2}\.\d{4}/);
    assert.equal(await evalJS(device,'document.querySelector("#lobby-cache-status").hidden'),true);
    assert.ok(await evalJS(device,'document.querySelector(".lobby-connect-panel").getBoundingClientRect().height')<=245,"compact active card");
    if (width>=600) assert.ok(await evalJS(device,'document.querySelector(".lobby-start-panel").getBoundingClientRect().height')<120,"no stretched start card");
    assert.equal(await evalJS(device,'document.documentElement.scrollWidth <= innerWidth+1'),true);
    assert.equal(await evalJS(device,'document.querySelector("#open-workspace-btn").getBoundingClientRect().height>=44'),true);

    await tapMobileOrClick(device,width,'#overview-sessions-panel summary');
    await until(device,'!!document.querySelector("#overview-sessions-panel .clickable-row")',"history row");
    // Make keyboard focus visible, as opposed to synthetic mouse focus.
    await cdp("Input.dispatchKeyEvent",{type:"keyDown",key:"Tab",code:"Tab",windowsVirtualKeyCode:9},device);
    await cdp("Input.dispatchKeyEvent",{type:"keyUp",key:"Tab",code:"Tab",windowsVirtualKeyCode:9},device);
    const focus = await evalJS(device,`(()=>{const e=document.querySelector("#overview-sessions-panel .clickable-row");e.focus();
      const s=getComputedStyle(e);return [document.activeElement===e,e.matches(":focus-visible"),s.outlineStyle,s.outlineWidth,s.outlineColor]})()`);
    assert.deepEqual(focus.slice(0,4),[true,true,"solid","2px"]);
    assert.ok(contrast(focus[4],"rgb(11,16,13)")>=3);
  }
  assert.equal(posts,0);
  assert.deepEqual(exceptions,[]);
  console.log("PASS: distinct player actions in forced colors, amount field contrast and limits, no premature writes or spinner, locale/plural, compact lobby and visible focus (390×844, 1440×900).");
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
