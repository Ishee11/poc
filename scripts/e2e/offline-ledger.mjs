// Optional offline-first browser regression. Launch via run-offline-ledger.sh.
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {fillStartBuyIn} from './start-buy-in.mjs';
import {testBuyInStorageUpgrade} from './buy-in-storage-upgrade.mjs';
import {assertConflictVisualProbe} from '../test-support/conflict-visual.mjs';
const dir = process.argv[2];
const port = (await fs.readFile(dir + '/mock-port', 'utf8')).trim();
const cdp = (await fs.readFile(dir + '/chrome-test/DevToolsActivePort', 'utf8')).split('\n')[0];
const tabs = await (await fetch('http://127.0.0.1:' + cdp + '/json/list')).json();
const tab = tabs.find(x => x.type === 'page');
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((ok, err) => {
  ws.addEventListener('open', ok, {once: true});
  ws.addEventListener('error', err, {once: true})
});
let id = 0;
const m = new Map();
ws.addEventListener('message', e => {
  const x = JSON.parse(e.data);
  if (x.id && m.has(x.id)) {
    const {ok, err} = m.get(x.id);
    m.delete(x.id);
    x.error ? err(new Error(x.error.message)) : ok(x.result)
  }
});
function call(method, params = {}) {
  return new Promise((ok, err) => {
    const n = ++id;
    const timer = setTimeout(() => {
      m.delete(n);
      err(Error('CDP timed out: ' + method));
    }, 12000);
    m.set(n, {
      ok: x => {
        clearTimeout(timer);
        ok(x)
      },
      err: x => {
        clearTimeout(timer);
        err(x)
      }
    });
    ws.send(JSON.stringify({id: n, method, params}))
  })
}
async function ev(expression) {
  const r = await call('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || 'Evaluation failed');
  return r.result.value;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const base = 'http://127.0.0.1:' + port;

async function mode(m) {
  await fetch(base + '/__mode?m=' + m)
}
async function until(expr, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      let v = await ev(expr);
      if (v) return v
    } catch {
    }
    await sleep(50)
  }
  throw Error('Timeout: ' + expr)
}
const stateExpr = '(await import(\'/static/js/state.js\')).state';
async function statsNow() {
  return (await fetch(base + '/__stats')).json();
}
async function actor(id) {
  await fetch(base + '/__actor?id=' + encodeURIComponent(id));
}
async function net(offline) {
  await call(
      'Network.emulateNetworkConditions', {offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1})
}
async function stateIs(test, ms) {
  return until('(async()=>{const s=' + stateExpr + ';return ' + test + '})()', ms);
}
async function statsUntil(test, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await statsNow();
    if (test(s)) return s;
    await sleep(50);
  }
  throw Error('Timed out waiting for fixture: ' + test);
}
async function getState() {
  return ev(
      '(async()=>{const s=' + stateExpr +
      ';return {id:s.session?.id,source:s.sessionDataSource,refresh:s.sessionRefreshStatus,pending:s.sessionPendingCount,blocked:s.sessionBlockedCount,auth:s.authUser?.id,checked:s.authChecked,players:s.players,ops:s.operations,total:s.session?.totalChips,status:s.session?.status}})()')
}
async function click(sel) {
  await ev('document.querySelector(' + JSON.stringify(sel) + ').click()')
}
async function modal(vals) {
  await until('!!document.querySelector(\'#modal-form\')');
  await ev(
      '(()=>{for(const [k,v] of Object.entries(' + JSON.stringify(vals) +
      ')){let el=document.querySelector(\'[name=\'+JSON.stringify(k)+\']\');if(!el)throw Error(\'Missing field \'+k);el.value=v;el.dispatchEvent(new Event(\'input\',{bubbles:true}));el.dispatchEvent(new Event(\'change\',{bubbles:true}))}document.querySelector(\'#modal-confirm-btn\').click();return true})()');
  await until('!document.querySelector(\'#modal-form\')')
}
const times = { rebuy: '2026-12-28T13:05:00.000Z', start: '2026-12-28T13:45:00.000Z', buy: '2026-12-28T13:50:00.000Z', cash: '2026-12-28T14:10:00.000Z', finish: '2026-12-28T14:15:00.000Z' };
// Only no-argument Date construction is shifted for simulated offline
// actions. Date.now, grant expiry, replay leases and transport timers stay real.
async function gameClock(time) {
  await ev(`(()=>{window.__ActualDate ||= Date;const actual=window.__ActualDate, now=${JSON.stringify(time)};window.Date=now?class extends actual{constructor(...args){super(...(args.length?args:[now]));}}:actual;return true})()`);
}
try {
  await call('Page.enable');
  await call('Emulation.setTimezoneOverride', {timezoneId:'Asia/Vladivostok'});
  await call('Network.enable');
  await call('Page.navigate', {url: base + '/session/fixture-session'});
  await until(
      '(async()=>{let s=' + stateExpr + ';return s.sessionDataSource===\'server\' && s.authChecked})()');
  await until('!!navigator.serviceWorker.controller');
  await testBuyInStorageUpgrade(ev);
  await mode('slow-session');
  const warm = await ev(
      '(async()=>{const {openSession}=await import(\'/static/js/ui/session.js\');let t=performance.now();await openSession(\'fixture-session\',{replace:true});return performance.now()-t})()');
  console.log('Warm cached open ms', Math.round(warm));
  assert.ok(warm < 2500, 'Warm cache must not wait for the API timeout');
  await mode('all-slow');
  const oldOrigin = await ev('performance.timeOrigin');
  let start = Date.now();
  await call('Page.reload', {ignoreCache: false});
  await until('performance.timeOrigin!==' + oldOrigin);
  await until(
      '(async()=>{const s=' + stateExpr +
      ';return s.sessionDataSource===\'cache\' && s.session?.id===\'fixture-session\'})()');
  const reloadMs = Date.now() - start;
  console.log('Hard reload cached open ms', reloadMs);
  assert.ok(reloadMs < 3500, 'Cached shell + table must render before 5-s API timeout');
  await mode('offline');
  const rebuy = '[data-session-open-player=\'fixture-player\']';
  await until('!!document.querySelector(' + JSON.stringify(rebuy) + ')');
  await gameClock(times.rebuy);
  await click(rebuy);await click('[data-session-sheet-action="other"]');
  let t = Date.now();
  await modal({chips: '2000'});
  let s = await getState();
  const rebuyMs = Date.now() - t;
  console.log('Local rebuy ms', rebuyMs, s.total, s.pending);
  assert.ok(rebuyMs < 2500, 'Offline rebuy must acknowledge local commit without waiting for network');
  if (s.total !== 3000) throw Error('local rebuy failed');
  await net(true);
  await until('navigator.onLine===false');
  const oldOrigin2 = await ev('performance.timeOrigin');
  await call('Page.reload', {ignoreCache: false});
  await until('performance.timeOrigin!==' + oldOrigin2);
  await until('(async()=>{const s=' + stateExpr + ';return s.session?.totalChips===3000})()');
  if (!await ev(
          '!!navigator.serviceWorker.controller && performance.getEntriesByType("navigation")[0].workerStart>0 && navigator.onLine===false'))
    throw Error('Not a real service worker offline navigation');
  console.log('SW offline reload: pending rebuy and table survived');
  // First reconnect to the preceding backend, which cannot deduplicate offline commands.
  // Confirm auth genuinely completed with a response from that backend, not stale offline auth.
  await fetch(base + '/__capability?on=0');
  await mode('fast');
  const beforeLegacy = await statsNow();
  await net(false);
  await ev("window.dispatchEvent(new Event('online'))");
  await stateIs("s.authUser?.id==='fixture-account' && s.authChecked && s.sessionPendingCount===1");
  await sleep(1800);
  const legacy = await statsNow();
  if (legacy.attempts.length !== beforeLegacy.attempts.length || legacy.sessions['fixture-session'].total_chips !== 1000)
    throw Error('New client sent a durable command to a backend without offline_first_version');
  console.log('Legacy backend: authenticated, 0 POST attempts, durable pending command preserved.');
  // A gray network can recover without any online event. Leave Chromium online
  // while the actual server rolls forward; the periodic health check must resume replay.
  await fetch(base + '/__capability?on=1');
  await mode('lost-ack');
  const grayStart = Date.now();
  await statsUntil(s => s.seen === 1, 22000);
  console.log('Passive recovery after server upgrade ms', Date.now() - grayStart);
  await fetch(base + '/__timestamp?on=0'); // rollback only the optional timestamp capability after a lost ACK
  await mode('fast');
  await ev('window.dispatchEvent(new Event(\'online\'))');
  await until(
      '(async()=>{const s=' + stateExpr +
          ';return s.sessionPendingCount===0&&s.session?.totalChips===3000&&s.operations.every(o=>o.sync_status!==\'pending\')})()',
      25000);
  let stats = await (await fetch(base + '/__stats')).json();
  console.log('Replay', stats.sessions['fixture-session'].total_chips, JSON.stringify(stats.requests));
  if (stats.sessions['fixture-session'].total_chips !== 3000 || stats.seen !== 1 ||
      !Object.values(stats.requests).some(n => n >= 2))
    throw Error('duplicate or lost');
  const attempts=stats.attempts.filter(x=>x.rid===Object.keys(stats.requests)[0]&&['lost-ack','fast'].includes(x.mode));
  assert.equal(attempts.find(x=>x.mode==='lost-ack').occurred_at,times.rebuy);
  assert.equal(attempts.at(-1).occurred_at,null); // preceding core version never receives a new optional field
  assert.equal(stats.ops['fixture-session'][0].occurred_at,times.rebuy); // receipt never changed
  console.log('Timestamp-capability rollback: lost ACK replay did not backfill, overwrite, or duplicate the original event.');
  await fetch(base + '/__timestamp?on=1');
  await ev("window.dispatchEvent(new Event('online'))");
  await stateIs('s.serverOfflineTimestampVersion===1 && s.authChecked');
  // Start, player creation, cash-out and finish with the browser actually offline.
  await net(true);
  await until('navigator.onLine===false');
  await mode('offline');
  await ev(
      '(()=>{history.pushState({},\'\', \'/\');window.dispatchEvent(new PopStateEvent(\'popstate\'))})()');
  await until('document.body.dataset.screen===\'lobby\'');
  await gameClock(times.start);
  await click('#start-session-toggle');
  await fillStartBuyIn({ev, until});
  await modal({chip_rate: '1'});
  await stateIs(
      's.session?.status===\'active\'&&s.session.id!==\'fixture-session\'&&s.sessionPendingCount===1');
  s = await getState();
  const sid = s.id;
  if (!sid || sid === 'fixture-session') throw Error('start did not create local session');
  console.log('Local session', sid);
  await gameClock(times.buy);
  await click('#session-add-player-btn');
  await until("!!document.querySelector('#modal-form [name=chips]')");
  assert.equal(await ev("document.querySelector('#modal-form [name=chips]').value"), '1000');
  await modal({player_id: '__new__', name: 'Offline fixture'});
  await stateIs('s.session?.totalChips===1000&&s.players.length===1');
  s = await getState();
  if (s.total !== 1000 || s.players.length !== 1) throw Error('local add failed');
  const pid = s.players[0].player_id;
  await gameClock(times.cash);
  await click('[data-session-open-player=\'' + pid + '\']');
  await click('[data-session-sheet-action="cashout"]');
  await modal({chips: '1000'});
  await stateIs('s.session?.totalChips===0&&s.sessionPendingCount===4');
  await gameClock(times.finish);
  await click('#finish-session-btn');
  await modal({});
  await until(
      '(async()=>{const s=' + stateExpr +
      ';return s.session?.status===\'finished\'&&s.sessionPendingCount===5})()');
  s = await getState();
  if (s.status !== 'finished' || s.total !== 0) throw Error('local finish failed');
  const displayedGameTime=()=>ev('[...document.querySelectorAll("#workspace-title-date,#workspace-title-time,#workspace-finished-date,#workspace-finished-time")].map(e=>e.textContent)');
  assert.deepEqual(await displayedGameTime(), ['28.12.2026','23:45','29.12.2026','00:15']);
  assert.equal(await ev('document.getElementById("workspace-game-time-note").hidden'),false);
  await gameClock(null);
  console.log('All offline lifecycle commands', s.pending, s.status);
  // A backend from before custom table defaults supports offline v1, but
  // would ignore an unfamiliar payload on /start. Never degrade to that path.
  await mode('legacy-buyin');
  await net(false);
  await ev("window.dispatchEvent(new Event('online'))");
  const legacyBuyIn = await statsUntil(x => x.attempts.some(a => a.mode === 'legacy-buyin' && a.path.endsWith('/sessions/start-with-buy-in')));
  assert.ok(!legacyBuyIn.sessions[sid], '404 on the versioned create cannot create a table on an older backend');
  assert.equal(await stateIs('s.sessionPendingCount===5 && s.session.defaultBuyInChips===1000'),true);
  assert.ok(!legacyBuyIn.attempts.some(a => a.mode === 'legacy-buyin' && a.path.endsWith('/sessions/start')), 'never retry without the nominal');
  await mode('fast');
  await ev('window.dispatchEvent(new Event(\'online\'))');
  await until(
      '(async()=>{const s=' + stateExpr +
          ';return s.sessionPendingCount===0&&s.session?.status===\'finished\'})()',
      30000);
  stats = await (await fetch(base + '/__stats')).json();
  console.log('Server confirmed local player, both ledger rows and final totals.');
  const expected =
      ['/sessions/start-with-buy-in', '/players', '/operations/buy-in', '/operations/cash-out', '/sessions/finish'];
  const accepted = stats.attempts.filter(x => x.mode === 'fast' && x.rid !== Object.keys(stats.requests)[0]);
  if (JSON.stringify(accepted.map(x => x.path)) !== JSON.stringify(expected.map(p => '/offline/v1' + p)))
    throw Error('Replay order mismatch');
  if (stats.sessions[sid]?.status !== 'finished' || stats.sessions[sid].total_chips !== 0 ||
      stats.ops[sid]?.length !== 2 || stats.players[pid]?.player_id !== pid ||
      !stats.ops[sid].every(o => o.player_id === pid))
    throw Error('lifecycle server mismatch');
  assert.equal(stats.sessions[sid].default_buy_in_chips, 1000, 'replayed session saved the chosen buy-in');
  assert.equal(stats.sessions[sid].started_occurred_at,times.start);
  assert.equal(stats.sessions[sid].finished_occurred_at,times.finish);
  assert.equal(stats.sessions[sid].created_at,'2026-12-29T00:00:00Z');
  assert.equal(stats.ops[sid][0].occurred_at,times.cash);
  assert.equal(stats.ops[sid][1].occurred_at,times.buy);
  assert.deepEqual(accepted.map(a=>a.occurred_at),[times.start,null,times.buy,times.cash,times.finish]);
  await stateIs('s.sessionDataSource==="server"&&s.session.startedOccurredAt==="'+times.start+'"&&s.session.finishedOccurredAt==="'+times.finish+'"');
  assert.deepEqual(await displayedGameTime(), ['28.12.2026','23:45','29.12.2026','00:15']);
  assert.equal(await ev('document.getElementById("workspace-game-time-note").hidden'),true);
  const opDisplay=await ev('document.getElementById("operations-wrap").textContent');
  const opTimes=['28.12.2026, 23:50','29.12.2026, 00:10'];
  assert.ok(opDisplay.includes(opTimes[0]) && opDisplay.includes(opTimes[1]),opDisplay);
  const pageStarted=await ev('performance.timeOrigin');
  await net(true);await call("Page.reload",{ignoreCache:false});
  await until("performance.timeOrigin!=="+pageStarted);
  await stateIs('s.session?.id==="'+sid+'"&&s.sessionDataSource==="cache"');
  assert.deepEqual(await displayedGameTime(), ['28.12.2026','23:45','29.12.2026','00:15']);
  await net(false);await ev("window.dispatchEvent(new Event('online'))");
  await stateIs('s.serverOfflineTimestampVersion===1 && s.authChecked');
  console.log('Midnight game: local original dates and chronological server receipts survive ACK, cache reload and timezone display.');
  // API selectively stalls: never partially replace totals/roster/operations.
  await mode('fast');
  await ev(
      '(async()=>{await (await import(\'/static/js/ui/session.js\')).openSession(\'fixture-session\',{replace:true});return true})()');
  await stateIs(
      's.session?.id===\'fixture-session\'&&s.sessionDataSource===\'server\'&&s.sessionRefreshStatus===\'fresh\'');
  await mode('slow-players');
  const stale = await ev(
      '(async()=>{let t=performance.now();await (await import(\'/static/js/ui/session.js\')).openSession(\'fixture-session\',{replace:true});return performance.now()-t})()');
  await stateIs(
      's.sessionRefreshStatus===\'failed\' && s.session?.totalChips===3000 && s.players.length===1 && s.operations.length===2',
      18000);
  console.log('Partial response: cached roster and totals intact, open ms', Math.round(stale));
  // A submits a rebuy under 503s, then the server confirms B. It must not be shown/replayed for B.
  await mode('writes-fail');
  await click(rebuy);await click('[data-session-sheet-action="other"]');
  await modal({chips: '400'});
  await stateIs('s.session?.totalChips===3400&&s.sessionPendingCount===1');
  stats = await statsUntil(s => s.attempts.filter(x => x.mode === 'writes-fail').length >= 3, 16000);
  const forRetry = stats.attempts.filter(x => x.mode === 'writes-fail');
  const retryGaps = forRetry.slice(1).map((x, i) => x.t - forRetry[i].t);
  if (retryGaps[0] < 650 || retryGaps[1] < 1400)
    throw Error('Backoff did not space requests ' + retryGaps.join(','));
  console.log('503 retry gaps ms', retryGaps.join(','));
  await actor('fixture-B');
  await ev('window.dispatchEvent(new Event(\'online\'))');
  await stateIs(
      's.authUser?.id===\'fixture-B\' && s.authChecked && !s.session && !s.operations.length && !s.sessionPendingCount');
  if (await ev('document.querySelector(\'#operations-wrap\')?.innerText.includes(\'3400\')'))
    throw Error('Stale DOM after switch');
  await mode('fast');
  await sleep(2500);
  stats = await statsNow();
  if (stats.sessions['fixture-session'].total_chips !== 3000 ||
      stats.attempts.some(
          x => x.actor === 'fixture-B' && x.expected === 'fixture-B' && x.rid === forRetry[0].rid))
    throw Error('B submitted A command');
  await actor('fixture-account');
  await ev('window.dispatchEvent(new Event(\'online\'))');
  await statsUntil(s => s.sessions['fixture-session'].total_chips === 3400);
  stats = await statsNow();
  if (!stats.gets['/sessions/ledger'] || stats.seen !== 7 || stats.gets['/expenses'] || stats.gets['/sessions/settlement-transfers'] ||
      stats.gets['/settlement-transfers'])
    throw Error('Unexpected command or non-game request ' + JSON.stringify(stats.gets));
  console.log(
      'Account isolation: B cannot view or apply A pending rebuy; A replays on return. No non-game calculations requested.');
  // Reverse a previously ACKed operation while the network is down.
  await ev("(async()=>{await (await import('/static/js/ui/session.js')).openSession('fixture-session',{replace:true});return true})()");
  await stateIs("s.session?.totalChips===3400 && s.sessionDataSource==='server' && s.sessionPendingCount===0");
  const target = (await getState()).ops.find(op=>op.chips===400 && op.type==='buy_in').id;
  await net(true);
  await click('[data-reverse-operation="'+target+'"]');
  await modal({});
  await stateIs("s.session?.totalChips===3000 && s.sessionPendingCount===1 && s.operations[0]?.type==='reversal'");
  await net(false);
  await statsUntil(s=>s.seen===8 && s.sessions['fixture-session'].total_chips===3000);
  await stateIs("s.sessionPendingCount===0 && s.operations[0]?.type==='reversal' && s.operations[0]?.sync_status!=='pending'");
  console.log('Reversal of an acknowledged rebuy used the offline queue; confirmed balance and reference match.');

  // Another device records 100 chips after this user has gone offline and submitted finish.
  await ev("(async()=>{await (await import('/static/js/ui/session.js')).openSession('table-with-concurrent-buyin',{replace:true});return true})()");
  await stateIs("s.session?.id==='table-with-concurrent-buyin' && s.sessionDataSource==='server' && s.session?.totalChips===0");
  await net(true);
  await until("navigator.onLine===false");
  await click('#finish-session-btn');
  await modal({});
  await stateIs("s.session?.status==='finished' && s.sessionPendingCount===1");
  await fetch(base + '/__other-client-buyin');
  await net(false);
  await stateIs("s.sessionBlockedCount===1");
  const button = '#session-sync-status-action[data-sync-action="review"]';
  await until('!!document.querySelector('+JSON.stringify(button)+') && !document.querySelector('+JSON.stringify(button)+').hidden');
  await until(`document.querySelector("#session-conflict-comparison")?.hidden===false && document.querySelector("#session-conflict-local-chips")?.textContent.trim()==="0" && document.querySelector("#session-conflict-server-chips")?.textContent.trim()==="100"`);
  await click(button);
  const review = "Array.from(document.querySelectorAll('#poker-conflict-review[open] button')).find(b => /Отменить мою попытку завершения|Discard my finish attempt/.test(b.textContent))";
  await until('Boolean(' + review + ')');
  // The actual 409 must show local 0, confirmed server 100 and retain
  // technical evidence. Geometry checks across narrow and wide screens
  // run before explicit archive; no extra write is performed.
  await assertConflictVisualProbe(ev, call);
  console.log('PASS conflict 409: exact local/server values, contrast, controls, no overlap (390/375/1440).');
  // Waiting for explicit user action is essential; do not silently discard the conflicting finish.
  assert.equal((await getState()).status, 'finished');
  const beforeReview = await statsNow();
  await ev('(' + review + ').click()');
  await stateIs("s.session?.status==='active' && s.session.totalChips===100 && s.sessionPendingCount===0 && s.sessionBlockedCount===0");
  const afterReview = await statsNow();
  assert.equal(afterReview.attempts.length, beforeReview.attempts.length, 'Resolution is local: no server write');
  assert.equal(afterReview.sessions['table-with-concurrent-buyin'].status, 'active');
  assert.equal(afterReview.ops['table-with-concurrent-buyin'][0].id, 'second-client-buyin');
  const rejectedId = beforeReview.attempts.at(-1).rid;
  const audit = await ev(`(async () => {
    const {scopedClient} = await import('/static/js/scoped-local-db.js');
    const db = await scopedClient().open();
    const req = db.transaction('sync_state', 'readonly').objectStore('sync_state')
      .get(${JSON.stringify('rejected_finish:' + rejectedId)});
    const row = await new Promise((ok,err)=>{req.onsuccess=()=>ok(req.result); req.onerror=()=>err(req.error)});
    return row && {decision:row.decision, id:row.request_id, local:row.previous_snapshot.session.status,
                   server:row.server_snapshot.session.totalChips};
  })()`);
  assert.deepEqual(audit, {decision:'user_archived_rejected_finish', id:rejectedId, local:'finished', server:100});
  console.log('Concurrent finish: 409 preserved until explicit review; second device’s 100-chip buy-in remains intact.');

  // A real 401 is distinct from a timeout: a revoked session must clear its offline grant.
  await actor('guest');
  await ev("window.dispatchEvent(new Event('online'))");
  await stateIs("s.authChecked && !s.authUser && !s.session && !s.sessionPendingCount && !s.operations.length");
  assert.equal(await ev("localStorage.getItem('poker-offline-grant-v1')"), null);
  console.log('Confirmed 401 cleared the previous user and offline grant.');
} catch (e) {
  console.error(e.message);
  try {
    console.error(JSON.stringify(await getState()), await ev('document.body.innerText.slice(-1200)'))
  } catch {
  }
  process.exitCode = 1
} finally {
  ws.close()
}
