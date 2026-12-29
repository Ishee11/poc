import { gameSettlement,formatMinorMoney } from "../game-settlement.js";
import {readBuyInNominal,quickBuyGuard,quickBuyKey} from "../session-workflow.js";
import { playedStartAt } from "../game-time.js";
import { accountScope, gameWritesSupported, hasOfflineGrant, readOfflineGrant } from "../offline-identity.js";
import { quietActiveTableSync } from "../sync-status.js";
import { readViewCache, readViewCacheEntry, writeViewCache, deleteViewCache, currentScopeUsable } from "../scoped-local-db.js";
import {
  adminDeletePlayer,
  adminRenamePlayer,
  getPlayerStats,
  getPlayers,
  getPlayersStats,
  getSessionPlayers,
} from "../api.js";
import { statusLabel, t } from "../i18n.js";
import {
  financialVisibilityNoticeRequired,
  playerSessionListCount,
  playerSessionVisibility,
  sessionHistoryMessageKey,
} from "../player-session-visibility.js";
import { state } from "../state.js";
import {
  describeError,
  escapeHtml,
  formatDate,
  formatNumber,
  formatMoney,
  currencySymbol,
  openModal,
  pushRoute,
  replaceRoute,
  routeToHome,
  routeToPlayer,
  routeToPlayersStats,
  setScreen,
  setValue,
  showNotice,
  withLoading,
  playerId,
  playerName as getPlayerName,
} from "../utils.js";

export async function loadPlayers(sessionId) {
  if (!sessionId) return;

  const scope=accountScope();
  const res = await getSessionPlayers(sessionId, sessionAccessOptions());
  if (!res.ok) {
    console.error("loadPlayers failed:", res.text);
    return;
  }

  if (state.activeSessionId !== sessionId || scope!==accountScope()) return;
  state.players=Array.isArray(res.body)?res.body:[];
  renderPlayers();
}

export async function loadPlayersOverview({ cacheOnly = false } = {}) {
  const scope = accountScope();
  const cached = readViewCache("players-overview");
  if (Array.isArray(cached?.players) && Array.isArray(cached?.recent)) {
    state.overviewPlayersAll = cached.players;
    state.overviewActiveRecentPlayerIds = new Set(cached.recent);
    applyPlayersOverviewFilter();
  }
  if (cacheOnly) return;

  const recentFrom = recentPlayersCutoffDate();
  const [playersRes, statsRes, recentStatsRes] = await withLoading("#overview-players-wrap", () =>
    Promise.all([
      getPlayers({ limit: 1000 }),
      getPlayersStats({ limit: 1000 }),
      getPlayersStats({ limit: 1000, from: recentFrom }),
    ]));

  if (scope !== accountScope() || !playersRes.ok || !statsRes.ok || !recentStatsRes.ok)
    return [playersRes, statsRes, recentStatsRes];
  const players = Array.isArray(playersRes.body) ? playersRes.body : [];
  const stats = Array.isArray(statsRes.body) ? statsRes.body : [];
  const recentStats = Array.isArray(recentStatsRes.body) ? recentStatsRes.body : [];
  const statsById = new Map(stats.map((item) => [item.player_id, item]));
  const activeRecentPlayerIds = new Set(
    recentStats
      .filter((item) => (Number(item.sessions_count) || 0) >= 2)
      .map((item) => item.player_id),
  );

  state.overviewActiveRecentPlayerIds = activeRecentPlayerIds;

  state.overviewPlayersAll = players.map((player) => {
    const stat = statsById.get(player.player_id);
    return {
      player_id: player.player_id,
      player_name: player.name,
      sessions_count: stat?.sessions_count || 0,
      profit_money: stat?.profit_money || 0,
      last_activity_at: stat?.last_activity_at || null,
      rank: stat?.rank || { code: "newcomer", label: t("rank.newcomer") },
    };
  });

  writeViewCache("players-overview", { players: state.overviewPlayersAll, recent: [...activeRecentPlayerIds] }, scope);
  writeViewCache("table-players", state.overviewPlayersAll, scope);
  applyPlayersOverviewFilter();
  return [playersRes, statsRes, recentStatsRes];
}


export function applyPlayersOverviewFilter() {
  const activeIds = state.overviewActiveRecentPlayerIds || new Set();
  state.overviewPlayers = state.overviewPlayersShowAll
    ? [...state.overviewPlayersAll]
    : state.overviewPlayersAll.filter((player) => activeIds.has(player.player_id));

  sortOverviewPlayers();
  renderPlayersOverview();
}

export function renderPlayersOverview() {
  const wrap = document.getElementById("overview-players-wrap");
  const summary = document.getElementById("overview-players-summary");
  const summaryCollapsed = document.getElementById("overview-players-summary-collapsed");
  const filter = document.getElementById("overview-players-filter-label");
  const filterButton = document.getElementById("overview-players-filter-toggle");
  if (!wrap) return;

  const shown = state.overviewPlayers.length;
  const total = state.overviewPlayersAll.length;
  if (summary) {
    summary.textContent = t("lobby.playersShown", { shown, total });
  }
  if (summaryCollapsed) {
    summaryCollapsed.textContent = String(total);
  }
  if (filter) {
    filter.textContent = state.overviewPlayersShowAll
      ? t("lobby.filterAllPlayers", { shown, total })
      : t("lobby.filterActivePlayers", { shown, total });
  }
  if (filterButton) {
    filterButton.classList.toggle("is-active", !state.overviewPlayersShowAll);
    filterButton.setAttribute("aria-pressed", state.overviewPlayersShowAll ? "false" : "true");
  }

  if (!state.overviewPlayers.length) {
    wrap.innerHTML = `<div class="empty-inline">${escapeHtml(t("lobby.noActivePlayers"))}</div>`;
    return;
  }

  wrap.innerHTML = state.overviewPlayers
    .map((player) => {
      const id = player.player_id;
      const profitMoney = Number(player.profit_money) || 0;
      return `
        <div class="player-row clickable-row" data-open-player="${escapeHtml(id)}" tabindex="0" role="button">
          <div class="row-main">
            <div class="row-title player-name-line">
              <span>${escapeHtml(player.player_name || id)}</span>
              ${renderPlayerRankBadge(player.rank)}
            </div>
            <div class="inline-stats">
              <span>${escapeHtml(t("common.sessions"))}: ${formatNumber(player.sessions_count)}</span>
            </div>
          </div>
          <strong class="overview-player-profit ${profitTone(profitMoney)}">${formatMoney(profitMoney, "RUB")}</strong>
        </div>
      `;
    })
    .join("");

  bindOpenPlayerButtons(wrap);
}

