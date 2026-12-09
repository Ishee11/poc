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

  const res = await withLoading("#players-wrap", () =>
    getSessionPlayers(sessionId, sessionAccessOptions()));
  if (!res.ok) {
    console.error("loadPlayers failed:", res.text);
    return;
  }

  if (state.activeSessionId !== sessionId) return;
  state.players = (Array.isArray(res.body) ? res.body : []).sort(
    (a, b) => (Number(b.profit_money) || 0) - (Number(a.profit_money) || 0),
  );
  renderPlayers();
}

export async function loadPlayersOverview() {
  const recentFrom = recentPlayersCutoffDate();
  const [playersRes, statsRes, recentStatsRes] = await withLoading("#overview-players-wrap", () =>
    Promise.all([
      getPlayers({ limit: 1000 }),
      getPlayersStats({ limit: 1000 }),
      getPlayersStats({ limit: 1000, from: recentFrom }),
    ]));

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
          <strong class="overview-player-profit ${profitMoney >= 0 ? "profit-positive" : "profit-negative"}">${formatMoney(profitMoney, "RUB")}</strong>
        </div>
      `;
    })
    .join("");

  bindOpenPlayerButtons(wrap);
}

export async function openPlayersStats({ replace = false } = {}) {
  await loadPlayersStatsPage();
  setScreen("players-stats");
  if (replace) {
    replaceRoute(routeToPlayersStats());
  } else {
    pushRoute(routeToPlayersStats());
  }
}

export async function loadPlayersStatsPage() {
  const res = await getPlayersStats({ limit: 1000 });
  if (!res.ok) {
    console.error("loadPlayersStatsPage failed:", res.text);
    state.playersStatsRows = [];
    renderPlayersStatsPage();
    return;
  }

  state.playersStatsRows = Array.isArray(res.body) ? res.body : [];
  state.playersStatsRows.sort((a, b) => {
    const profitDiff = (Number(b.profit_money) || 0) - (Number(a.profit_money) || 0);
    if (profitDiff !== 0) return profitDiff;
    return (Number(b.sessions_count) || 0) - (Number(a.sessions_count) || 0);
  });
  renderPlayersStatsPage();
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

  wrap.className = "";
  wrap.innerHTML = `
    <div class="table-wrap players-stats-table desktop-only">
      <table>
        <thead>
          <tr>
            <th>${escapeHtml(t("table.player"))}</th>
            <th>${escapeHtml(t("common.sessions"))}</th>
            <th>${escapeHtml(t("playersStats.avgBuyInChips"))}</th>
            <th>${escapeHtml(t("playersStats.avgBuyInMoney"))}</th>
            <th>${escapeHtml(t("table.profitChips"))}</th>
            <th>${escapeHtml(t("table.profit"))}</th>
            <th>${escapeHtml(t("playersStats.positiveStreak"))}</th>
            <th>${escapeHtml(t("table.lastActivity"))}</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(renderPlayersStatsRow).join("")}
        </tbody>
      </table>
    </div>
    <div class="mobile-only mobile-session-cards">
      ${rows.map(renderPlayersStatsCard).join("")}
    </div>
  `;

  bindOpenPlayerButtons(wrap);
}

function renderPlayersStatsRow(player) {
  const id = player.player_id;
  const profitMoney = Number(player.profit_money) || 0;
  return `
    <tr class="clickable-row table-clickable-row" data-open-player="${escapeHtml(id)}" tabindex="0" role="button">
      <td>
        <div class="player-name-line">
          <span>${escapeHtml(player.player_name || id)}</span>
          ${renderPlayerRankBadge(player.rank)}
        </div>
      </td>
      <td>${formatNumber(player.sessions_count)}</td>
      <td>${formatNumber(roundMetric(avgBuyInChips(player)))}</td>
      <td>${formatMoney(roundMetric(avgBuyInMoney(player)), "RUB")}</td>
      <td>${formatNumber(player.profit_chips)}</td>
      <td class="${profitMoney >= 0 ? "profit-positive" : "profit-negative"}">${formatMoney(profitMoney, "RUB")}</td>
      <td>${formatNumber(player.positive_streak)}</td>
      <td>${escapeHtml(formatDate(player.last_activity_at))}</td>
    </tr>
  `;
}

function renderPlayersStatsCard(player) {
  const id = player.player_id;
  const profitMoney = Number(player.profit_money) || 0;
  return `
    <div class="card-item clickable-row" data-open-player="${escapeHtml(id)}" tabindex="0" role="button">
      <div class="card-header">
        <div>
          <div class="card-title player-name-line">
            <span>${escapeHtml(player.player_name || id)}</span>
            ${renderPlayerRankBadge(player.rank)}
          </div>
          <div class="row-meta">${escapeHtml(formatDate(player.last_activity_at))}</div>
        </div>
        <strong class="${profitMoney >= 0 ? "profit-positive" : "profit-negative"}">${formatMoney(profitMoney, "RUB")}</strong>
      </div>
      <div class="card-meta">
        <div class="card-meta-item">
          <span>${escapeHtml(t("common.sessions"))}</span>
          <strong>${formatNumber(player.sessions_count)}</strong>
        </div>
        <div class="card-meta-item">
          <span>${escapeHtml(t("playersStats.avgBuyInChips"))}</span>
          <strong>${formatNumber(roundMetric(avgBuyInChips(player)))}</strong>
        </div>
        <div class="card-meta-item">
          <span>${escapeHtml(t("playersStats.avgBuyInMoney"))}</span>
          <strong>${formatMoney(roundMetric(avgBuyInMoney(player)), "RUB")}</strong>
        </div>
        <div class="card-meta-item">
          <span>${escapeHtml(t("playersStats.positiveStreak"))}</span>
          <strong>${formatNumber(player.positive_streak)}</strong>
        </div>
      </div>
    </div>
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

