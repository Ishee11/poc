import { playedStartAt } from "../game-time.js";
import { accountScope } from "../offline-identity.js";
import { readViewCache, readViewCacheEntry, writeViewCache, scopedClient, currentScopeUsable } from "../scoped-local-db.js";
import { getSessions } from "../api.js";
import { statusLabel, t } from "../i18n.js";
import { state } from "../state.js";
import {
  escapeHtml,
  formatDate,
  formatChipRate,
  formatMoney,
  formatNumber,
  currencySymbol,
  setValue,
  withLoading,
} from "../utils.js";

let sessionsRequestGeneration = 0;
const activeCacheKey="sessions-active-v1", pendingCacheKey="sessions-pending-v1";
const sessionIdOf=s=>s.session_id||s.id;

export function overlayPendingSessions(serverRows, pendingRows, filter="all", includeAllPending=true) {
  const pending=new Map(pendingRows.map(row=>[sessionIdOf(row),row]));
  const rows=serverRows.map(row=>pending.get(sessionIdOf(row))||row);
  const included=new Set(rows.map(sessionIdOf));
  if(includeAllPending) rows.unshift(...pendingRows.filter(row=>!included.has(sessionIdOf(row))));
  return rows.filter(row=>filter==="all"||row.status===filter);
}
function describeLobby(status, at) {
  state.lobbyViewStatus=status;
  const el=document.getElementById("lobby-cache-status");if(!el)return;
  // Keep the verified timestamp available to diagnostics, but avoid a
  // permanent status strip when there is no action to take.
  el.hidden=status==="fresh";el.replaceChildren();
  const key=status==="fresh"?"sync.viewFresh":status==="cached"?"sync.viewCached":status==="loading"?"sync.viewLoading":"sync.viewUnavailable";
  el.append(document.createTextNode(t(key,{time:at?formatDate(at):"—"})));
  if(status==="cached"||status==="unavailable"){
    const button=document.createElement("button");button.type="button";button.className="secondary";button.textContent=t("sync.viewRetry");button.onclick=()=>void loadSessions();el.append(" ",button);
  }
}
function unpackRows(result){
  if(Array.isArray(result?.body))return result.body;
  if(Array.isArray(result?.body?.sessions))return result.body.sessions;
  if(Array.isArray(result?.body?.items))return result.body.items;
  return [];
}
function sessionRow(snapshot, pending=false, blocked=false) {
  const s=snapshot.session;
  return { session_id:snapshot.session_id,status:s.status,created_at:s.createdAt,started_occurred_at:s.startedOccurredAt,
    finished_at:s.finishedAt,finished_occurred_at:s.finishedOccurredAt,chip_rate:s.chipRate,big_blind:s.bigBlind,currency:s.currency,
    total_buy_in:s.totalBuyIn,total_cash_out:s.totalCashOut,player_count:snapshot.players.length,
    local_pending:pending||Boolean(s.localStartPending||s.localFinishPending||snapshot.operations?.some(o=>o.sync_status==="pending")),
    local_blocked:blocked,local_time_unverified:Boolean(s.localStartPending||s.localFinishPending||s.startTimeUnverified||s.finishTimeUnverified) };
}
export function rememberLocalGame(snapshot,scope) {
  if(scope!==accountScope()||!currentScopeUsable())return;
  const st=state.outboxSessionStatuses?.find(r=>r.sessionId===snapshot.session_id);
  const row=sessionRow(snapshot,false,Boolean(st?.frozen)),size=state.overviewSessionsPageSize;
  // Independent overlay: a network result must never erase a locally
  // projected row before we can read the durable journal again.
  const oldPending=readViewCache(pendingCacheKey);
  const pending=(Array.isArray(oldPending)?oldPending:[]).filter(other=>sessionIdOf(other)!==row.session_id);
  if(row.local_pending||row.local_blocked)pending.push(row);
  writeViewCache(pendingCacheKey,pending,scope);
  for(const filter of ["all","active","finished"]){
    const key="sessions:"+JSON.stringify([0,size,filter]),previous=readViewCache(key);
    const rows=(Array.isArray(previous)?previous:[]).filter(other=>sessionIdOf(other)!==row.session_id);
    if(filter==="all"||filter===row.status)rows.push(row);
    rows.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
    writeViewCache(key,rows.slice(0,size+1),scope);
  }
  const active=readViewCache(activeCacheKey);
  const rows=(Array.isArray(active)?active:[]).filter(other=>sessionIdOf(other)!==row.session_id);
  if(row.status==="active")rows.unshift(row);
  writeViewCache(activeCacheKey,rows,scope);
}
async function currentPending(scope){
  const fallback=readViewCache(pendingCacheKey)||[];
  if(scope!==accountScope()||!currentScopeUsable())return {rows:[],known:false};
  try{
    const snapshots=await scopedClient(scope).listPendingSessionSnapshots();
    if(scope!==accountScope()||!currentScopeUsable())return {rows:[],known:false};
    const rows=snapshots.map(s=>sessionRow(s,true,Boolean(state.outboxSessionStatuses?.find(r=>r.sessionId===s.session_id)?.frozen)));
    writeViewCache(pendingCacheKey,rows,scope);
    return {rows,known:true};
  }catch{return {rows:Array.isArray(fallback)?fallback:[],known:false};}
}
function applySessionPage(serverRows,pendingRows,activeRows,filter,page,pageSize){
  state.overviewSessionsHasNextPage=serverRows.length>pageSize;
  state.overviewSessionPageItems=overlayPendingSessions(serverRows.slice(0,pageSize),pendingRows,filter,page===0);
  state.overviewActiveSessions=overlayPendingSessions(activeRows,pendingRows,"active",true);
  if(page===0&&filter==="all")state.overviewSessions=state.overviewSessionPageItems;
  syncSelect();renderSessions();
}
export async function loadSessions({cacheOnly=false}={}){
  const scope=accountScope(), generation=++sessionsRequestGeneration;
  const pageSize=state.overviewSessionsPageSize,page=state.overviewSessionsPage,filter=state.overviewSessionsFilter;
  const key="sessions:"+JSON.stringify([page,pageSize,filter]);
  const cached=readViewCacheEntry(key),cachedActive=readViewCacheEntry(activeCacheKey);
  const fallbackPending=readViewCache(pendingCacheKey)||[];
  const stillCurrent=()=>scope===accountScope()&&generation===sessionsRequestGeneration&&state.overviewSessionsPage===page&&state.overviewSessionsFilter===filter;
  const cachedRows=Array.isArray(cached?.data)?cached.data:[];
  const activeRows=Array.isArray(cachedActive?.data)?cachedActive.data:cachedRows.filter(r=>r.status==="active");
  applySessionPage(cachedRows,fallbackPending,activeRows,filter,page,pageSize);
  describeLobby(cached||fallbackPending.length?"cached":cacheOnly?"unavailable":"loading",cached?.at);
  let pending=await currentPending(scope);
  if(!stillCurrent())return;
  applySessionPage(cachedRows,pending.rows,activeRows,filter,page,pageSize);
  if(cacheOnly || navigator.onLine===false){
    describeLobby(cached||pending.rows.length?"cached":"unavailable",cached?.at);return;
  }
  const opts={guestPlayerId:state.authUser?"":state.guestPlayerId};
  const [res,activeRes]=await Promise.all([
    getSessions({...opts,limit:pageSize+1,offset:page*pageSize,status:filter}),
    getSessions({...opts,limit:100,offset:0,status:"active"}),
  ]);
  if(!stillCurrent())return;
  pending=await currentPending(scope);
  if(!stillCurrent())return;
  if(!res.ok){describeLobby(cached||pending.rows.length?"cached":"unavailable",cached?.at);return res;}
  if(!pending.known && (state.localRuntimeStatus==="frozen"||pending.rows.length)){
    // If IDB becomes unreadable, retain known projected rows and cache; a
    // network response alone cannot determine whether a queue exists.
    describeLobby("cached",cached?.at);return res;
  }
  const serverRows=unpackRows(res);
  if(!serverRows.length && page>0 && !pending.rows.some(r=>filter==="all"||r.status===filter)){
    state.overviewSessionsPage=page-1;return loadSessions();
  }
  const activeServer=activeRes.ok?unpackRows(activeRes):activeRows;
  const safeRows=overlayPendingSessions(serverRows,pending.rows,filter,page===0);
  // Keep the raw pagination count in RAM, and the local projection in disk
  // cache even if the app is closed immediately after this write.
  writeViewCache(key,safeRows,scope);
  if(activeRes.ok)writeViewCache(activeCacheKey,overlayPendingSessions(activeServer,pending.rows,"active",true),scope);
  applySessionPage(serverRows,pending.rows,activeServer,filter,page,pageSize);
  describeLobby(activeRes.ok?"fresh":"cached",Date.now());
  return res;
}

