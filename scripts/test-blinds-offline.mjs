import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { state } from "../web/js/state.js";
import { saveOfflineGrant } from "../web/js/offline-identity.js";
import { readViewCache, writeViewCache } from "../web/js/scoped-local-db.js";
import { t } from "../web/js/i18n.js";

let instance = 0;
const clock = {
  status: "running", current_level_index: 0, remaining_seconds: 90,
  levels: [{ small_blind: 10, big_blind: 20, duration_minutes: 2 },
    { small_blind: 20, big_blind: 40, duration_minutes: 3 }],
};

async function fixture(ctx, { checked = true, online = true } = {}) {
  let now = Date.now();
  ctx.mock.method(Date, "now", () => now);
  const win = Object.assign(new EventTarget(), {
    location: { origin: "http://test.invalid", pathname: "/", search: "" },
    history: {}, scrollTo() {}, setInterval(fn, ms) { ticks.set(ms, fn); return ms; },
    clearInterval(id) { ticks.delete(id); },
  });
  const doc = Object.assign(new EventTarget(), { body: { dataset: {screen:"lobby"} },
    querySelector: () => null, getElementById: id => elements.get(id) || null });
  const values = new Map(), ticks = new Map(), elements = new Map(), requests = [];
  for (const id of ["blinds-current-level", "blinds-current-blinds","blinds-timer", "blinds-status",
    "blinds-toggle-btn", "blinds-reset-btn", "blinds-presentation-state"]) {
    elements.set(id, Object.assign(new EventTarget(), { classList: { toggle() {} } }));
  }
  win.history.pushState = win.history.replaceState = (_, __, path) => { win.location.pathname = path; };
  const nav = { onLine: online };
  const storage = { getItem: key => values.get(key) ?? null,
    setItem: (key,v) => values.set(key,v), removeItem: key => values.delete(key) };
  for (const [k,v] of Object.entries({ window:win, document:doc, navigator:nav, localStorage:storage,
    HTMLInputElement: class {}, HTMLSelectElement: class {},
    fetch: (url,options) => new Promise(resolve => requests.push({
      url, options, reply: (body,status=200) => resolve(new Response(JSON.stringify(body),{status})),
    })) })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{configurable:true,value:v});
    ctx.after(() => prior ? Object.defineProperty(globalThis,k,prior) : delete globalThis[k]);
  }
  state.authUiEnabled = true; state.authChecked = checked; state.authUser = {id:"clock-user-A"};
  saveOfflineGrant(state.authUser);
  const ui = await import("../web/js/ui/blinds.js?test=" + (++instance));
  ui.initBlindsClock();
  return { win, nav, requests, ui, elements,
    text: id => elements.get(id).textContent, tick: ms => { now += ms; ticks.get(1000)(); },
    cache: (clock,age) => writeViewCache("blinds-clock",{clock,observedAt:now-age},"account:clock-user-A") };
}

test("actual timer entry renders an offline countdown immediately, refuses writes and stops at the last confirmed level", async (ctx) => {
  const x = await fixture(ctx,{checked:false,online:false});
  x.cache(clock,14500);
  x.ui.openBlindsClock({ cacheOnly:true, replace:true, mode:"presentation" });
  assert.equal(x.win.location.pathname,"/blinds/presentation");
  assert.equal(x.text("blinds-timer"),"01:16");
  assert.ok(x.text("blinds-status").includes(t("blinds.snapshot")));
  assert.equal(x.elements.get("blinds-presentation-state").hidden,false);
  assert.equal(x.elements.get("blinds-toggle-btn").disabled,true);
  x.elements.get("blinds-toggle-btn").dispatchEvent(new Event("click"));
  x.tick(100000);
  assert.equal(x.text("blinds-current-blinds"),"10 / 20");
  assert.equal(x.text("blinds-timer"),"00:00");
  await setImmediate();
  assert.equal(x.requests.length,0);
});

test("paused snapshot stays paused, hanging refresh cannot delay opening, live response reconciles and grants control", async (ctx) => {
  const x = await fixture(ctx);
  x.cache({...clock,status:"paused"},10000);
  x.ui.openBlindsClock();
  assert.equal(x.win.location.pathname,"/blinds");
  assert.equal(x.text("blinds-timer"),"01:30");
  x.tick(3000); assert.equal(x.text("blinds-timer"),"01:30");
  await setImmediate();
  assert.equal(x.requests.length,1);
  assert.equal(x.requests[0].options.headers["X-Poker-Account"],"clock-user-A");
  x.requests[0].reply({...clock,remaining_seconds:59});
  await setImmediate();
  assert.equal(x.text("blinds-timer"),"00:59");
  assert.equal(x.elements.get("blinds-toggle-btn").disabled,false);
  x.tick(250); x.tick(1000); assert.equal(x.text("blinds-timer"),"00:58");
  assert.equal(readViewCache("blinds-clock").clock.remaining_seconds,59);
  x.nav.onLine=false; x.win.dispatchEvent(new Event("offline"));
  assert.equal(x.elements.get("blinds-toggle-btn").disabled,true);
});

test("discard late A response after account switch, and never fall back to A's cache for B", async (ctx) => {
  const x = await fixture(ctx);
  x.cache(clock,0); x.ui.openBlindsClock(); await setImmediate();
  state.authUser = {id:"clock-user-B"}; saveOfflineGrant(state.authUser);
  x.win.dispatchEvent(new Event("poker-audience-change"));
  x.ui.openBlindsClock({cacheOnly:true});
  x.requests[0].reply(clock); await setImmediate();
  assert.equal(readViewCache("blinds-clock"),null);
  assert.equal(x.text("blinds-timer"),"--:--");
  assert.equal(x.text("blinds-current-blinds"),"-");
});

test("expired grant and denied refresh remove private timer from display", async (ctx) => {
  const x = await fixture(ctx);
  x.cache(clock,0); x.ui.openBlindsClock(); await setImmediate();
  x.requests[0].reply({},403); await setImmediate();
  assert.equal(x.text("blinds-timer"),"--:--");
  assert.equal(readViewCache("blinds-clock"),null);
  x.cache(clock,0); x.ui.openBlindsClock({cacheOnly:true});
  saveOfflineGrant(null); x.tick(1000);
  assert.equal(x.text("blinds-current-blinds"),"-");
});

test("failed pause is never treated as applied, queued, or resent on reconnect", async (ctx) => {
  const x = await fixture(ctx);
  x.ui.openBlindsClock(); await setImmediate();
  x.requests[0].reply(clock); await setImmediate();
  const toggle = x.elements.get("blinds-toggle-btn");
  toggle.dispatchEvent(new Event("click")); toggle.dispatchEvent(new Event("click"));
  await setImmediate();
  assert.equal(x.requests.length,2);
  assert.ok(x.requests[1].url.endsWith("/blinds-clock/pause"));
  assert.equal(x.requests[1].options.method,"POST");
  x.requests[1].reply({},503); await setImmediate();
  assert.equal(toggle.disabled,true);
  assert.equal(readViewCache("blinds-clock").clock.status,"running");
  x.win.dispatchEvent(new Event("online")); await setImmediate();
  assert.equal(x.requests.length,3);
  assert.equal(x.requests[2].options.method,"GET");
  x.requests[2].reply({...clock,status:"paused"}); await setImmediate();
  assert.equal(toggle.disabled,false);
  assert.equal(readViewCache("blinds-clock").clock.status,"paused");
  assert.equal(x.requests.filter(req=>req.options.method==="POST").length,1);
});