export async function loadPlayerDetail(
  playerId,
  { replace = false, preserveFilters = false } = {},
) {
  if (!playerId) return;
  if (state.selectedPlayerId !== playerId && !preserveFilters) {
    state.selectedPlayerFilters = { from: "", to: "" };
  }

  const res = await getPlayerStats(playerId, {
    ...state.selectedPlayerFilters,
    guestPlayerId: sessionAccessOptions().guestPlayerId,
  });
  if (!res.ok) {
    console.error("loadPlayerDetail failed:", res.text);
    return;
  }

  state.selectedPlayerId = playerId;
  state.selectedPlayerDetail = res.body || null;
  renderPlayerDetail();
  setScreen("player");
  if (replace) {
    replaceRoute(routeToPlayer(playerId));
  } else {
    pushRoute(routeToPlayer(playerId));
  }
}

const renderedPlayerRows = new WeakMap();

export function renderPlayers() {
  const wrap = document.getElementById("players-wrap");
  if (!wrap) return;

  const canUseSessionActions = state.session?.status === "active" && canMutateCurrentSession();
  const sessionActionMode = state.sessionPlayerActionMode || "rebuy";

  if (!state.players.length) {
    const markup = `<div class="empty-inline">${escapeHtml(t("common.noPlayers"))}</div>`;
    if (renderedPlayerRows.get(wrap) !== markup) {
      wrap.innerHTML = markup;
      renderedPlayerRows.set(wrap, markup);
    }
    return;
  }

  const markup = state.players
    .map((player) => {
      const id = playerId(player);
      const name = getPlayerName(player);
      const profitMoney = Number(player.profit_money) || 0;
      const canShowRebuy = canUseSessionActions && sessionActionMode === "rebuy";
      const noChips = Number(state.session.totalChips) <= 0;
      const canShowCashOut = canUseSessionActions && sessionActionMode === "cash-out" && player.in_game && !noChips;
      const statusClass = player.in_game ? "player-status in-game" : "player-status settled";

      return `
        <div class="player-row clickable-row ${player.in_game ? "is-in-game" : "is-settled"}" data-open-player="${escapeHtml(id)}" tabindex="0" role="button">
          <div class="row-main">
            <div class="row-title player-name-line">
              <span>${escapeHtml(name)}</span>
              ${renderPlayerRankBadge(player.rank)}
            </div>
            <div class="inline-stats">
              <span>${escapeHtml(t("common.buyIn"))}: ${formatNumber(player.buy_in)}</span>
              <span>${escapeHtml(t("common.cashOut"))}: ${formatNumber(player.cash_out)}</span>
              <span class="${profitMoney >= 0 ? "profit-positive" : "profit-negative"}">${escapeHtml(t("common.profit"))}: ${formatMoney(profitMoney, state.session?.currency)}</span>
              <span class="${statusClass}">${player.in_game ? escapeHtml(t("common.inGame")) : escapeHtml(t("common.settled"))}</span>
            </div>
          </div>
          ${
            canShowRebuy
              ? `<button type="button" class="rebuy-action row-action" data-session-rebuy-player="${escapeHtml(id)}">${escapeHtml(t("session.buyIn"))}</button>`
              : ""
          }
          ${
            canShowCashOut
              ? `<button type="button" class="cash-out-action row-action" data-session-cash-out-player="${escapeHtml(id)}">${escapeHtml(t("session.cashOut"))}</button>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  if (renderedPlayerRows.get(wrap) === markup) return;
  wrap.innerHTML = markup;
  renderedPlayerRows.set(wrap, markup);
  bindOpenPlayerButtons(wrap);
}

function canMutateCurrentSession() {
	if (!state.authUiEnabled) return true;
	return Boolean(state.authUser && state.session?.canMutate);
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
          <td>${escapeHtml(formatDate(session.session_created_at))}</td>
          <td>${escapeHtml(statusLabel(session.status))}</td>
          <td>${formatNumber(session.buy_in_chips)}</td>
          <td>${formatNumber(session.cash_out_chips)}</td>
          <td>${formatNumber(session.profit_chips)}</td>
          <td>${formatNumber(session.profit_money)}</td>
          <td>${formatDate(session.last_activity_at)}</td>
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
        <button type="button" class="secondary" id="player-period-clear">${escapeHtml(t("player.allTime"))}</button>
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
          <div class="table-wrap desktop-only">
            <table>
              <thead>
                <tr>
                  <th>${escapeHtml(t("table.session"))}</th>
                  <th>${escapeHtml(t("table.status"))}</th>
                  <th>${escapeHtml(t("table.buyIn"))}</th>
                  <th>${escapeHtml(t("table.cashOut"))}</th>
                  <th>${escapeHtml(t("table.profitChips"))}</th>
                  <th>${escapeHtml(t("table.profit"))}</th>
                  <th>${escapeHtml(t("table.lastActivity"))}</th>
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
                  <div class="card-title">${escapeHtml(formatDate(session.session_created_at))}</div>
                  <div class="row-meta">${escapeHtml(statusLabel(session.status))}</div>
                </div>
                <strong class="${Number(session.profit_money) >= 0 ? "profit-positive" : "profit-negative"}">${formatMoney(session.profit_money, session.currency)}</strong>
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
    const playerId = row.getAttribute("data-open-player");
    if (!playerId) return;
    await loadPlayerDetail(playerId);
  });
  container.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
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
      <div class="${profit >= 0 ? "profit-positive" : "profit-negative"}">${formatMoney(profit, currency)}</div>
    </div>
    <div class="stat">
      ${statLabel("player.avgProfitPerSession", "player.hint.avgProfitPerSession")}
      <div class="${avgProfit >= 0 ? "profit-positive" : "profit-negative"}">${formatMoney(roundMetric(avgProfit), currency)}</div>
    </div>
    <div class="stat">
      ${statLabel("player.roi", "player.hint.roi")}
      <div class="${roi >= 0 ? "profit-positive" : "profit-negative"}">${formatPercent(roi)}</div>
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

function formatMoney(value, currency) {
  return `${formatNumber(value)} ${currencySymbol(currency)}`;
}

function currencySymbol(currency) {
  return "₽";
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