export function renderSessions() {
  const wrap = document.getElementById("overview-sessions-wrap");
  const count = document.getElementById("overview-sessions-count");
  if (!wrap || !count) return;

  const sessions = state.overviewSessionPageItems;
  const pageStart = state.overviewSessionsPage * state.overviewSessionsPageSize;

  count.textContent = sessions.length
    ? `${pageStart + 1}–${pageStart + sessions.length}`
    : "0";
  renderSessionsPagination();

  if (!sessions.length) {
    wrap.innerHTML = `<div class="empty-inline">${escapeHtml(t("common.noSessions"))}</div>`;
    return;
  }

  wrap.innerHTML = sessions
    .map((session) => {
      const id = session.session_id || session.id;

      return `
        <div class="session-row clickable-row" data-open-session="${escapeHtml(id)}" tabindex="0" role="button">
          <div class="row-main">
            <div class="row-title">${escapeHtml(formatDate(playedStartAt(session)))}${session.local_time_unverified ? ` <small class="muted">${escapeHtml(t("session.gameTimeUnverifiedShort"))}</small>` : ""}</div>
            <div class="inline-stats">
              <span class="status-pill status-${escapeHtml(session.status || "unknown")}">${escapeHtml(session.local_blocked ? t("sync.globalBlocked", { count: 1 }) : session.local_pending ? t("sync.onlineSyncing", { count: 1 }) : statusLabel(session.status || "-"))}</span>
              <span>${escapeHtml(t("session.bigBlindShort"))}: ${formatNumber(session.big_blind)}</span>
              <span>${escapeHtml(t("common.players"))}: ${formatNumber(session.player_count)}</span>
              <span>${escapeHtml(t("common.totalBuyIn"))}: ${escapeHtml(formatBuyInSummary(session))}</span>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  wrap.querySelectorAll("[data-open-session]").forEach((row) => {
    row.addEventListener("click", async () => openSessionFromRow(row));
    row.addEventListener("keydown", async (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      await openSessionFromRow(row);
    });
  });
}

async function openSessionFromRow(row) {
  const sessionId = row.getAttribute("data-open-session");
  if (!sessionId) return;

  setValue("active-session-select", sessionId);
  const { openSession } = await import("./session.js");
  await openSession(sessionId);
}

export function syncSelect() {
  const select = document.getElementById("active-session-select");
  const connectForm = document.getElementById("connect-session-form");
  const emptyState = document.getElementById("lobby-latest-empty");
  const liveBadge = document.getElementById("lobby-latest-live-badge");
  if (!select) return;

  const current = select.value;
  const activeSessions = (state.overviewActiveSessions || state.overviewSessions).filter(
    (session) => session.status === "active",
  );
  const latestActiveSession = activeSessions[0] || null;
  if (connectForm) connectForm.hidden = !latestActiveSession;
  if (emptyState) emptyState.hidden = Boolean(latestActiveSession);
  if (liveBadge) liveBadge.hidden = !latestActiveSession;

  const options = activeSessions.map((session) => {
      const id = session.session_id || session.id;
      const chipsOnTable = (Number(session.total_buy_in) || 0) - (Number(session.total_cash_out) || 0);
      const label = t("lobby.sessionOption", {
        date: formatCompactDateTime(playedStartAt(session)) + (session.local_time_unverified ? " · " + t("session.gameTimeUnverifiedShort") : ""),
        currencySymbol: currencySymbol(session.currency),
        chipRate: formatNumber(session.chip_rate),
        bigBlind: formatNumber(session.big_blind),
        chips: formatNumber(chipsOnTable),
      });
      return `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
    });

  select.innerHTML = options.join("");
  renderLatestActiveSession(latestActiveSession);

  const currentExists = activeSessions.some((session) => {
    const id = session.session_id || session.id;
    return id === current;
  });

  if (current && currentExists) {
    select.value = current;
    return;
  }

  if (activeSessions[0]) {
    select.value = activeSessions[0].session_id || activeSessions[0].id;
  }
}