function indicateView(id,status,at,retry) {
  const el=document.getElementById(id);if(!el)return;
  const key=status==="fresh"?"sync.viewFresh":status==="cached"?"sync.viewCached":status==="loading"?"sync.viewLoading":"sync.viewUnavailable";
  // Verified fresh data needs no main-screen status strip. Cached,
  // unavailable and loading states still explain what is happening.
  el.hidden=status==="fresh";el.replaceChildren(document.createTextNode(t(key,{time:at?formatDate(at):"—"})));
  if(retry&&(status==="cached"||status==="unavailable")){
    const button=document.createElement("button");button.type="button";button.className="secondary";button.textContent=t("sync.viewRetry");button.onclick=retry;el.append(" ",button);
  }
}
const unauthorizedRead=result=>[401,403,404].includes(result?.status);
let statsRequest=0,detailRequest=0;
export async function openPlayersStats({replace=false,cacheOnly=false}={}){
  setScreen("players-stats");
  const brandTitle=document.querySelector(".app-brand h1");
  if(brandTitle) brandTitle.textContent=t("playersStats.title");
  if(replace)replaceRoute(routeToPlayersStats());else pushRoute(routeToPlayersStats());
  await loadPlayersStatsPage({cacheOnly});
}
export async function loadPlayersStatsPage({cacheOnly=false}={}){
  const scope=accountScope(),path=window.location.pathname,generation=++statsRequest,key="players-stats-v1";
  const cached=readViewCacheEntry(key);
  const retry=()=>void loadPlayersStatsPage();
  state.playersStatsRows=Array.isArray(cached?.data)?[...cached.data]:[];
  state.playersStatsViewStatus=cached?"cached":cacheOnly?"unavailable":"loading";
  indicateView("players-stats-cache-status",state.playersStatsViewStatus,cached?.at,retry);
  renderPlayersStatsPage();
  if(cacheOnly||navigator.onLine===false)return;
  const res=await getPlayersStats({limit:1000});
  if(scope!==accountScope()||path!==window.location.pathname||generation!==statsRequest)return;
  if(!res.ok){
    if(unauthorizedRead(res)){state.playersStatsRows=[];deleteViewCache(key,scope);}
    state.playersStatsViewStatus=cached&&!unauthorizedRead(res)?"cached":"unavailable";
    indicateView("players-stats-cache-status",state.playersStatsViewStatus,cached?.at,retry);renderPlayersStatsPage();return;
  }
  state.playersStatsRows=Array.isArray(res.body)?res.body:[];
  state.playersStatsRows.sort((a,b)=>(Number(b.profit_money)||0)-(Number(a.profit_money)||0)||(Number(b.sessions_count)||0)-(Number(a.sessions_count)||0));
  writeViewCache(key,state.playersStatsRows,scope);
  state.playersStatsViewStatus="fresh";
  indicateView("players-stats-cache-status","fresh",Date.now(),retry);renderPlayersStatsPage();
}
export function renderPlayersStatsPage() {
  const wrap = document.getElementById("players-stats-wrap");
  const summary = document.getElementById("players-stats-summary");
  if (!wrap) return;

  const rows = state.playersStatsRows || [];
  if (summary) {
    summary.textContent = t("playersStats.summary", { count: rows.length });
  }

  if (!rows.length) {
    wrap.className = "empty";
    wrap.textContent = t("common.noData");
    return;
  }

  // Keep the high-value figures in one compact list rather than duplicating
  // eight-column desktop tables and lengthy mobile cards. Details retain all
  // server-provided metrics, including those not returned by the profile API.
  const previouslyExpanded = new Set([...wrap.querySelectorAll("[data-stats-toggle][aria-expanded=true]")].map(row=>row.dataset.statsToggle));
  wrap.className = "";
  wrap.innerHTML = `
    <div class="table-wrap players-stats-table">
      <table>
        <thead>
          <tr>
            <th scope="col">${escapeHtml(t("table.player"))}</th>
            <th scope="col">${escapeHtml(t("common.sessions"))}</th>
            <th scope="col">${escapeHtml(t("stats.resultMoney"))}</th>
            <th scope="col" class="stats-activity-cell">${escapeHtml(t("stats.activity"))}</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((player,index)=>renderPlayersStatsRow(player,index,previouslyExpanded.has(player.player_id))).join("")}
        </tbody>
      </table>
    </div>
    <p class="hint stats-row-hint">${escapeHtml(t("stats.rowHint"))}</p>
  `;

  wrap.querySelectorAll("[data-stats-toggle]").forEach(row=>{
    const toggle=()=>{
      const expanded=row.getAttribute("aria-expanded")==="true";
      row.setAttribute("aria-expanded",String(!expanded));
      const details=document.getElementById(row.getAttribute("aria-controls"));
      if(details) details.hidden=expanded;
    };
    row.addEventListener("click",toggle);
    row.addEventListener("keydown",event=>{
      if (event.key!=="Enter" && event.key!==" ") return;
      event.preventDefault();toggle();
    });
  });
  wrap.querySelectorAll("[data-stat-open-player]").forEach(button=>button.addEventListener("click",()=>loadPlayerDetail(button.dataset.statOpenPlayer)));
}