function renderLatestActiveSession(session) {
  const date = document.getElementById("lobby-latest-date");
  const chipRate = document.getElementById("lobby-latest-chip-rate");
  const bigBlind = document.getElementById("lobby-latest-big-blind");
  const chips = document.getElementById("lobby-latest-chips");
  if (!date || !chipRate || !bigBlind || !chips) return;

  if (!session) {
    date.textContent = "";
    chipRate.textContent = "-";
    bigBlind.textContent = "-";
    chips.textContent = "-";
    return;
  }

  const chipsOnTable = (Number(session.total_buy_in) || 0) - (Number(session.total_cash_out) || 0);
  date.textContent = formatLobbyLatestDateTime(playedStartAt(session)) + (session.local_time_unverified ? " · " + t("session.gameTimeUnverifiedShort") : "");
  chipRate.textContent = formatChipRate(session.chip_rate, session.currency);
  bigBlind.textContent = formatNumber(session.big_blind);
  chips.textContent = formatNumber(chipsOnTable);
}

export function firstActiveSessionId() {
  const session = (state.overviewActiveSessions || state.overviewSessions).find((item) => item.status === "active");
  return session?.session_id || session?.id || "";
}

export function initSessionsFilter() {
  const controls = document.getElementById("overview-session-controls");
  if (!controls) return;

  controls.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-session-filter]");
    if (!btn) return;

    controls.querySelectorAll("[data-session-filter]").forEach((el) => {
      el.classList.toggle("is-active", el === btn);
    });

    state.overviewSessionsFilter = btn.getAttribute("data-session-filter");
    state.overviewSessionsPage = 0;
    void loadSessions();
  });

  const pageSize = document.getElementById("overview-sessions-page-size");
  const previous = document.getElementById("overview-sessions-prev");
  const next = document.getElementById("overview-sessions-next");

  pageSize?.addEventListener("change", () => {
    const value = Number(pageSize.value);
    if (![20, 50, 100].includes(value)) return;
    state.overviewSessionsPageSize = value;
    state.overviewSessionsPage = 0;
    void loadSessions();
  });
  previous?.addEventListener("click", () => {
    if (state.overviewSessionsPage <= 0) return;
    state.overviewSessionsPage -= 1;
    void loadSessions();
  });
  next?.addEventListener("click", () => {
    if (!state.overviewSessionsHasNextPage) return;
    state.overviewSessionsPage += 1;
    void loadSessions();
  });
}

function renderSessionsPagination() {
  const pageSize = document.getElementById("overview-sessions-page-size");
  const previous = document.getElementById("overview-sessions-prev");
  const next = document.getElementById("overview-sessions-next");
  const label = document.getElementById("overview-sessions-page-label");

  if (pageSize) pageSize.value = String(state.overviewSessionsPageSize);
  if (previous) previous.disabled = state.overviewSessionsPage === 0;
  if (next) next.disabled = !state.overviewSessionsHasNextPage;
  if (label) {
    label.textContent = t("lobby.sessionsPage", {
      page: state.overviewSessionsPage + 1,
    });
  }
}

export function applyLatestSessionDefaults({ force = false } = {}) {
  const latest = state.overviewSessions[0];
  if (!latest) return;

  setDefaultNumberValue("start-chip-rate", latest.chip_rate, { force });
  setDefaultNumberValue("start-big-blind", latest.big_blind, { force });
}

function setDefaultNumberValue(inputId, value, { force = false } = {}) {
  const input = document.getElementById(inputId);
  if (!input) return;
  if (!force && input.value !== "") return;

  const number = Number(value);
  if (Number.isFinite(number) && number > 0) {
    input.value = String(number);
  }
}

function formatBuyInSummary(session) {
  const chips = Number(session.total_buy_in);
  const chipRate = Number(session.chip_rate);
  const chipsText = `${formatNumber(chips)} ${t("common.chips")}`;

  if (!Number.isFinite(chips) || !Number.isFinite(chipRate) || chipRate <= 0) {
    return chipsText;
  }

  return `${chipsText} · ${formatMoney(chips / chipRate, session.currency)}`;
}

function formatCompactDateTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatDate(value);

  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${day}.${month} ${hours}:${minutes}`;
}

function formatLobbyLatestDateTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatDate(value);

  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${day}.${month}.${year}, ${hours}:${minutes}`;
}