function profitTone(value) { return value > 0 ? "profit-positive" : value < 0 ? "profit-negative" : "profit-neutral"; }
function signedMoney(value,currency) {
  // Allow a rare oversized amount to wrap between digit groups, never
  // between the last digit and its currency marker.
  return `${value > 0 ? "+" : ""}${formatNumber(value).replace(/[\u00a0\u202f]/g," ")}\u00a0${currencySymbol(currency)}`;
}

function renderPlayersStatsRow(player,index,expanded=false) {
  const id = player.player_id;
  const profitMoney = Number(player.profit_money) || 0;
  // ListPlayers exposes a single legacy RUB aggregate, not distinct currency
  // balances. Display the exact supplied aggregate as before; no conversion.
  const metrics = [
    [t("playersStats.avgBuyInChips"), formatNumber(roundMetric(avgBuyInChips(player)))],
    [t("playersStats.avgBuyInMoney"), formatMoney(roundMetric(avgBuyInMoney(player)), "RUB")],
    [t("table.profitChips"), formatNumber(player.profit_chips)],
    [t("playersStats.positiveStreak"), formatNumber(player.positive_streak)],
    [t("table.lastActivity"), formatDate(player.last_activity_at)],
  ];
  return `
    <tr class="clickable-row table-clickable-row stats-overview-row" data-stats-toggle="${escapeHtml(id)}" tabindex="0" role="button" aria-expanded="${expanded}" aria-controls="stats-details-${index}">
      <td><div class="player-name-line"><span>${escapeHtml(player.player_name || id)}</span>${renderPlayerRankBadge(player.rank)}</div></td>
      <td class="stats-sessions-cell">${formatNumber(player.sessions_count)}</td>
      <td class="stats-money-cell"><div><strong class="${profitTone(profitMoney)}">${escapeHtml(signedMoney(profitMoney,"RUB"))}</strong><span class="stats-row-chevron" aria-hidden="true">›</span></div></td>
      <td class="stats-activity-cell">${escapeHtml(formatDate(player.last_activity_at))}</td>
    </tr>
    <tr class="stats-detail-row" id="stats-details-${index}" ${expanded ? "" : "hidden"}>
      <td colspan="3">
        <dl class="stats-detail-grid">${metrics.map(([label,value])=>`<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>
        <button type="button" class="secondary" data-stat-open-player="${escapeHtml(id)}">${escapeHtml(t("stats.playerDetails"))} ›</button>
      </td>
      <td class="stats-activity-cell" aria-hidden="true"></td>
    </tr>
  `;
}

function avgBuyInChips(player) {
  const direct = Number(player.avg_buy_in_per_session);
  if (Number.isFinite(direct)) return direct;

  const sessions = Number(player.sessions_count) || 0;
  if (sessions <= 0) return 0;
  return (Number(player.total_buy_in) || 0) / sessions;
}

function avgBuyInMoney(player) {
  const direct = Number(player.avg_buy_in_money_per_session);
  if (Number.isFinite(direct)) return direct;

  const sessions = Number(player.sessions_count) || 0;
  if (sessions <= 0) return 0;
  return (Number(player.total_buy_in_money) || 0) / sessions;
}

export function sortOverviewPlayers() {
  const compareDesc = (left, right) => {
    if (left === right) return 0;
    return left < right ? 1 : -1;
  };

  const compareName = (left, right) =>
    String(left.player_name || "").localeCompare(
      String(right.player_name || ""),
      undefined,
      { sensitivity: "base" },
    );

  const compareByKey = (key, left, right) => {
    switch (key) {
      case "sessions_count":
        return compareDesc(
          Number(left.sessions_count) || 0,
          Number(right.sessions_count) || 0,
        );
      case "profit_money":
        return compareDesc(
          Number(left.profit_money) || 0,
          Number(right.profit_money) || 0,
        );
      case "last_activity":
        return compareDesc(
          Date.parse(left.last_activity_at || "") || 0,
          Date.parse(right.last_activity_at || "") || 0,
        );
      case "name":
        return compareName(left, right);
      default:
        return 0;
    }
  };

  const sortPriority = [
    state.overviewPlayersSort || "last_activity",
    "profit_money",
    "last_activity",
    "name",
  ].filter((key, index, keys) => keys.indexOf(key) === index);

  state.overviewPlayers.sort((a, b) => {
    for (const key of sortPriority) {
      const result = compareByKey(key, a, b);
      if (result !== 0) return result;
    }

    return String(a.player_id || "").localeCompare(String(b.player_id || ""));
  });
}

export async function loadPlayerDetail(playerId,{replace=false,preserveFilters=false,cacheOnly=false}={}){
  if(!playerId)return;
  if(state.selectedPlayerId!==playerId&&!preserveFilters)state.selectedPlayerFilters={from:"",to:""};
  const scope=accountScope(),generation=++detailRequest,filters={...state.selectedPlayerFilters};
  const key="player-detail:"+JSON.stringify([playerId,filters.from||"",filters.to||""]);
  const cached=readViewCacheEntry(key);
  state.selectedPlayerId=playerId;
  state.selectedPlayerDetail=cached?.data||null;
  const retry=()=>void loadPlayerDetail(playerId,{replace:true,preserveFilters:true});
  setScreen("player");if(replace)replaceRoute(routeToPlayer(playerId));else pushRoute(routeToPlayer(playerId));
  const path=window.location.pathname;
  state.playerDetailViewStatus=cached?"cached":cacheOnly?"unavailable":"loading";
  indicateView("player-detail-cache-status",state.playerDetailViewStatus,cached?.at,retry);
  renderPlayerDetail();
  if(cacheOnly||navigator.onLine===false)return;
  const res=await getPlayerStats(playerId,{...filters,guestPlayerId:sessionAccessOptions().guestPlayerId});
  if(scope!==accountScope()||path!==window.location.pathname||generation!==detailRequest)return;
  if(!res.ok){
    if(unauthorizedRead(res)){state.selectedPlayerDetail=null;deleteViewCache(key,scope);}
    state.playerDetailViewStatus=cached&&!unauthorizedRead(res)?"cached":"unavailable";
    indicateView("player-detail-cache-status",state.playerDetailViewStatus,cached?.at,retry);renderPlayerDetail();return;
  }
  state.selectedPlayerDetail=res.body||null;
  writeViewCache(key,state.selectedPlayerDetail,scope);
  state.playerDetailViewStatus="fresh";
  indicateView("player-detail-cache-status","fresh",Date.now(),retry);renderPlayerDetail();
}

const sessionPlayerLists = new WeakMap();

function sessionPlayerList(wrap) {
  let list = sessionPlayerLists.get(wrap);
  if (list) return list;

  list = { sessionId: null,scope:null, order:[], rows: new Map(), pointers: new Set(), animations: new Map(), dirtyOrder: false };
  sessionPlayerLists.set(wrap, list);
  bindOpenPlayerButtons(wrap);

  // Reorder only after the click, not between pointerdown and click.
  wrap.addEventListener("pointerdown", (event) => {
    list.pointers.add(event.pointerId);
    for (const animation of list.animations.values()) animation.pause();
  });
  const flushOrder = () => window.setTimeout(() => {
    if (!list.pointers.size) {
      for (const animation of list.animations.values()) {
        if (animation.playState === "paused") animation.play();
      }
    }
    if (list.dirtyOrder && wrap.isConnected) renderPlayers();
  }, 0);
  const endPointer = (event) => {
    if (list.pointers.delete(event.pointerId)) flushOrder();
  };
  window.addEventListener("pointerup", endPointer, true);
  window.addEventListener("pointercancel", endPointer, true);
  window.addEventListener("blur", () => {
    list.pointers.clear();
    flushOrder();
  });
  wrap.addEventListener("focusout", flushOrder);
  return list;
}

function createSessionPlayerRow(id) {
  const row = document.createElement("div");
  row.dataset.openPlayer = id;
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.innerHTML = `
    <div class="row-main">
      <div class="session-player-fields">
        <span class="row-title player-name-line">
          <span data-player-name></span><span class="session-player-chevron" aria-hidden="true">›</span><span data-player-rank hidden></span><span data-player-status></span>
        </span>
        <span class="inline-stats">
          <span class="session-roster-amount"><span class="session-roster-amount-label" data-player-buy-in-label></span> <span data-player-buy-in></span></span>
          <span class="session-roster-amount"><span class="session-roster-amount-label" data-player-cash-out-label></span> <span data-player-cash-out></span></span>
          <span data-player-profit></span><span data-player-pending hidden></span>
        </span>
      </div>
    </div>
    <button type="button" class="session-player-primary rebuy-action row-action" hidden></button>
  `;
  const primary = row.querySelector(".session-player-primary");
  const open = row.querySelector(".session-player-fields");
  primary.dataset.sessionQuickBuyPlayer = id;
  return { row, primary, open, rankMarkup: "",
    name: row.querySelector("[data-player-name]"),
    rank: row.querySelector("[data-player-rank]"),
    buyInLabel: row.querySelector("[data-player-buy-in-label]"),
    paidLabel: row.querySelector("[data-player-cash-out-label]"),
    buyIn: row.querySelector("[data-player-buy-in]"),
    paid: row.querySelector("[data-player-cash-out]"),
    profit: row.querySelector("[data-player-profit]"),
    status: row.querySelector("[data-player-status]"),
    pending:row.querySelector("[data-player-pending]"),
  };
}

function updateText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function updateSessionPlayerRow(view, player, mutable, nominal, settlement, pendingCount) {
  const profit = settlement.balances.get(playerId(player));
  view.row.className = `player-row clickable-row ${player.in_game ? "is-in-game" : "is-settled"}`;
  const name=getPlayerName(player);
  updateText(view.name,name);
  if(mutable!==view.open.matches("button")){
    const content=document.createElement(mutable?"button":"div");
    content.className="session-player-fields"+(mutable?" session-player-open":"");
    if(mutable){content.type="button";content.dataset.sessionOpenPlayer=playerId(player);}
    content.append(...view.open.childNodes);
    view.open.replaceWith(content);view.open=content;
  }
  view.open.hidden=false;
  if(mutable){
    view.open.setAttribute("aria-label",t("session.playerActionsTitle",{name}));
    view.row.removeAttribute("role");view.row.removeAttribute("tabindex");
  } else {view.row.setAttribute("role","button");view.row.tabIndex=0;}
  const rankMarkup = renderPlayerRankBadge(player.rank);
  if (view.rankMarkup !== rankMarkup) {
    view.rank.innerHTML = rankMarkup;
    view.rankMarkup = rankMarkup;
  }
  view.rank.hidden = mutable || !rankMarkup;
  updateText(view.buyInLabel, `${t(mutable?"session.totalBuyIn":"common.buyIn")}:`);
  updateText(view.paidLabel, `${t("common.cashOut")}:`);
  updateText(view.buyIn, formatNumber(player.buy_in));
  updateText(view.paid, formatNumber(player.cash_out));
  view.paid.closest(".session-roster-amount").hidden=mutable&&Number(player.cash_out)===0;
  view.profit.hidden = !Number.isSafeInteger(profit);
  updateText(view.profit, Number.isSafeInteger(profit)?`${t("common.profit")}: ${formatMinorMoney(profit, state.session?.currency)}`:"");
  view.profit.className = profitTone(profit);
  view.pending.hidden=!pendingCount;
  updateText(view.pending,pendingCount?t("sync.playerPending",{count:pendingCount}):"");
  view.status.hidden=mutable&&Boolean(player.in_game);
  updateText(view.status, t(player.in_game ? "common.inGame" : "common.settled"));
  view.status.className = `player-status ${player.in_game ? "in-game" : "settled"}`;
  view.primary.hidden=!mutable;
  view.primary.dataset.buyAmount=nominal??"";
  view.primary.dataset.inGame=String(Boolean(player.in_game));
  const feedback=nominal&&quickBuyGuard.status(quickBuyKey(accountScope(),state.activeSessionId,playerId(player),nominal));
  view.primary.disabled=Boolean(feedback);
  view.primary.setAttribute("aria-busy",feedback==="saving"?"true":"false");
  const label=feedback==="saved"?t("session.quickBuySaved"):feedback==="saving"?"…":
    !player.in_game?t("session.rejoinPlayer"):nominal?`+${formatNumber(nominal)}`:t("session.quickBuyUnset");
  updateText(view.primary,label);
  view.primary.setAttribute("aria-label",!player.in_game?t("session.rejoinPlayer")+
    " · "+name:nominal?t("session.quickBuyLabel",{name,amount:formatNumber(nominal)}):
    t("session.quickBuyUnset")+" · "+name);
}

export function renderPlayers() {
  const wrap = document.getElementById("players-wrap");
  if (!wrap) return;
  const list = sessionPlayerList(wrap);

  if (list.sessionId !== state.activeSessionId || list.scope!==accountScope()) {
    for (const animation of list.animations.values()) animation.cancel();
    list.animations.clear();
    list.rows.clear();
    list.sessionId = state.activeSessionId;list.scope=accountScope();list.order=[];
    list.dirtyOrder = false;
    wrap.replaceChildren();
  }

  const mutable=state.session?.status==="active" && canMutateCurrentSession();
  const nominal=readBuyInNominal(accountScope(),state.activeSessionId);
  const roster = state.players.filter(player=>playerId(player)),byId=new Map(roster.map(p=>[playerId(p),p]));
  list.order=list.order.filter(id=>byId.has(id));
  for(const player of roster)if(!list.order.includes(playerId(player)))list.order.push(playerId(player));
  const players=list.order.map(id=>byId.get(id));
  const currentQueue=state.outboxQueueKnown?(state.outboxSessionStatuses.find(row=>row.sessionId===state.activeSessionId)||{pendingCount:0,blockedCount:0}):null;
  const settlement=gameSettlement({session:state.session,players,queue:currentQueue,fresh:state.sessionDataSource==="server"&&state.sessionRefreshStatus==="fresh"});
  const grant=readOfflineGrant();
  const quietSync=quietActiveTableSync(state,{
    onSessionScreen:document.body.dataset.screen==="session",online:navigator.onLine!==false,
    scopeUsable:currentScopeUsable(),grantExpiring:grant&&grant.expires-Date.now()<2*3600000,
  });
  const playerPending=new Map();
  if(!quietSync)for(const op of state.operations)if(op.sync_status==="pending")playerPending.set(op.player_id,(playerPending.get(op.player_id)||0)+1);
  const desiredIds = players.map(playerId);
  const desiredSet = new Set(desiredIds);
  const currentIds = Array.from(wrap.children, (row) => row.dataset.openPlayer).filter(Boolean);
  const orderChanged = currentIds.length !== desiredIds.length ||
    currentIds.some((id, index) => id !== desiredIds[index]);

  for (const player of players) {
    const id = playerId(player);
    if (!list.rows.has(id)) list.rows.set(id, createSessionPlayerRow(id));
    updateSessionPlayerRow(list.rows.get(id),player,mutable,nominal,settlement,playerPending.get(id)||0);
  }
  if (!orderChanged) {
    list.dirtyOrder = false;
    if (!players.length && !wrap.firstElementChild) {
      const empty = document.createElement("div");
      empty.className = "empty-inline";
      wrap.append(empty);
    }
    if (!players.length) updateText(wrap.firstElementChild, t("common.noPlayers"));
    return;
  }

  // Keep the intended target in place for an in-progress touch or keyboard action.
  const actualFocus = document.activeElement;
  const focusedRow = actualFocus?.matches(":focus-visible")
    ? actualFocus.closest("#players-wrap [data-open-player]")
    : null;
  if (list.pointers.size || (focusedRow && desiredSet.has(focusedRow.dataset.openPlayer))) {
    // Removed players must not keep an actionable button while a reorder is deferred.
    for (const [id, view] of list.rows) {
      if (!desiredSet.has(id)) {
        view.primary.hidden = true;
        view.open.hidden = true;
      }
    }
    list.dirtyOrder = true;
    return;
  }

  list.dirtyOrder = false;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animate = !reduceMotion && document.body.dataset.screen === "session";
  const oldPositions = new Map(animate ? currentIds.map((id) => [
    id, list.rows.get(id).row.getBoundingClientRect().top,
  ]) : []);
  for (const animation of list.animations.values()) animation.cancel();
  list.animations.clear();
  wrap.querySelector(".empty-inline")?.remove();
  for (const [id, view] of list.rows) {
    if (!desiredSet.has(id)) {
      view.row.remove();
      list.rows.delete(id);
    }
  }
  let next = wrap.firstElementChild;
  for (const id of desiredIds) {
    const row = list.rows.get(id).row;
    if (row !== next) wrap.insertBefore(row, next);
    next = row.nextElementSibling;
  }
  if (!players.length) {
    renderPlayers();
    return;
  }
  for (const id of desiredIds) {
    if (!oldPositions.has(id)) continue;
    const row = list.rows.get(id).row;
    const shift = oldPositions.get(id) - row.getBoundingClientRect().top;
    if (Math.abs(shift) < 1 || typeof row.animate !== "function") continue;
    const animation = row.animate(
      [{ transform: `translateY(${shift}px)` }, { transform: "translateY(0)" }],
      { duration: 150, easing: "ease-out" },
    );
    list.animations.set(id, animation);
    animation.onfinish = () => {
      if (list.animations.get(id) === animation) list.animations.delete(id);
    };
  }
}

function canMutateCurrentSession() {
	if (!state.authUiEnabled) return true;
	return Boolean(!state.outboxSessionStatuses?.find(row=>row.sessionId===state.activeSessionId)?.frozen && gameWritesSupported() && state.authUser && (state.authChecked || hasOfflineGrant()) && state.session?.canMutate);
}

export function renderPlayerDetail() {
  const wrap = document.getElementById("player-detail-wrap");
  if (!wrap) return;

  const detail = normalizePlayerDetail(state.selectedPlayerDetail);
  if (!detail || !detail.player) {
    wrap.className = "empty";
    wrap.textContent = t("common.noData");
    renderPlayerHeaderAdminActions(null);
    renderPlayerAdminActions(null);
    return;
  }

  const player = detail.player;
  const sessions = detail.sessions || [];
  const visibility = detail.sessionVisibility;
  const brandTitle = document.querySelector(".app-brand h1");
  const id = document.getElementById("player-screen-id");
  const linkedUser = document.getElementById("player-screen-user");
  const pName = getPlayerName(player);

  if (brandTitle) brandTitle.textContent = pName;
  if (id) id.textContent = `ID: ${player.player_id}`;
  if (linkedUser) {
    linkedUser.innerHTML = `${escapeHtml(pName)}${renderPlayerRankBadge(player.rank)}`;
    linkedUser.hidden = false;
  }
  renderPlayerHeaderAdminActions(player);
  renderPlayerAdminActions(player);

  const rows = sessions
    .map(
      (session) => `
        <tr class="clickable-row table-clickable-row" data-open-session="${escapeHtml(session.session_id)}" tabindex="0" role="button">
          <td>${escapeHtml(formatDate(playedStartAt(session)))}<small class="history-secondary">${escapeHtml(t("stats.activity"))}: ${escapeHtml(formatDate(session.last_activity_at))}</small></td>
          <td>${escapeHtml(statusLabel(session.status))}</td>
          <td><span>${formatNumber(session.buy_in_chips)} / ${formatNumber(session.cash_out_chips)}</span><small class="history-secondary">${escapeHtml(t("table.profitChips"))}: ${formatNumber(session.profit_chips)}</small></td>
          <td><strong class="${profitTone(Number(session.profit_money))}">${escapeHtml(signedMoney(Number(session.profit_money),session.currency))}</strong></td>
        </tr>
      `,
    )
    .join("");

  wrap.className = "";
  wrap.innerHTML = `
    <div class="panel-stack">
      <div class="period-toolbar">
        <div>
          <div class="stat-label">${escapeHtml(t("player.period"))}</div>
          <div class="period-summary">${escapeHtml(periodSummary())}</div>
        </div>
        <button type="button" id="player-period-select">${escapeHtml(t("player.selectPeriod"))}</button>
        <button type="button" class="secondary" id="player-period-clear" ${state.selectedPlayerFilters?.from||state.selectedPlayerFilters?.to ? "" : "hidden"}>${escapeHtml(t("player.allTime"))}</button>
      </div>
      <div class="stats player-stats">
        <div class="stat player-session-count-stat">
          ${statLabel("player.sessions", "player.hint.sessions")}
          <div>${visibility.total === null ? "—" : formatNumber(visibility.total)}</div>
          ${renderVisibleSessionsContext(visibility)}
        </div>
        <div class="stat">
          ${statLabel("player.totalBuyIn", "player.hint.totalBuyIn")}
          <div>${formatNumber(player.total_buy_in)}</div>
        </div>
        <div class="stat">
          ${statLabel("player.totalCashOut", "player.hint.totalCashOut")}
          <div>${formatNumber(player.total_cash_out)}</div>
        </div>
        <div class="stat">
          ${statLabel("player.avgBuyInPerSession", "player.hint.avgBuyInPerSession")}
          <div>${formatNumber(roundMetric(player.avg_buy_in_per_session))}</div>
        </div>
      </div>
      ${renderCurrencyStats(player.money_by_currency || [])}
      ${financialVisibilityNoticeRequired(visibility) ? `
        <div class="player-stats-note">${escapeHtml(t("player.financialIncludesUnavailable"))}</div>
      ` : ""}
      ${sessions.length ? `
      <details class="disclosure player-sessions-disclosure">
        <summary>${escapeHtml(renderPlayerSessionsListTitle(visibility, sessions.length))}</summary>
        <div class="disclosure-body">
          ${renderPlayerSessionCards(sessions)}
          <div class="table-wrap player-history-table desktop-only">
            <table>
              <thead>
                <tr>
                  <th>${escapeHtml(t("table.session"))}</th>
                  <th>${escapeHtml(t("table.status"))}</th>
                  <th>${escapeHtml(t("table.buyIn"))} / ${escapeHtml(t("table.cashOut"))}</th>
                  <th>${escapeHtml(t("stats.resultMoney"))}</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        </div>
      </details>` : `
        <div class="empty-inline player-history-empty">
          ${escapeHtml(t(sessionHistoryMessageKey(visibility)))}
        </div>
      `}
    </div>
  `;

  wrap.querySelector("#player-period-select")?.addEventListener("click", async () => {
    const values = await openModal({
      title: t("player.selectPeriod"),
      confirmText: t("player.applyPeriod"),
      confirmClass: "rebuy-action",
      fields: [
        {
          name: "from",
          label: t("player.from"),
          type: "date",
          value: state.selectedPlayerFilters.from,
        },
        {
          name: "to",
          label: t("player.to"),
          type: "date",
          value: state.selectedPlayerFilters.to,
        },
      ],
    });
    if (!values) return;

    state.selectedPlayerFilters = {
      from: values.from || "",
      to: values.to || "",
    };
    await loadPlayerDetail(state.selectedPlayerId, {
      replace: true,
      preserveFilters: true,
    });
  });

  wrap.querySelector("#player-period-clear")?.addEventListener("click", async () => {
    state.selectedPlayerFilters = { from: "", to: "" };
    await loadPlayerDetail(state.selectedPlayerId, {
      replace: true,
      preserveFilters: true,
    });
  });

  bindOpenSessionRows(wrap);
  bindStatHelp(wrap);
}

function renderPlayerSessionCards(sessions) {
  if (!sessions.length) {
    return `<div class="mobile-only empty-inline">${escapeHtml(t("common.noSessions"))}</div>`;
  }

  return `
    <div class="mobile-only mobile-session-cards">
      ${sessions
        .map(
          (session) => `
            <div class="card-item mobile-player-session-card clickable-row" data-open-session="${escapeHtml(session.session_id)}" tabindex="0" role="button">
              <div class="card-header">
                <div>
                  <div class="card-title">${escapeHtml(formatDate(playedStartAt(session)))}</div>
                  <div class="row-meta">${escapeHtml(statusLabel(session.status))}</div>
                </div>
                <strong class="${profitTone(Number(session.profit_money))}">${escapeHtml(signedMoney(Number(session.profit_money), session.currency))}</strong>
              </div>
              <div class="card-meta">
                <div class="card-meta-item">
                  <span>${escapeHtml(t("table.buyIn"))}</span>
                  <strong>${formatNumber(session.buy_in_chips)}</strong>
                </div>
                <div class="card-meta-item">
                  <span>${escapeHtml(t("table.cashOut"))}</span>
                  <strong>${formatNumber(session.cash_out_chips)}</strong>
                </div>
                <div class="card-meta-item">
                  <span>${escapeHtml(t("table.profitChips"))}</span>
                  <strong>${formatNumber(session.profit_chips)}</strong>
                </div>
                <div class="card-meta-item">
                  <span>${escapeHtml(t("table.lastActivity"))}</span>
                  <strong>${escapeHtml(formatDate(session.last_activity_at))}</strong>
                </div>
              </div>
            </div>
          `,
        )
        .join("")}
    </div>
  `;
}

function renderPlayerRankBadge(rank) {
  if (!rank?.code || !rank?.label) {
    return "";
  }

  const localized = t(`rank.${rank.code}`);
  const label = rank.code === "captain_run" || localized === `rank.${rank.code}` ? rank.label : localized;
  return `<span class="player-rank player-rank-${escapeHtml(rank.code)}">${escapeHtml(label)}</span>`;
}

function renderPlayerHeaderAdminActions(player) {
  const actions = document.getElementById("player-header-admin-actions");
  if (!actions) return;

  actions.hidden = !state.adminMode || !player;
  actions.querySelector("#admin-rename-player-btn")?.replaceWith(
    actions.querySelector("#admin-rename-player-btn").cloneNode(true),
  );
  actions
    .querySelector("#admin-rename-player-btn")
    ?.addEventListener("click", async () => {
      await confirmAdminRenamePlayer(player);
    });
}

function renderPlayerAdminActions(player) {
  const actions = document.getElementById("player-admin-actions");
  if (!actions) return;

  actions.hidden = !state.adminMode || !player;
  actions.querySelector("#admin-delete-player-btn")?.replaceWith(
    actions.querySelector("#admin-delete-player-btn").cloneNode(true),
  );
  actions
    .querySelector("#admin-delete-player-btn")
    ?.addEventListener("click", async () => {
      await confirmAdminDeletePlayer(player);
    });
}

async function confirmAdminRenamePlayer(player) {
  if (!state.adminMode || !player?.player_id) return;

  const pName = getPlayerName(player);
  const values = await openModal({
    title: t("modal.renamePlayerTitle"),
    confirmText: t("admin.renamePlayer"),
    confirmClass: "rebuy-action",
    fields: [
      {
        name: "name",
        label: t("lobby.playerName"),
        type: "text",
        value: pName,
      },
    ],
  });
  if (!values) return;

  const name = (values.name || "").trim();
  if (!name) {
    showNotice(t("notice.enterPlayerName"), "error");
    return;
  }

  const res = await adminRenamePlayer(player.player_id, name);
  if (!res.ok) {
    showNotice(describeError(res, t("error.failedRenamePlayer")), "error");
    return;
  }

  await Promise.all([
    loadPlayerDetail(player.player_id, { replace: true, preserveFilters: true }),
    loadPlayersOverview(),
  ]);
  showNotice(t("notice.playerRenamed"), "success");
}

async function confirmAdminDeletePlayer(player) {
  if (!state.adminMode || !player?.player_id) return;

  const pName = getPlayerName(player);
  const confirmed = await openModal({
    title: t("modal.deletePlayerTitle"),
    description: t("modal.deletePlayerDescription", { name: pName }),
    confirmText: t("admin.deletePlayer"),
    confirmClass: "danger",
  });
  if (!confirmed) return;

  const res = await adminDeletePlayer(player.player_id);
  if (!res.ok) {
    showNotice(describeError(res, t("error.failedDeletePlayer")), "error");
    return;
  }

  state.selectedPlayerId = "";
  state.selectedPlayerDetail = null;
  await loadPlayersOverview();
  setScreen("lobby");
  pushRoute(routeToHome());
  showNotice(t("notice.playerDeleted"), "success");
}

function bindOpenPlayerButtons(container) {
  container.addEventListener("click", async (event) => {
    const row = event.target.closest("[data-open-player]");
    if (!row) return;
    if (event.target.closest("button")) return;
    const actions=row.querySelector(".session-player-open:not([hidden])");
    if(actions){actions.click();return;}
    const playerId = row.getAttribute("data-open-player");
    if (!playerId) return;
    await loadPlayerDetail(playerId);
  });
  container.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest("button")) return;
    const row = event.target.closest("[data-open-player]");
    if (!row) return;
    event.preventDefault();
    const playerId = row.getAttribute("data-open-player");
    if (!playerId) return;
    await loadPlayerDetail(playerId);
  });
}

function bindOpenSessionRows(container) {
  container.querySelectorAll("[data-open-session]").forEach((row) => {
    row.addEventListener("click", async () => {
      await openSessionFromRow(row);
    });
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

function sessionAccessOptions() {
  return { guestPlayerId: state.authUser ? "" : state.guestPlayerId };
}

function bindStatHelp(container) {
  container.querySelectorAll("[data-stat-help]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      await openModal({
        title: button.getAttribute("data-stat-title") || "",
        description: button.getAttribute("data-stat-help") || "",
        confirmText: t("common.close"),
        showCancel: false,
      });
    });
  });
}

function normalizePlayerDetail(raw) {
  if (!raw) return null;
  return {
    player: raw.player || raw.Player || null,
    sessions: raw.sessions || raw.Sessions || [],
    sessionVisibility: playerSessionVisibility(raw),
  };
}

function renderVisibleSessionsContext(visibility) {
  if (visibility.kind === "partial" || visibility.kind === "hidden") {
    return `<div class="stat-context">${escapeHtml(t("player.visibleSessions", { count: formatNumber(visibility.visible) }))}</div>`;
  }
  if (visibility.kind === "unavailable") {
    return `<div class="stat-context">${escapeHtml(t("player.sessionHistoryUnavailable"))}</div>`;
  }
  return "";
}

function renderPlayerSessionsListTitle(visibility, returnedCount) {
  const count = playerSessionListCount(visibility, returnedCount);
  if (count.total !== null) {
    return t("player.sessionsVisibleOfTotal", {
      visible: formatNumber(count.visible),
      total: formatNumber(count.total),
    });
  }
  return `${t("player.sessions")} (${formatNumber(count.visible)})`;
}

function renderCurrencyStats(stats) {
  const rubStats = stats.filter((stat) => (stat.currency || "RUB") === "RUB");
  if (!rubStats.length) {
    return "";
  }

  return `
    <div class="stats player-stats">
      ${rubStats.map(renderCurrencyStatCards).join("")}
    </div>
  `;
}

function renderCurrencyStatCards(stat) {
  const currency = stat.currency || "RUB";
  const symbol = currencySymbol(currency);
  const profit = Number(stat.profit_money) || 0;
  const avgProfit = Number(stat.avg_profit_per_session) || 0;
  const roi = Number(stat.roi_percent) || 0;

  return `
    <div class="stat currency-stat-heading">
      <div class="stat-label">${escapeHtml(currency)}</div>
      <div>${escapeHtml(symbol)}</div>
    </div>
    <div class="stat">
      ${statLabel("player.totalBuyInMoney", "player.hint.totalBuyInMoney")}
      <div>${formatMoney(stat.total_buy_in_money, currency)}</div>
    </div>
    <div class="stat">
      ${statLabel("player.totalCashOutMoney", "player.hint.totalCashOutMoney")}
      <div>${formatMoney(stat.total_cash_out_money, currency)}</div>
    </div>
    <div class="stat">
      ${statLabel("player.pnl", "player.hint.pnl")}
      <div class="${profitTone(profit)}">${formatMoney(profit, currency)}</div>
    </div>
    <div class="stat">
      ${statLabel("player.avgProfitPerSession", "player.hint.avgProfitPerSession")}
      <div class="${profitTone(avgProfit)}">${formatMoney(roundMetric(avgProfit), currency)}</div>
    </div>
    <div class="stat">
      ${statLabel("player.roi", "player.hint.roi")}
      <div class="${profitTone(roi)}">${formatPercent(roi)}</div>
    </div>
  `;
}

function statLabel(labelKey, hintKey) {
  const hint = t(hintKey);
  const label = t(labelKey);
  return `
    <div class="stat-label">
      <span>${escapeHtml(label)}</span>
      <button
        type="button"
        class="stat-help"
        title="${escapeHtml(hint)}"
        aria-label="${escapeHtml(hint)}"
        data-stat-title="${escapeHtml(label)}"
        data-stat-help="${escapeHtml(hint)}"
      >?</button>
    </div>
  `;
}

function formatPercent(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `${formatNumber(roundMetric(number))}%` : "-";
}

function roundMetric(value) {
  return Math.round(value * 100) / 100;
}

function recentPlayersCutoffDate() {
  const date = new Date();
  date.setMonth(date.getMonth() - 3);
  return date.toISOString().slice(0, 10);
}

function periodSummary() {
  const { from, to } = state.selectedPlayerFilters;
  if (!from && !to) return t("player.allTime");
  if (from && to) return `${t("player.from")}: ${from} · ${t("player.to")}: ${to}`;
  if (from) return `${t("player.from")}: ${from}`;
  return `${t("player.to")}: ${to}`;
}
