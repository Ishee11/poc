import { playedStartAt, playedFinishAt, playedOperationAt } from "../game-time.js";
import { openConflictReview } from "../offline-conflicts.js";
import { rememberLocalGame } from "./lobby.js";
import { lifecycleCommand, newLocalSession, finishLocalSnapshot, acknowledgeLifecycle } from "../local-session-lifecycle.js";
import {
  buyIn,
  cashOut,
  closeExpenses,
  createPlayer,
  createExpense,
  adminDeleteSessionFinish,
  adminDeleteSession,
  adminUpdateSessionConfig,
  deleteExpense,
  finishSession,
  getCurrentUser,
  getExpenses,
  getSettlementTransfers,
  getSession,
  getSessionOperations,
  getSessionPlayers,
  getSessionLedger,
  getPlayers,
  reverseOperation,
  saveSettlementTransfers,
} from "../api.js";
import { operationLabel, statusLabel, t } from "../i18n.js";
import {
  cancelPendingOutboxCommand,
  listSessionProjectionCommands,
  readReverseTargetContext,
  readSessionSnapshot,
} from "../scoped-local-db.js";
import { scopedClient, currentScopeUsable, readViewCache, writeViewCache } from "../scoped-local-db.js";
import { canQueueOffline, gameWritesSupported, accountScope, hasOfflineGrant } from "../offline-identity.js";
import {
  ERROR_KINDS,
  createRequestId,
  serializeBuyInCommand,
  serializeCashOutCommand,
  serializeReverseOperationCommand,
} from "../network-contract.js";
import {
  applySessionSnapshot,
  hydrateCachedSession,
  refreshSessionSnapshotWithRebase,
  snapshotFromServerResults,
  snapshotFromState,
} from "../session-cache.js";
import {
  cancelPendingSessionCommandProjection,
  classifyReverseTarget,
  createPendingCommand,
  createPendingReverseCommand,
  createSingleFlightCommitter,
  commitProjectedSessionCommand,
  LocalProjectionError,
  projectReverseSessionCommand,
  reconcileSessionOperationAcknowledgement,
  REVERSE_TARGET_KINDS,
  SESSION_REPLAY_REQUEST_EVENT,
} from "../session-projection.js";
import { state } from "../state.js";
import { deriveSyncUIStatus, SYNC_UI_STATUSES } from "../sync-status.js";
import { shouldUseLocalFirstSessionWrites } from "../rollout.js";
import {
  describeError,
  currencySymbol,
  escapeHtml,
  formatDate,
  formatMoney,
  formatNumber,
  openModal,
  pushRoute,
  replaceRoute,
  routeToHome,
  routeToSession,
  routeToSessionResults,
  setScreen,
  showNotice,
  withLoading,
  playerId,
  playerName,
} from "../utils.js";
import { renderPlayers } from "./player.js";

const commitLocalSessionCommand = createSingleFlightCommitter(
  async ({ kind, sessionId, playerId, chips, requestId, playerName, newPlayer }) => {
    const serialized = kind === "buy_in"
      ? serializeBuyInCommand({ sessionId, playerId, chips, requestId })
      : serializeCashOutCommand({ sessionId, playerId, chips, requestId });
    const scope = accountScope();
    const client = scopedClient(scope);
    const currentSnapshot = await client.readSessionSnapshot(sessionId);
    const sequence = await client.nextSessionCommandSequence(sessionId);
    const createCommand = newPlayer ? lifecycleCommand("create_player", sessionId, sequence, { client_id: playerId, name: playerName }) : null;
    if (!currentSnapshot || state.activeSessionId !== sessionId || scope !== accountScope() || !canMutateCurrentSession()) {
      throw new Error("Current session snapshot is unavailable");
    }

    const createdAt = new Date().toISOString();
    const provisionalOperationId = `local-${serialized.requestId}`;
    const { projectionCommand, outboxCommand } = createPendingCommand({
      kind,
      sessionId,
      playerId,
      chips,
      requestId: serialized.requestId,
      sequence: sequence + (createCommand ? 1 : 0),
      createdAt,
      provisionalOperationId,
      payload: serialized.payload,
    });
    if (playerName && kind === "buy_in" && !currentSnapshot.players.some(p => (p.player_id || p.id) === playerId)) {
      currentSnapshot.players.push({ player_id: playerId, player_name: playerName, buy_in: 0, cash_out: 0, profit_money: 0, in_game: false });
    }
    return commitProjectedSessionCommand({
      snapshot: currentSnapshot,
      projectionCommand,
      outboxCommand,
      persist: (snapshot, command) => createCommand
        ? client.writeLocalSessionBatch(snapshot, [createCommand, command], currentSnapshot.local_revision)
        : client.writeProjectedSnapshotWithCommand(snapshot, command, undefined, currentSnapshot.local_revision),
      onCommitted: (nextSnapshot) => {
        if (state.activeSessionId !== sessionId || scope !== accountScope()) return;
        rememberLocalGame(nextSnapshot, scope);
        applySessionSnapshot(state, nextSnapshot, "cache", {
          refreshStatus: state.sessionRefreshStatus,
        });
        renderSessionSlice();
        void updateLocalPendingCounts();
      },
      requestReplay: () => {
        window.dispatchEvent(
          new CustomEvent(SESSION_REPLAY_REQUEST_EVENT, {
            detail: { sessionId, requestId: serialized.requestId },
          }),
        );
      },
    });
  },
);

const commitConfirmedReverse = createSingleFlightCommitter(
  async ({ sessionId, targetOperationId }) => {
    const scope = accountScope();
    const client = scopedClient(scope);
    const context = await client.readReverseTargetContext(sessionId);
    const classification = classifyReverseTarget(
      context.snapshot,
      context.commands,
      targetOperationId,
    );
    if (classification.kind !== REVERSE_TARGET_KINDS.SERVER_CONFIRMED) {
      throw new LocalProjectionError(
        "reverse_target_changed",
        "reverse target changed before commit",
      );
    }
    const serialized = serializeReverseOperationCommand({
      operationId: targetOperationId,
    });
    const sequence = await client.nextSessionCommandSequence(sessionId);
    const createdAt = new Date().toISOString();
    const { projectionCommand, outboxCommand } = createPendingReverseCommand({
      sessionId,
      targetOperationId,
      requestId: serialized.requestId,
      sequence,
      createdAt,
      provisionalOperationId: `local-${serialized.requestId}`,
      payload: serialized.payload,
    });
    const nextSnapshot = projectReverseSessionCommand(
      context.snapshot,
      projectionCommand,
    );
    if (scope !== accountScope() || !canMutateCurrentSession()) throw new Error("Audience changed");
    const written = await client.writeProjectedSnapshotWithReverseCommand(
      nextSnapshot,
      outboxCommand,
      context.snapshot.local_revision,
    );
    if (!written) {
      throw new LocalProjectionError(
        "reverse_target_changed",
        "reverse target changed before persistence",
      );
    }
    if (state.activeSessionId === sessionId && scope === accountScope()) {
      applySessionSnapshot(state, nextSnapshot, "cache", {
        refreshStatus: state.sessionRefreshStatus,
      });
      renderSessionSlice();
      rememberLocalGame(nextSnapshot, scope); void updateLocalPendingCounts();
    }
    window.dispatchEvent(
      new CustomEvent(SESSION_REPLAY_REQUEST_EVENT, {
        detail: { sessionId, requestId: serialized.requestId },
      }),
    );
    return nextSnapshot;
  },
);

export async function startLocalSession({ chipRate, bigBlind, currency }) {
  if (!currentScopeUsable() || !state.authUser || !canQueueOffline()) throw new Error("Offline identity unavailable");
  const scope = accountScope();
  const client = scopedClient(scope);
  const sessionId = createRequestId();
  const occurredAt = new Date().toISOString();
  const snapshot = newLocalSession({ sessionId, chipRate, bigBlind, currency, now: occurredAt });
  const command = lifecycleCommand("start_session", sessionId, 1, {
    client_id: sessionId, chip_rate: chipRate, big_blind: bigBlind, currency,
  }, undefined, occurredAt);
  await client.writeLocalSessionBatch(snapshot, [command], null);
  rememberLocalGame(snapshot, scope);
  if (scope !== accountScope()) return;
  await openSession(sessionId);
  window.dispatchEvent(new CustomEvent(SESSION_REPLAY_REQUEST_EVENT, { detail: { sessionId } }));
}
export async function openSession(sessionId, { replace = false, cacheOnly = false } = {}) {
  if (!sessionId) return false;
  const audience = sessionAudience(), requestedFrom = window.location.pathname;
  const stillOpening = () => state.activeSessionId === sessionId && audience === sessionAudience() &&
    window.location.pathname === requestedFrom;
  state.activeSessionId = sessionId;
  resetVisibleSessionState(sessionId);
  state.settlementEditing = false;
  state.expenseFormOpen = false;
  let cached = false;
  try {
    cached = await hydrateCachedSession({
      sessionId, state,
      readSnapshot: async (id) => {
        const snapshot = await readSessionSnapshot(id);
        return stillOpening() ? snapshot : null;
      },
      onHydrated: renderSessionSlice,
    });
  } catch (error) {
    console.warn("Cached session hydration unavailable", error);
  }
  if (!stillOpening()) return false;
  if (cached) {
    void updateLocalPendingCounts();
    showSessionRoute(sessionId, replace);
    if (!cacheOnly) void refreshSessionFromServer(sessionId);
    return true;
  }
  if (cacheOnly) return false;
  const result = await refreshSessionFromServer(sessionId);
  if (!stillOpening()) return false;
  if (result.status !== "fresh") {
    showNotice(t("error.failedLoadSession"), "error");
    return false;
  }
  showSessionRoute(sessionId, replace);
  return true;
}

// A second tab can enqueue, acknowledge or cancel while this table is open.
// Read the committed snapshot rather than replaying projections a second time.
export async function rehydrateOpenSession(scope, id, type) {
  const valid = () => currentScopeUsable() && accountScope() === scope && state.activeSessionId === id;
  if (!valid()) return;
  try {
    if (type !== "outbox_command_sending" && type !== "outbox_command_retry_scheduled") {
      const current = await scopedClient(scope).readSessionSnapshot(id);
      if (!valid()) return;
      if (current && current.local_revision > state.sessionLocalRevision) {
        applySessionSnapshot(state, current, "cache"); renderSessionSlice();
      } else if (!current && type === "session_snapshot_deleted") {
        resetVisibleSessionState(id); state.activeSessionId = ""; setScreen("lobby"); replaceRoute(routeToHome());
      }
    }
    await updateLocalPendingCounts();
  } catch (error) { console.warn("Could not read table update from another tab", error); }
}

async function updateLocalPendingCounts() {
  if (!currentScopeUsable()) return;
  const scope = accountScope();
  try {
    const counts = await scopedClient(scope).countPendingAndBlockedCommands();
    if (scope !== accountScope()) return;
    state.sessionPendingCount = counts.pending;
    state.sessionBlockedCount = counts.blocked;
    renderSessionSyncStatus();
  } catch {}
}
function resetVisibleSessionState(sessionId) {
  const archive = document.getElementById("historical-transfers");
  if (archive) archive.open = false;
  const archiveText = document.getElementById("historical-transfers-content");
  if (archiveText) archiveText.replaceChildren();
  state.session = null;
  state.operations = [];
  state.expenses = [];
  state.players = [];
  state.sessionDataSource = "none";
  state.sessionCachedAt = null;
  state.sessionRefreshStatus = "idle";
  state.sessionLocalRevision = 0;
  state.sessionExpensesCached = false;
  state.sessionSettlementsCached = false;
  delete state.settlementDrafts[sessionId];
}

let expenseFormSignature = "";

function expenseRosterSignature() {
  const members = state.players.map((player) => [playerId(player), playerName(player)]);
  return JSON.stringify([
    state.activeSessionId, state.session?.status, state.session?.currency,
    state.session?.expensesClosed, canMutateCurrentSession(), state.adminMode,
    members.sort(([left], [right]) => left.localeCompare(right)),
  ]);
}

function renderSessionSlice() {
  renderSession();
  renderPlayers();
  renderOperations();
  renderActionPlayerOptions();
  // A balance change cannot recreate a form someone is already editing.
  if (expenseFormSignature !== expenseRosterSignature()) renderExpenseForm();
  renderExpenses();
  if (!state.settlementEditing || !canMutateCurrentSession()) renderSettlement();
}

function showSessionRoute(sessionId, replace) {
  renderSessionSlice();
  setScreen("session");
  if (replace) {
    replaceRoute(routeToSession(sessionId));
  } else {
    pushRoute(routeToSession(sessionId));
  }
}

const tableRefreshes = new Map();
let compactLedgerAvailable = true;
// A delta digest deliberately excludes optional display metadata. Do not use a
// digest from a different version of the timestamp API.
let timestampLedgerBasis = "";
const recentLedgerOperations = 50;

function sessionAudience() {
  return accountScope();
}

async function operationWindowDigest(operations) {
  if (!operations.length || !globalThis.crypto?.subtle) return "";
  const data = operations.map((op) =>
    [op.id, op.type, op.player_id, op.chips, op.created_at, op.reference_id || ""].join("\0") + "\0"
  ).join("");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function refreshSessionFromServer(sessionId, prefetchedSessionResult = null, { ledger = false, confirmedOperationID = "" } = {}) {
  const audience = sessionAudience();
  const key = JSON.stringify([audience, sessionId]);
  if (tableRefreshes.has(key)) return tableRefreshes.get(key);
  let client = currentScopeUsable() && state.localRuntimeStatus !== "unavailable" ? scopedClient(audience) : null;
  const next = Promise.resolve().then(async () => {
    const isCurrentAudience = () => sessionAudience() === audience;
    if (state.activeSessionId !== sessionId || !isCurrentAudience()) return { status: "stale" };
    const timestampBasis = JSON.stringify([audience, sessionId, state.serverOfflineTimestampVersion]);
    const sameTimestampVersion = timestampBasis === timestampLedgerBasis;
    if (ledger && sameTimestampVersion && confirmedOperationID && state.sessionDataSource === "server" &&
        state.operations.some((op) => op.id === confirmedOperationID && op.sync_status !== "pending")) {
      return { status: "fresh" };
    }

    // While an outcome is unknown, refreshing from the server and projecting
    // again can temporarily count a committed-but-unacknowledged operation twice.
    let queued = [];
    if (client) {
      try { queued = await client.listSessionProjectionCommands(sessionId); }
      catch (error) {
        // Never replace a visible local projection if we cannot establish
        // whether its outbox is empty. A clean online-only view remains usable.
        if (state.sessionDataSource === "cache") return { status: "failed" };
        state.localRuntimeStatus = "unavailable"; client = null;
      }
    }
    if (queued.length) {
      state.sessionRefreshStatus = "pending";
      return { status: "pending" };
    }
    let lastAccessStatus = 0;
    const result = await refreshSessionSnapshotWithRebase({
      sessionId, state, isCurrentAudience,
      loadResults: async () => {
        const access = sessionAccessOptions();
        if (client && (await client.listSessionProjectionCommands(sessionId)).length) return {};
        if (compactLedgerAvailable) {
          const oldOperations = state.operations.slice(0, recentLedgerOperations);
          const base = ledger && sameTimestampVersion && state.sessionDataSource === "server" ? await operationWindowDigest(oldOperations) : "";
          const response = await getSessionLedger(sessionId, { ...access, base, count: oldOperations.length });
          // A JSON 404/403/401 can mean this table disappeared or access was
          // revoked. Only a genuinely missing endpoint enables legacy reads.
          if (response.status === 405 || (response.status === 404 && !response.body?.error &&
              /^404 page not found\s*$/i.test(response.text || ""))) {
            compactLedgerAvailable = false;
          } else if (!response.ok) {
            lastAccessStatus = response.status;
            return { sessionResult: response };
          } else {
            const reply = response.body;
            if (reply?.session?.session_id !== sessionId || !Array.isArray(reply.players) ||
                !Array.isArray(reply.operations) || (reply.base && (!base || reply.base !== base))) return {};
            const operations = reply.base ? [...reply.operations, ...oldOperations] : reply.operations;
            if (new Set(operations.map((op) => op.id)).size !== operations.length) return {};
            return { sessionResult: { ok: true, body: reply.session }, playersResult: { ok: true, body: reply.players },
              operationsResult: { ok: true, body: operations.slice(0, recentLedgerOperations) } };
          }
        }
        const [sessionResult, playersResult, operationsResult] = await Promise.all([
          prefetchedSessionResult || getSession(sessionId, access), getSessionPlayers(sessionId, access),
          getSessionOperations(sessionId, access),
        ]);
        lastAccessStatus = [sessionResult, playersResult, operationsResult].find(x => [401,403,404].includes(x?.status))?.status || sessionResult.status;
        // These are independent reads: useful for live viewing on old servers,
        // never a sufficient basis for a durable optimistic mutation.
        return { sessionResult, playersResult, operationsResult };
      },
      writeSnapshot: async (snapshot, revision) => {
        if (!client || !compactLedgerAvailable || state.localRuntimeStatus === "unavailable") return true;
        try {
          const written = await client.writeServerSnapshotIfRevision(snapshot, revision);
          if (!written) await rehydrateOpenSession(audience, sessionId, "revision_conflict");
          return written;
        } catch (error) {
          if (state.sessionDataSource === "cache") throw error;
          state.localRuntimeStatus = "unavailable";
          return true; // First online read still works if browser storage is full.
        }
      },
      transformSnapshot: (snapshot) => !compactLedgerAvailable ? { ...snapshot, session: { ...snapshot.session, onlineOnly:true } }
        : client ? { ...snapshot, local_revision: snapshot.local_revision + 1 } : snapshot,
      onApplied: (snapshot) => {
        timestampLedgerBasis = timestampBasis;
        // The authoritative ledger may be the first response carrying the
        // accepted start/finish time. Refresh the offline lobby record too.
        if (compactLedgerAvailable && client) rememberLocalGame(snapshot, audience);
        renderSessionSlice();
      },
    });
    if (result.status === "failed" && [401,403,404].includes(lastAccessStatus)) {
      if (client && !await client.deleteCleanSessionSnapshot(sessionId)) return { status: "pending" };
      if (isCurrentAudience() && state.activeSessionId === sessionId) {
        resetVisibleSessionState(sessionId); setScreen("lobby"); replaceRoute(routeToHome());
      }
    }
    return result;
  });
  const result = next.finally(() => {
    if (tableRefreshes.get(key) === result) tableRefreshes.delete(key);
  });
  tableRefreshes.set(key, result);
  return result;
}

export function refreshOpenSession(options) {
  if (!state.activeSessionId || !state.session) return Promise.resolve();
  return refreshSessionFromServer(state.activeSessionId, null, options);
}

function sessionAccessOptions() {
  return { guestPlayerId: state.authUser ? "" : state.guestPlayerId };
}

export async function reconcileReplayedSessionCommand(command, response, client = scopedClient(), scope = accountScope()) {
  const sessionId = command.session_id;
  const previousSnapshot = await client.readSessionSnapshot(sessionId);
  if (!previousSnapshot) throw new Error("Cached session snapshot is unavailable");
  const reconciledSnapshot = ["start_session", "create_player", "finish_session"].includes(command.kind)
    ? acknowledgeLifecycle(previousSnapshot, command, response)
    : { ...reconcileSessionOperationAcknowledgement(previousSnapshot, command, response.body),
        local_revision: previousSnapshot.local_revision + 1 };
  const reconciled = await client.reconcileOutboxCommand({
    requestId: command.request_id,
    sessionId,
    snapshot: reconciledSnapshot,
    expectedLocalRevision: previousSnapshot.local_revision,
    acknowledgement: response.body,
  });
  if (!reconciled) return false;
  rememberLocalGame(reconciledSnapshot, scope);

  if (state.activeSessionId === sessionId && scope === accountScope()) {
    applySessionSnapshot(state, reconciledSnapshot, "cache");
    renderSessionSlice();
  }
  return true;
}

export async function openSessionResults(sessionId, { replace = false, cacheOnly = false } = {}) {
  if (!sessionId) return;

  if (!await openSession(sessionId, { replace: true, cacheOnly })) return;
  setScreen("results");
  const brandTitle = document.querySelector(".app-brand h1");
  if (brandTitle) brandTitle.textContent = t("results.title");
  renderResultsSummary();
  if (replace) {
    replaceRoute(routeToSessionResults(sessionId));
  } else {
    pushRoute(routeToSessionResults(sessionId));
  }
}

export async function loadExpenses(sessionId) {
  if (!sessionId) return;

  const res = await withLoading("#expenses-wrap", () =>
    getExpenses(sessionId, sessionAccessOptions()));
  if (!res.ok) {
    console.error("loadExpenses failed:", res.text);
    return;
  }

  if (state.activeSessionId !== sessionId) return;
  state.expenses = Array.isArray(res.body) ? res.body : [];
  state.sessionExpensesCached = true;
  renderExpenses();
  renderSettlement();
}

async function loadSettlementTransfers(sessionId) {
  if (!sessionId) return;

  const res = await getSettlementTransfers(sessionId, sessionAccessOptions());
  if (!res.ok) {
    console.error("loadSettlementTransfers failed:", res.text);
    return;
  }

  if (state.activeSessionId !== sessionId) return;
  const transfers = Array.isArray(res.body)
    ? res.body.map(normalizeSettlementTransfer).filter(Boolean)
    : [];
  if (transfers.length) {
    state.settlementDrafts[sessionId] = { transfers };
  } else {
    delete state.settlementDrafts[sessionId];
  }
  state.sessionSettlementsCached = true;
  renderSettlement();
}

export async function loadOperations(sessionId) {
  if (!sessionId) return;

  const res = await withLoading("#operations-wrap", () =>
    getSessionOperations(sessionId, sessionAccessOptions()));
  if (!res.ok) {
    console.error("loadOperations failed:", res.text);
    return;
  }

  if (state.activeSessionId !== sessionId) return;
  state.operations = Array.isArray(res.body) ? res.body : [];
  renderOperations();
  renderPlayers();
}

export function renderSession() {
  const session = state.session;
  if (!session) return;

  const titleDate = document.getElementById("workspace-title-date");
  const titleTime = document.getElementById("workspace-title-time");
  const finishedDate = document.getElementById("workspace-finished-date");
  const finishedTime = document.getElementById("workspace-finished-time");
  const finishedRow = document.getElementById("workspace-finished-row");
  const chipRate = document.getElementById("stat-chip-rate");
  const chipRateCard = document.getElementById("stat-chip-rate-card");
  const bigBlind = document.getElementById("stat-big-blind");
  const bigBlindCard = document.getElementById("stat-big-blind-card");
  const buyIn = document.getElementById("stat-buy-in");
  const cashOut = document.getElementById("stat-cash-out");
  const totalChips = document.getElementById("stat-total-chips");
  const totalChipsCard = document.getElementById("stat-total-chips-card");
  const totalMoney = document.getElementById("stat-total-money");
  const moneyPanel = document.getElementById("session-money-panel");
  const status = document.getElementById("workspace-status");
  const finishButton = document.getElementById("finish-session-btn");
  const finishHint = document.getElementById("finish-session-hint");
  const adminDeletePanel = document.getElementById("session-delete-admin-panel");
  const resultsButton = document.getElementById("session-open-results-btn");
  const playerActions = document.getElementById("session-player-actions");
  const playerActionsHint = document.getElementById("session-player-actions-hint");
  const playerActionSwitch = document.querySelector(".session-action-switch");
  const finishActions = document.getElementById("session-finish-actions");
  const brandTitle = document.querySelector(".app-brand h1");
  const isActive = session.status === "active";
	const canMutate = canMutateCurrentSession();
  const onTable = Number(session.totalChips) || 0;

  if (titleDate) {
    titleDate.textContent = formatSessionDate(playedStartAt(session));
  }
  if (titleTime) {
    titleTime.textContent = formatSessionTime(playedStartAt(session));
  }
  if (brandTitle) {
    brandTitle.textContent = session.status === "finished"
      ? t("session.headerFinished")
      : t("session.headerActive");
  }
  const hasFinishedAt = session.status === "finished" && Boolean(playedFinishAt(session));
  if (finishedDate) {
    finishedDate.textContent = hasFinishedAt ? formatSessionDate(playedFinishAt(session)) : "";
  }
  if (finishedTime) {
    finishedTime.textContent = hasFinishedAt ? formatSessionTime(playedFinishAt(session)) : "";
  }
  if (finishedRow) {
    finishedRow.hidden = !hasFinishedAt;
  }
  const timeNote = document.getElementById("workspace-game-time-note");
  if (timeNote) timeNote.hidden = !(session.localStartPending || session.localFinishPending || session.startTimeUnverified || session.finishTimeUnverified);
  if (chipRate) {
    chipRate.textContent = t("session.chipRateValue", {
      currencySymbol: currencySymbol(session.currency),
      chips: formatNumber(session.chipRate),
    });
  }
  if (bigBlind) bigBlind.textContent = formatNumber(session.bigBlind);
  if (buyIn) buyIn.textContent = formatNumber(session.totalBuyIn);
  if (cashOut) cashOut.textContent = formatNumber(session.totalCashOut);
  if (totalChips) totalChips.textContent = formatNumber(session.totalChips);
  if (totalMoney) {
    totalMoney.textContent = formatMoney(totalMoneyIn(session), session.currency);
  }
  if (status) {
    status.innerHTML = `<span>${escapeHtml(session.localFinishPending ? t("notice.finishSavedLocally") : statusLabel(session.status))}</span>`;
    status.className = `session-status ${session.status}`;
  }
  const reopenBtn = document.getElementById("admin-reopen-session-btn");
  if (reopenBtn) {
    const isVisible = state.adminMode && session.status === "finished" && !session.localFinishPending;
    reopenBtn.hidden = !isVisible;
    reopenBtn.textContent = t("admin.deleteFinish");
  }
  if (totalChipsCard) {
    totalChipsCard.classList.add("on-table-emphasis");
    totalChipsCard.classList.toggle("on-table-warning", isActive && onTable > 0);
    totalChipsCard.classList.toggle("on-table-clear", isActive && onTable === 0);
  }
  [chipRateCard, bigBlindCard].forEach((card) => {
    if (!card) return;
    card.classList.toggle("admin-editable-stat", state.adminMode);
    card.setAttribute("tabindex", state.adminMode ? "0" : "-1");
    card.setAttribute("role", state.adminMode ? "button" : "presentation");
    card.setAttribute("title", state.adminMode ? t("admin.editSessionConfig") : "");
  });
  if (finishButton) finishButton.disabled = !isActive || !canMutate;
  if (finishActions) finishActions.hidden = !isActive || !canMutate;
  if (finishHint) {
    finishHint.hidden = true;
    finishHint.textContent = "";
  }
  if (playerActions) playerActions.hidden = !isActive || !canMutate;
  if (playerActionsHint) playerActionsHint.hidden = !isActive || !canMutate;
  if (playerActionSwitch) playerActionSwitch.hidden = !isActive || !canMutate;
	for (const id of ["session-read-only-hint", "results-read-only-hint"]) {
		const hint = document.getElementById(id);
		if (hint) hint.hidden = canMutate;
	}
  if (moneyPanel) moneyPanel.hidden = session.status !== "finished";
  if (adminDeletePanel) adminDeletePanel.hidden = !state.adminMode;
  if (resultsButton) resultsButton.hidden = !state.session;

  bindAdminSessionConfigEditor(chipRateCard);
  bindAdminSessionConfigEditor(bigBlindCard);
  renderSessionActionMode();
  renderResultsSummary();
  renderSessionSyncStatus();
}

export function renderSessionSyncStatus() {
  const indicator = document.getElementById("session-sync-status");
  const label = document.getElementById("session-sync-status-label");
  const detail = document.getElementById("session-sync-status-detail");
  const actionButton = document.getElementById("session-sync-status-action");
  if (!indicator || !label || !detail || !actionButton) return;

  const status = deriveSyncUIStatus({
    isOnline: navigator.onLine !== false && (state.apiReachable === true || state.sessionDataSource === "server") && state.sessionRefreshStatus !== "failed",
    localRuntimeStatus: state.localRuntimeStatus,
    replayStatus: state.sessionReplayStatus,
    pendingCount: state.sessionPendingCount,
    blockedCount: state.sessionBlockedCount,
  });
  const translationKeys = {
    [SYNC_UI_STATUSES.ONLINE_FRESH]: "sync.onlineFresh",
    [SYNC_UI_STATUSES.ONLINE_SYNCING]: "sync.onlineSyncing",
    [SYNC_UI_STATUSES.OFFLINE_CLEAN]: "sync.offlineClean",
    [SYNC_UI_STATUSES.OFFLINE_PENDING]: "sync.offlinePending",
    [SYNC_UI_STATUSES.RETRY_WAIT]: "sync.retryWait",
    [SYNC_UI_STATUSES.AUTHORIZATION_BLOCKED]: "sync.authorizationBlocked",
    [SYNC_UI_STATUSES.DOMAIN_BLOCKED]: "sync.domainBlocked",
    [SYNC_UI_STATUSES.LOCAL_STORAGE_UNAVAILABLE]: "sync.localStorageUnavailable",
  };
  indicator.dataset.syncStatus = status.kind;
  label.textContent = t(translationKeys[status.kind], { count: status.pendingCount });

  const action = status.kind === SYNC_UI_STATUSES.DOMAIN_BLOCKED ? "review" : status.action;
  actionButton.hidden = !action;
  actionButton.dataset.syncAction = action || "";
  actionButton.textContent = action === "review" ? t("sync.reviewConflict") : action === "retry"
    ? t("sync.retry")
    : status.action === "authenticate"
      ? t("sync.restoreAuth")
      : "";

  let detailText = "";
  if (status.kind === SYNC_UI_STATUSES.DOMAIN_BLOCKED && state.sessionReplayError) {
    const { code, message, details } = state.sessionReplayError;
    detailText = code
      ? describeError({ body: { error: code, details } }, t("sync.domainBlocked"))
      : message || t("sync.domainBlocked");
  }
  if (status.kind === SYNC_UI_STATUSES.DOMAIN_BLOCKED)
    detailText = [t("sync.unconfirmedTotals"), detailText].filter(Boolean).join(" ");
  detail.hidden = !detailText;
  detail.textContent = detailText;
}

export function renderOperations() {
  const wrap = document.getElementById("operations-wrap");
  const count = document.getElementById("session-operations-count");
  if (!wrap || !count) return;

  const showFinishOperation = state.session?.status === "finished";
  count.textContent = String(state.operations.length + (showFinishOperation ? 1 : 0));

  if (!state.operations.length && !showFinishOperation) {
    wrap.innerHTML = `<div class="empty-inline">${escapeHtml(t("common.noOperations"))}</div>`;
    return;
  }

  const reversedTargets = new Set(
    state.operations
      .filter((operation) => operation.type === "reversal" && operation.reference_id)
      .map((operation) => operation.reference_id),
  );

  const operationRows = state.operations
    .map((operation) => {
      const playerName = findPlayerName(operation.player_id);
      const syncStatus = operation.sync_status || "confirmed";
      const isPending = syncStatus === "pending";
      const reversible =
		canMutateCurrentSession() &&
        state.session?.status === "active" &&
        operation.type !== "reversal" &&
        !reversedTargets.has(operation.id);

      return `
        <div class="operation-row ${isPending ? "operation-pending" : ""}" data-sync-status="${escapeHtml(syncStatus)}">
          <div class="row-main">
            <div class="row-title">
              <span class="operation-type ${escapeHtml(operation.type)}">${escapeHtml(operationLabel(operation.type))}</span>
              ${escapeHtml(playerName)}
            </div>
            <div class="inline-stats">
              <span>${escapeHtml(t("session.chips"))}: ${formatNumber(operation.chips)}</span>
              <span>${escapeHtml(formatDate(playedOperationAt(operation)))}</span>
            </div>
            ${isPending ? `<span class="operation-sync-label">${escapeHtml(t("sync.pendingRow"))}</span>` : ""}
          </div>
          ${
            reversible
              ? `<button type="button" class="secondary" data-reverse-operation="${escapeHtml(operation.id)}">${escapeHtml(t("common.reverse"))}</button>`
              : '<span class="muted">-</span>'
          }
        </div>
      `;
    })
    .join("");

  const finishRow = showFinishOperation
    ? `
        <div class="operation-row">
          <div class="row-main">
            <div class="row-title">
              <span class="operation-type finish">${escapeHtml(operationLabel("finish"))}</span>
              ${escapeHtml(statusLabel("finished"))}
            </div>
            <div class="inline-stats">
              <span>${escapeHtml(t("common.status"))}: ${escapeHtml(statusLabel("finished"))}</span>
              <span>${playedFinishAt(state.session) ? escapeHtml(formatDate(playedFinishAt(state.session))) : "-"}</span>
            </div>
          </div>
          <span class="muted">-</span>
        </div>
      `
    : "";

  wrap.innerHTML = operationRows + finishRow;

  wrap.querySelectorAll("[data-reverse-operation]").forEach((button) => {
    button.addEventListener("click", async () => {
      const operationId = button.getAttribute("data-reverse-operation");
      if (!operationId) return;
      await confirmReverse(operationId);
    });
  });
}

export function renderActionPlayerOptions() {
  renderPlayerSelect(
    "cash-out-player-select",
    state.players.filter((player) => player.in_game),
  );
}

function renderSessionActionMode() {
  const noChips = Number(state.session.totalChips) <= 0;
  const cashOutBtn = document.getElementById("session-action-mode-cash-out");
  if (cashOutBtn) cashOutBtn.hidden = noChips;

  if (noChips && state.sessionPlayerActionMode === "cash-out") {
    state.sessionPlayerActionMode = "rebuy";
  }

  const mode = state.sessionPlayerActionMode || "rebuy";
  document.querySelectorAll("[data-session-action-mode]").forEach((button) => {
    const isActive = button.getAttribute("data-session-action-mode") === mode;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", isActive ? "true" : "false");
  });
}

export function renderExpenseForm() {
  const participantsWrap = document.getElementById("expense-participants-wrap");
  const payersWrap = document.getElementById("expense-payers-wrap");
  const panel = document.getElementById("session-expenses-panel");
  const form = document.getElementById("session-expense-form");
  const openFormButton = document.getElementById("open-expense-form-btn");
  const closeButton = document.getElementById("close-expenses-btn");
  const lockedHint = document.getElementById("session-expenses-locked-hint");
  const status = document.getElementById("session-expenses-status");
  if (!participantsWrap || !payersWrap) return;
  expenseFormSignature = expenseRosterSignature();

  const isActiveOrFinished = state.session?.status === "active" || state.session?.status === "finished";
  if (panel) panel.hidden = true; // Non-game expenses temporarily disabled.
  const expensesClosed = Boolean(state.session?.expensesClosed);
  const canEditExpenses = canMutateCurrentSession() && (!expensesClosed || state.adminMode);
  if (form) form.hidden = !canEditExpenses || !state.expenseFormOpen;
  if (openFormButton) openFormButton.hidden = !canEditExpenses || state.expenseFormOpen;
  if (closeButton) closeButton.hidden = true;
  if (lockedHint) lockedHint.hidden = canEditExpenses || !expensesClosed;
  if (status) {
    status.textContent = expensesClosed ? t("expenses.closed") : "";
    status.hidden = !expensesClosed;
  }

  const players = state.players || [];
  const amount = Number(document.getElementById("expense-amount")?.value);
  const selectedPayerIds = readSelectedExpensePayers(players);

  // When switching to custom mode, default to all players selected
  const initialParticipantIds =
    (state.expenseParticipantMode || "all") === "custom"
      ? players.map((player) => playerId(player)).filter(Boolean)
      : [];

  participantsWrap.innerHTML = renderExpenseParticipantControls(
    players,
    initialParticipantIds,
    amount,
  );
  payersWrap.innerHTML = renderExpensePayerControls(players, selectedPayerIds, amount);
  bindExpenseSplitInputs();
  updateExpenseParticipantShares();
}

function bindExpenseSplitInputs() {
  const amountInput = document.getElementById("expense-amount");
  if (amountInput) {
    amountInput.oninput = () => {
      updateExpenseParticipantShares();
      updateExpensePayerShares();
    };
  }

  document.querySelectorAll("[name='expense-participant']").forEach((input) => {
    input.addEventListener("change", updateExpenseParticipantShares);
  });
}

function renderExpenseParticipantControls(players, selectedParticipantIds, amount) {
  if (!players.length) {
    return `<div class="empty-inline">${escapeHtml(t("common.noPlayers"))}</div>`;
  }

  const mode = state.expenseParticipantMode || "all";
  const modeSwitch = `
    <div class="expense-participant-mode" role="group" aria-label="${escapeHtml(t("expenses.splitBetween"))}">
      <button type="button" data-expense-participant-mode="all" class="${mode === "all" ? "active" : ""}" aria-pressed="${mode === "all" ? "true" : "false"}">${escapeHtml(t("expenses.selectAll"))}</button>
      <button type="button" data-expense-participant-mode="custom" class="${mode === "custom" ? "active" : ""}" aria-pressed="${mode === "custom" ? "true" : "false"}">${escapeHtml(t("expenses.custom"))}</button>
    </div>
  `;

  if (mode !== "custom") {
    return modeSwitch;
  }

  const shares = calculateEqualShares(amount, selectedParticipantIds);
  const selectedSet = new Set(selectedParticipantIds);
  const participantRows = players
    .map((player) => {
      const id = playerId(player);
      const name = playerName(player);
      const isChecked = selectedSet.has(id);
      return `
        <label class="expense-check">
          <span class="expense-check-main">
            <input type="checkbox" name="expense-participant" value="${escapeHtml(id)}" ${isChecked ? "checked" : ""} />
            <span>${escapeHtml(name)}</span>
          </span>
          <strong data-expense-share="${escapeHtml(id)}">${formatMoney(shares.get(id) || 0, state.session?.currency)}</strong>
        </label>
      `;
    })
    .join("");

  return `
    ${modeSwitch}
    <div class="expense-section-actions expense-participant-actions">
      <button type="button" class="secondary" id="expense-select-all-btn" data-i18n="expenses.selectAllDetailed">${escapeHtml(t("expenses.selectAllDetailed"))}</button>
      <button type="button" class="secondary" id="expense-clear-all-btn" data-i18n="expenses.clearAllDetailed">${escapeHtml(t("expenses.clearAllDetailed"))}</button>
    </div>
    <div class="expense-participant-list">
      ${participantRows}
    </div>
  `;
}

function renderExpensePayerControls(players, selectedPayerIds, amount) {
  if (!players.length) {
    return `<div class="empty-inline">${escapeHtml(t("common.noPlayers"))}</div>`;
  }

  const mode = state.expensePayerMode || "even";
  const modeSwitch = `
    <div class="expense-payer-mode" role="group" aria-label="${escapeHtml(t("expenses.paidBy"))}">
      <button type="button" data-expense-payer-mode="even" class="${mode === "even" ? "active" : ""}" aria-pressed="${mode === "even" ? "true" : "false"}">${escapeHtml(t("expenses.splitEven"))}</button>
      <button type="button" data-expense-payer-mode="custom" class="${mode === "custom" ? "active" : ""}" aria-pressed="${mode === "custom" ? "true" : "false"}">${escapeHtml(t("expenses.custom"))}</button>
    </div>
  `;

  if (mode === "custom") {
    return `
      ${modeSwitch}
      <div class="expense-payer-custom-grid">
        ${players
          .map((player) => {
            const id = playerId(player);
            const name = playerName(player);
            return `
              <label class="expense-payer-row">
                <span>${escapeHtml(name)}</span>
                <input type="number" min="0" data-expense-payer="${escapeHtml(id)}" placeholder="0" />
              </label>
            `;
          })
          .join("")}
      </div>
    `;
  }

  const effectiveSelectedIds = selectedPayerIds;
  const selectedSet = new Set(effectiveSelectedIds);
  const rows = [...effectiveSelectedIds, ""]
    .slice(0, players.length)
    .map((selectedId) => renderExpensePayerSelectRow(players, selectedId, selectedSet, amount))
    .join("");

  return `
    ${modeSwitch}
    <div class="expense-payer-select-list">
      ${rows}
    </div>
  `;
}

function renderExpensePayerSelectRow(players, selectedId, selectedSet, amount) {
  const selectedIds = Array.from(selectedSet).filter(Boolean);
  const shares = calculateEqualShares(Number(amount), selectedIds);
  const options = [
    `<option value="">${escapeHtml(t("session.selectPlayer"))}</option>`,
    ...players
      .filter((player) => {
        const id = playerId(player);
        return id === selectedId || !selectedSet.has(id);
      })
      .map((player) => {
        const id = playerId(player);
        const name = playerName(player);
        return `<option value="${escapeHtml(id)}" ${id === selectedId ? "selected" : ""}>${escapeHtml(name)}</option>`;
      }),
  ].join("");

  return `
    <label class="expense-payer-select-row">
      <select class="expense-payer-select" data-expense-payer-select>
        ${options}
      </select>
      <strong data-expense-payer-share="${escapeHtml(selectedId)}">${selectedId ? formatMoney(shares.get(selectedId) || 0, state.session?.currency) : formatMoney(0, state.session?.currency)}</strong>
    </label>
  `;
}

function readSelectedExpensePayers(players) {
  const playerIds = new Set(players.map((player) => playerId(player)));
  const selected = Array.from(document.querySelectorAll("[data-expense-payer-select]"))
    .map((select) => select.value)
    .filter((id, index, ids) => id && playerIds.has(id) && ids.indexOf(id) === index);
  return selected;
}

function calculateEqualShares(amount, participants) {
  if (!Number.isFinite(amount) || amount <= 0 || participants.length === 0) {
    return new Map();
  }

  const baseShare = Math.floor(amount / participants.length);
  let remainder = amount - baseShare * participants.length;
  const shares = new Map();
  for (const playerId of participants) {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    shares.set(playerId, baseShare + extra);
  }
  return shares;
}

function selectedExpenseParticipants() {
  const participantInputs = Array.from(document.querySelectorAll("[name='expense-participant']"));
  if (participantInputs.length > 0) {
    return participantInputs.filter((input) => input.checked).map((input) => input.value).filter(Boolean);
  }

  return (state.players || []).map((player) => playerId(player)).filter(Boolean);
}

function setExpenseParticipantsChecked(checked) {
  document.querySelectorAll("[name='expense-participant']").forEach((input) => {
    input.checked = checked;
  });
  updateExpenseParticipantShares();
}

function updateExpenseParticipantShares() {
  const amount = Number(document.getElementById("expense-amount")?.value);
  const shares = calculateEqualShares(amount, selectedExpenseParticipants());

  document.querySelectorAll("[data-expense-share]").forEach((element) => {
    const playerId = element.getAttribute("data-expense-share");
    element.textContent = formatMoney(shares.get(playerId) || 0, state.session?.currency);
  });
}

function updateExpensePayerShares() {
  const amount = Number(document.getElementById("expense-amount")?.value);
  const payerIds = Array.from(document.querySelectorAll("[data-expense-payer-select]"))
    .map((select) => select.value)
    .filter((id, index, ids) => id && ids.indexOf(id) === index);
  const shares = calculateEqualShares(amount, payerIds);

  document.querySelectorAll("[data-expense-payer-share]").forEach((element) => {
    const playerId = element.getAttribute("data-expense-payer-share");
    element.textContent = formatMoney(shares.get(playerId) || 0, state.session?.currency);
  });
}

function fillEqualExpensePayments() {
  const amount = Number(document.getElementById("expense-amount")?.value);
  const shares = calculateEqualShares(amount, selectedExpenseParticipants());

  if (!shares.size) {
    showNotice(t("notice.invalidExpense"), "error");
    return;
  }

  document.querySelectorAll("[data-expense-payer]").forEach((input) => {
    const playerId = input.getAttribute("data-expense-payer");
    const share = shares.get(playerId) || 0;
    input.value = share > 0 ? String(share) : "";
  });
}

function collectExpensePayments(amount) {
  if ((state.expensePayerMode || "even") === "custom") {
    return Array.from(document.querySelectorAll("[data-expense-payer]"))
      .map((input) => ({
        player_id: input.getAttribute("data-expense-payer"),
        amount: Number(input.value),
      }))
      .filter((payment) => payment.player_id && Number.isFinite(payment.amount) && payment.amount > 0);
  }

  const payerIds = Array.from(document.querySelectorAll("[data-expense-payer-select]"))
    .map((select) => select.value)
    .filter((id, index, ids) => id && ids.indexOf(id) === index);
  return Array.from(calculateEqualShares(amount, payerIds).entries()).map(([player_id, paymentAmount]) => ({
    player_id,
    amount: paymentAmount,
  }));
}

export function renderExpenses() {
  const wrap = document.getElementById("expenses-wrap");
  const count = document.getElementById("session-expenses-count");
  if (!wrap || !count) return;

  count.textContent = String(state.expenses.length);
  if (!state.expenses.length) {
    wrap.innerHTML = `<div class="empty-inline">${escapeHtml(t("expenses.empty"))}</div>`;
    return;
  }

  const canEditExpenses = canMutateCurrentSession() && (!state.session?.expensesClosed || state.adminMode);
  wrap.innerHTML = state.expenses
    .map((expense) => {
      const participants = (expense.participants || []).map(findPlayerName).join(", ");
      const payments = (expense.payments || [])
        .map((payment) => `${findPlayerName(payment.player_id)}: ${formatMoney(payment.amount, state.session?.currency)}`)
        .join(", ");
      return `
        <div class="operation-row expense-row">
          <div class="row-main">
            <div class="row-title">${escapeHtml(expense.title)}</div>
            <div class="inline-stats">
              <span>${escapeHtml(t("expenses.amount"))}: ${formatMoney(expense.amount, state.session?.currency)}</span>
              <span>${escapeHtml(t("expenses.splitBetween"))}: ${escapeHtml(participants || "-")}</span>
              <span>${escapeHtml(t("expenses.paidBy"))}: ${escapeHtml(payments || "-")}</span>
            </div>
          </div>
          ${
            canEditExpenses
              ? `<button type="button" class="secondary" data-delete-expense="${escapeHtml(expense.id)}">${escapeHtml(t("common.delete"))}</button>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  wrap.querySelectorAll("[data-delete-expense]").forEach((button) => {
    button.addEventListener("click", async () => {
      const expenseId = button.getAttribute("data-delete-expense");
      if (!expenseId) return;
      await confirmDeleteExpense(expenseId);
    });
  });
}

export function renderSettlement() {
  const wrap = document.getElementById("settlement-wrap");
  if (!wrap) return;

  const balances = settlementBalances();
  const autoTransfers = settlementTransfers(balances);
  const manualTransfers = [];
  const hasAdjustments = manualTransfers.length > 0;
	const canMutate = false; // Editing combined settlements is disabled for now.
  const isEditing = false;
  const adjustedBalances = hasAdjustments ? balancesAfterSettlementTransfers(balances, manualTransfers) : balances;
  const remainingTransfers = hasAdjustments ? settlementTransfers(adjustedBalances) : autoTransfers;
  const balanceRows = Array.from(balances.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([playerId, amount]) => `
      <div class="settlement-balance-row">
        <span>${escapeHtml(findPlayerName(playerId))}</span>
        <strong class="${amount >= 0 ? "profit-positive" : "profit-negative"}">${formatMoney(amount, state.session?.currency)}</strong>
      </div>
    `)
    .join("");

  const transferRows = renderAutoSettlementTransfers(remainingTransfers);
  const fixedTransferRows = isEditing
    ? renderManualSettlementTransfers(manualTransfers)
    : renderAutoSettlementTransfers(manualTransfers);
  const addTransferRow = isEditing ? renderManualSettlementAddRow() : "";

  wrap.innerHTML = `
    <div class="settlement-grid">
      <div>
        <h4>${escapeHtml(t("settlement.balances"))}</h4>
        ${balanceRows || `<div class="empty-inline">${escapeHtml(t("common.noData"))}</div>`}
      </div>
      <div>
        <div class="settlement-heading-row">
          <h4>${escapeHtml(t("settlement.transfers"))}</h4>
          <span class="settlement-mode-pill" title="${escapeHtml(t(hasAdjustments ? "settlement.adjustedMode" : "settlement.autoMode"))}">
            ${
              hasAdjustments
                ? escapeHtml(t("settlement.adjustedMode"))
                : `<img src="/static/svg/12-users-outline-gold.svg" alt="" aria-hidden="true" /><span>${escapeHtml(t("settlement.autoMode"))}</span>`
            }
          </span>
        </div>
        ${
          isEditing || hasAdjustments
            ? `
              <div class="settlement-subtitle">${escapeHtml(t("settlement.fixedTransfers"))}</div>
              ${fixedTransferRows || `<div class="empty-inline">${escapeHtml(t("settlement.noFixedTransfers"))}</div>`}
              ${addTransferRow}
              <div class="settlement-subtitle settlement-remaining-title">${escapeHtml(t("settlement.remainingTransfers"))}</div>
            `
            : ""
        }
        ${transferRows || `<div class="empty-inline">${escapeHtml(t("settlement.noTransfers"))}</div>`}
        <div class="actions settlement-actions" ${canMutate ? "" : "hidden"}>
          ${
            isEditing
              ? `
                <button type="button" class="secondary" id="settlement-done-btn">${escapeHtml(t("settlement.done"))}</button>
                <button type="button" class="secondary" id="settlement-reset-auto-btn">${escapeHtml(t("settlement.resetAuto"))}</button>
              `
              : `<button type="button" class="secondary" id="settlement-edit-btn">${escapeHtml(t("settlement.edit"))}</button>`
          }
        </div>
        ${isEditing ? `<div class="hint">${escapeHtml(t("settlement.manualHint"))}</div>` : ""}
      </div>
    </div>
  `;

  bindManualSettlementControls();
}

function renderResultsSummary() {
  const pending = document.getElementById("results-pending-finish");
  if (pending) pending.hidden = !state.session?.localFinishPending;
  const chips = document.getElementById("results-total-chips");
  const buyIn = document.getElementById("results-total-buy-in");
  const cashOut = document.getElementById("results-total-cash-out");
  if (!chips && !buyIn && !cashOut) return;

  if (chips) chips.textContent = formatNumber(state.session?.totalChips);
  if (buyIn) buyIn.textContent = formatNumber(state.session?.totalBuyIn);
  if (cashOut) cashOut.textContent = formatNumber(state.session?.totalCashOut);
}

async function persistSettlementDraft() {
	if (!canMutateCurrentSession()) return;
  const sessionId = state.activeSessionId;
  if (!sessionId) return;

  const draft = currentSettlementDraft();
  const transfers = draft?.transfers || [];
  const res = await saveSettlementTransfers(sessionId, transfers);
  if (!res.ok) {
    showNotice(describeError(res, t("error.failedSaveSettlementTransfers")), "error");
    return;
  }

  const saved = Array.isArray(res.body)
    ? res.body.map(normalizeSettlementTransfer).filter(Boolean)
    : [];
  if (draft || saved.length) {
    state.settlementDrafts[sessionId] = { transfers: saved };
  }
}

function currentSettlementDraft() {
  return state.activeSessionId ? state.settlementDrafts[state.activeSessionId] : null;
}

function normalizeSettlementTransfer(transfer) {
  const from = String(transfer?.from || "");
  const to = String(transfer?.to || "");
  const amount = Number(transfer?.amount);
  const id = String(transfer?.id || `settlement-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  if (!from || !to || !Number.isFinite(amount) || amount <= 0) return null;
  return { id, from, to, amount };
}

async function setSettlementDraft(transfers) {
  if (!state.activeSessionId) return;
  state.settlementDrafts[state.activeSessionId] = {
    transfers: transfers.map(normalizeSettlementTransfer).filter(Boolean),
  };
  await persistSettlementDraft();
}

function renderAutoSettlementTransfers(transfers) {
  return transfers
    .map((transfer) => `
      <div class="operation-row settlement-transfer-row">
        <div class="row-main">
          <div class="row-title">${escapeHtml(findPlayerName(transfer.from))} -> ${escapeHtml(findPlayerName(transfer.to))}</div>
          <div class="inline-stats">
            <span>${formatMoney(transfer.amount, state.session?.currency)}</span>
          </div>
        </div>
      </div>
    `)
    .join("");
}

function renderManualSettlementTransfers(transfers) {
  return transfers
    .map((transfer) => `
      <div class="settlement-manual-row" data-settlement-transfer="${escapeHtml(transfer.id)}">
        <select data-settlement-field="from" aria-label="${escapeHtml(t("settlement.from"))}">
          ${renderSettlementPlayerOptions(transfer.from)}
        </select>
        <select data-settlement-field="to" aria-label="${escapeHtml(t("settlement.to"))}">
          ${renderSettlementPlayerOptions(transfer.to)}
        </select>
        <input type="number" min="0" step="1" data-settlement-field="amount" value="${escapeHtml(String(transfer.amount))}" aria-label="${escapeHtml(t("settlement.amount"))}" />
        <button type="button" class="secondary settlement-remove-btn" data-delete-settlement-transfer="${escapeHtml(transfer.id)}" aria-label="${escapeHtml(t("settlement.removeTransfer"))}">&times;</button>
      </div>
    `)
    .join("");
}

function renderManualSettlementAddRow() {
  return `
    <div class="settlement-manual-row settlement-add-row">
      <select id="settlement-add-from" aria-label="${escapeHtml(t("settlement.from"))}">
        ${renderSettlementPlayerOptions("")}
      </select>
      <select id="settlement-add-to" aria-label="${escapeHtml(t("settlement.to"))}">
        ${renderSettlementPlayerOptions("")}
      </select>
      <input type="number" min="0" step="1" id="settlement-add-amount" placeholder="${escapeHtml(t("settlement.amount"))}" aria-label="${escapeHtml(t("settlement.amount"))}" />
      <button type="button" id="settlement-add-transfer-btn">${escapeHtml(t("settlement.addTransfer"))}</button>
    </div>
  `;
}

function renderSettlementPlayerOptions(selectedId) {
  const options = [`<option value="">${escapeHtml(t("session.selectPlayer"))}</option>`];
  for (const player of state.players || []) {
    const id = playerId(player);
    const name = playerName(player);
    options.push(
      `<option value="${escapeHtml(id)}" ${id === selectedId ? "selected" : ""}>${escapeHtml(name)}</option>`,
    );
  }
  return options.join("");
}

function bindManualSettlementControls() {
  document.querySelectorAll("[data-settlement-transfer] [data-settlement-field]").forEach((control) => {
    control.addEventListener("change", async () => {
      await updateManualSettlementTransfer(control);
    });
  });
}

async function updateManualSettlementTransfer(control) {
  const row = control.closest("[data-settlement-transfer]");
  const transferId = row?.getAttribute("data-settlement-transfer");
  const field = control.getAttribute("data-settlement-field");
  const draft = currentSettlementDraft();
  if (!row || !transferId || !field || !draft) return;

  const transfer = draft.transfers.find((item) => item.id === transferId);
  if (!transfer) return;

  const nextTransfer = { ...transfer };
  if (field === "amount") {
    const amount = Number(control.value);
    if (!Number.isFinite(amount) || amount <= 0) {
      renderSettlement();
      return;
    }
    nextTransfer.amount = amount;
  } else if (field === "from" || field === "to") {
    nextTransfer[field] = control.value;
  }

  if (!nextTransfer.from || !nextTransfer.to || nextTransfer.from === nextTransfer.to) {
    renderSettlement();
    return;
  }

  draft.transfers = draft.transfers
    .map((item) => (item.id === transferId ? nextTransfer : item))
    .map(normalizeSettlementTransfer)
    .filter(Boolean);
  await persistSettlementDraft();
  renderSettlement();
}

async function enableManualSettlement() {
  state.settlementEditing = true;
  if (!currentSettlementDraft()) {
    await setSettlementDraft([]);
  }
  renderSettlement();
}

function closeManualSettlement() {
  state.settlementEditing = false;
  renderSettlement();
}

window.addEventListener("beforeunload", (event) => {
  if (state.settlementEditing) {
    event.preventDefault();
    event.returnValue = "";
  }
});

async function resetSettlementToAuto() {
  if (!state.activeSessionId) return;
  delete state.settlementDrafts[state.activeSessionId];
  await persistSettlementDraft();
  state.settlementEditing = false;
  renderSettlement();
}

async function addManualSettlementTransfer() {
  const from = document.getElementById("settlement-add-from")?.value || "";
  const to = document.getElementById("settlement-add-to")?.value || "";
  const amount = Number(document.getElementById("settlement-add-amount")?.value);
  const transfer = normalizeSettlementTransfer({ from, to, amount });
  if (!transfer || from === to) return;

  const draft = currentSettlementDraft() || { transfers: [] };
  draft.transfers = [...draft.transfers, transfer];
  state.settlementDrafts[state.activeSessionId] = draft;
  await persistSettlementDraft();
  renderSettlement();
}

async function deleteManualSettlementTransfer(transferId) {
  const draft = currentSettlementDraft();
  if (!draft) return;
  draft.transfers = draft.transfers.filter((transfer) => transfer.id !== transferId);
  await persistSettlementDraft();
  renderSettlement();
}

function renderPlayerSelect(selectId, players) {
  const select = document.getElementById(selectId);
  if (!select) return;

  const current = select.value;
  const options = [
    `<option value="">${escapeHtml(t("session.selectPlayer"))}</option>`,
    ...players.map((player) => {
      const id = playerId(player);
      const name = playerName(player);
      return `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`;
    }),
  ];

  select.innerHTML = options.join("");
  const exists = players.some((player) => {
    const id = playerId(player);
    return id === current;
  });
  if (exists) {
    select.value = current;
  } else if (players.length === 1) {
    select.value = players[0].player_id || players[0].id || "";
  } else {
    select.value = "";
  }
}

export function initSessionActions() {
  const archive = document.getElementById("historical-transfers");
  const archiveText = document.getElementById("historical-transfers-content");
  archive?.addEventListener("toggle", async () => {
    if (!archive.open || !archiveText) return;
    const scope = accountScope(), sessionId = state.activeSessionId;
    if (!sessionId) return;
    archiveText.textContent = t("settlement.archiveLoading");
    const result = await getSettlementTransfers(sessionId, sessionAccessOptions());
    if (!archive.open || sessionId !== state.activeSessionId || scope !== accountScope()) return;
    if (result.ok && Array.isArray(result.body)) {
      const rows = result.body.map(normalizeSettlementTransfer).filter(Boolean);
      archiveText.innerHTML = rows.length ? renderAutoSettlementTransfers(rows) : escapeHtml(t("settlement.archiveEmpty"));
    } else {
      archiveText.textContent = t("settlement.archiveUnavailable");
    }
  });
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button) return;

    if (button.id === "session-sync-status-action") {
      const action = button.dataset.syncAction;
      if (action === "review") {
        if (!currentScopeUsable()) return;
        const scope = accountScope(), client = scopedClient(scope);
        const diagnostic = await client.readReplayDiagnostics();
        const sessionId = diagnostic?.sessionId;
        if (!sessionId || !currentScopeUsable() || scope !== accountScope()) return;
        if (state.activeSessionId !== sessionId && !(await openSession(sessionId))) return;
        const isCurrent = () => currentScopeUsable() && scope === accountScope() && state.activeSessionId === sessionId;
        if (!isCurrent()) return;
        try {
          await openConflictReview({ sessionId, client, isCurrent,
            loadLedger: () => getSessionLedger(sessionId, sessionAccessOptions()),
            onResolved: async ({snapshot}) => {
              if (!isCurrent()) return;
              rememberLocalGame(snapshot, scope);
              await rehydrateOpenSession(scope, sessionId, "reviewed_conflict_resolved");
              window.dispatchEvent(new CustomEvent(SESSION_REPLAY_REQUEST_EVENT, { detail: { sessionId } }));
            }
          });
        } catch (error) { console.warn("Conflict review unavailable", error); showNotice(t("sync.reviewUnavailable"), "error"); }
      } else if (action === "retry") {
        window.dispatchEvent(
          new CustomEvent(SESSION_REPLAY_REQUEST_EVENT, {
            detail: { allowEarlyRetry: true },
          }),
        );
      } else if (action === "authenticate") {
        document.getElementById("header-account-btn")?.click();
      }
      return;
    }

		if (isSessionMutationControl(button) && !canMutateCurrentSession()) {
			showNotice(t("session.readOnly"), "info");
			return;
		}

    const rebuyPlayerId = button.getAttribute("data-session-rebuy-player");
    if (rebuyPlayerId) {
      await withBusyButton(button, () => confirmPlayerRebuy(rebuyPlayerId));
      return;
    }
    const cashOutPlayerId = button.getAttribute("data-session-cash-out-player");
    if (cashOutPlayerId) {
      await withBusyButton(button, () => confirmPlayerCashOut(cashOutPlayerId));
      return;
    }
    const sessionActionMode = button.getAttribute("data-session-action-mode");
    if (sessionActionMode) {
      state.sessionPlayerActionMode = sessionActionMode;
      renderSessionActionMode();
      renderPlayers();
      return;
    }
    const expensePayerMode = button.getAttribute("data-expense-payer-mode");
    if (expensePayerMode) {
      state.expensePayerMode = expensePayerMode;
      renderExpenseForm();
      return;
    }
    const expenseParticipantMode = button.getAttribute("data-expense-participant-mode");
    if (expenseParticipantMode) {
      state.expenseParticipantMode = expenseParticipantMode;
      renderExpenseForm();
      return;
    }

    const deleteSettlementTransferId = button.getAttribute("data-delete-settlement-transfer");
    if (deleteSettlementTransferId) {
      await withBusyButton(button, () => deleteManualSettlementTransfer(deleteSettlementTransferId));
      return;
    }

    switch (button.id) {
      case "session-add-player-btn":
        await withBusyButton(button, () => confirmAddPlayer());
        break;
      case "session-open-results-btn":
        await withBusyButton(button, () => openSessionResults(state.activeSessionId));
        break;
      case "finish-session-btn":
        await withBusyButton(button, () => confirmFinishSession());
        break;
      case "open-expense-form-btn":
        state.expenseFormOpen = true;
        renderExpenseForm();
        break;
      case "add-expense-btn":
        await withBusyButton(button, () => confirmAddExpense());
        break;
      case "close-expenses-btn":
        await withBusyButton(button, () => confirmCloseExpenses());
        break;
      case "expense-select-all-btn":
        setExpenseParticipantsChecked(true);
        break;
      case "expense-clear-all-btn":
        setExpenseParticipantsChecked(false);
        break;
      case "expense-split-even-btn":
        fillEqualExpensePayments();
        break;
      case "settlement-edit-btn":
        await withBusyButton(button, () => enableManualSettlement());
        break;
      case "settlement-done-btn":
        closeManualSettlement();
        break;
      case "settlement-reset-auto-btn":
        await withBusyButton(button, () => resetSettlementToAuto());
        break;
      case "settlement-add-transfer-btn":
        await withBusyButton(button, () => addManualSettlementTransfer());
        break;
      case "admin-delete-session-btn":
        await withBusyButton(button, () => confirmAdminDeleteSession());
        break;
      case "admin-reopen-session-btn":
        await withBusyButton(button, () => confirmAdminDeleteSessionFinish());
        break;
      case "session-back-home-btn":
        setScreen("lobby");
        pushRoute(routeToHome());
        break;
      case "results-back-session-btn":
        if (state.activeSessionId) {
          renderSession();
          setScreen("session");
          pushRoute(routeToSession(state.activeSessionId));
        }
        break;
      case "player-back-home-btn":
        setScreen("lobby");
        pushRoute(routeToHome());
        break;
      case "account-back-home-btn":
        setScreen("lobby");
        pushRoute(routeToHome());
        break;
      case "players-stats-back-home-btn":
        setScreen("lobby");
        pushRoute(routeToHome());
        break;
      case "player-back-session-btn":
        if (state.activeSessionId) {
          setScreen("session");
          pushRoute(routeToSession(state.activeSessionId));
        } else {
          setScreen("lobby");
          pushRoute(routeToHome());
        }
        break;
      default:
        break;
    }
  });

  document.addEventListener("change", (event) => {
    if (event.target.closest("[data-expense-payer-select]")) {
      renderExpenseForm();
      return;
    }

    if (event.target.matches("[name=\'expense-participant\']")) {
      updateExpenseParticipantShares();
    }
  });
}

function canMutateCurrentSession() {
	if (!state.authUiEnabled) return true;
	return Boolean(gameWritesSupported() && state.authUser && (state.authChecked || hasOfflineGrant()) && state.session?.canMutate);
}

function isSessionMutationControl(button) {
	if (
		button.hasAttribute("data-session-rebuy-player") ||
		button.hasAttribute("data-session-cash-out-player") ||
		button.hasAttribute("data-reverse-operation") ||
		button.hasAttribute("data-delete-expense") ||
		button.hasAttribute("data-delete-settlement-transfer")
	) return true;
	return new Set([
		"session-add-player-btn",
		"finish-session-btn",
		"open-expense-form-btn",
		"add-expense-btn",
		"close-expenses-btn",
		"expense-select-all-btn",
		"expense-clear-all-btn",
		"expense-split-even-btn",
		"settlement-edit-btn",
		"settlement-done-btn",
		"settlement-reset-auto-btn",
		"settlement-add-transfer-btn",
	]).has(button.id);
}


async function withBusyButton(button, action) {
  if (!button) {
    await action();
    return;
  }
  if (button.disabled || button.dataset.loading === "true") return;

  button.disabled = true;
  button.dataset.loading = "true";
  button.setAttribute("aria-busy", "true");

  try {
    await action();
  } finally {
    button.disabled = false;
    button.dataset.loading = "false";
    button.setAttribute("aria-busy", "false");
  }
}

function focusSessionAction(controlId) {
  document.getElementById("session-actions-panel")?.scrollIntoView({
    behavior: "smooth",
    block: "start",
  });
  window.setTimeout(() => {
    document.getElementById(controlId)?.focus();
  }, 220);
}

function lastBuyInChipsForRebuy(playerId) {
  const reversedTargets = new Set(
    state.operations
      .filter((operation) => operation.type === "reversal" && operation.reference_id)
      .map((operation) => operation.reference_id),
  );

  const buyIns = state.operations.filter(
    (operation) =>
      operation.type === "buy_in" &&
      !reversedTargets.has(operation.id) &&
      Number(operation.chips) > 0,
  );

  const playerBuyIn = buyIns.find((operation) => operation.player_id === playerId);
  if (playerBuyIn) return Number(playerBuyIn.chips);

  const sessionBuyIn = buyIns[0];
  return sessionBuyIn ? Number(sessionBuyIn.chips) : 0;
}

function sortPlayersByLastActivity(players) {
  return [...players].sort((left, right) => {
    const leftActivity = Date.parse(left.last_activity_at || "") || 0;
    const rightActivity = Date.parse(right.last_activity_at || "") || 0;
    if (leftActivity !== rightActivity) return rightActivity - leftActivity;

    const nameCompare = String(left.player_name || "").localeCompare(
      String(right.player_name || ""),
      undefined,
      { sensitivity: "base" },
    );
    if (nameCompare !== 0) return nameCompare;

    return String(left.player_id || "").localeCompare(String(right.player_id || ""));
  });
}

function matchesBuyInAcknowledgement(result, command) {
  const ack = result.body;
  return result.ok && typeof ack?.operation_id === "string" && ack.operation_id.length > 0 &&
    ack.request_id === command.requestId && ack.session_id === command.sessionId &&
    ack.player_id === command.playerId && ack.chips === command.chips && ack.type === "buy_in";
}

function refreshAfterConfirmedBuyIn(sessionId, operationId, isCurrent) {
  // The write is already confirmed. Refreshing the balance must not hold
  // the dialog open or turn a successful write into an apparent failure.
  void refreshSessionFromServer(sessionId, null, { ledger: true, confirmedOperationID: operationId })
    .catch((error) => {
      console.warn("Confirmed buy-in refresh failed:", error);
      return { status: "failed" };
    })
    .then(({ status }) => {
      if (status === "failed" && isCurrent()) {
        showNotice(t("notice.buyInRecordedRefreshPending"), "info");
      }
    });
}

async function confirmPlayerRebuy(playerId) {
  const player = state.players.find((item) => (item.player_id || item.id) === playerId);
  if (!playerId || !player) {
    showNotice(t("notice.selectPlayerAndChips"), "error");
    return;
  }

  const playerName = findPlayerName(playerId);
  const chips = lastBuyInChipsForRebuy(playerId);
  const sessionId = state.activeSessionId;
  const useLocalFirst = shouldUseLocalFirstSessionWrites({
    enabled: state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && currentScopeUsable(),
    runtimeStatus: state.localRuntimeStatus,
  });
  const route = window.location.pathname;
  const audience = sessionAudience();
  const stillOnGame = () => state.activeSessionId === sessionId &&
    window.location.pathname === route && sessionAudience() === audience && canMutateCurrentSession();
  const requestIDs = new Map();
  let confirmedOperationId = "";
  let usedLocalFirst = useLocalFirst;
  const values = await openModal({
    title: t("modal.confirmBuyInTitle"),
    description: t("modal.confirmBuyInDescription", {
      chips: formatNumber(chips),
      name: playerName,
    }),
    confirmText: t("session.buyIn"),
    confirmClass: "rebuy-action",
    fields: [
      {
        name: "chips",
        label: t("session.chips"),
        type: "number",
        min: "1",
        step: 1000,
        value: chips > 0 ? String(chips) : "",
        placeholder: t("session.chips"),
      },
    ],
    onConfirm: async (confirmedValues) => {
      if (!stillOnGame()) return false;
      const nextChips = Number(confirmedValues.chips);
      if (!Number.isFinite(nextChips) || nextChips <= 0) {
        showNotice(t("notice.selectPlayerAndChips"), "error");
        return false;
      }
      if (!requestIDs.has(nextChips)) requestIDs.set(nextChips, createRequestId());
      const command = { sessionId, playerId, chips: nextChips, requestId: requestIDs.get(nextChips) };
      if (usedLocalFirst) {
        try {
          await commitLocalSessionCommand(command.requestId, { kind: "buy_in", ...command });
          return true;
        } catch (error) {
          console.error("Local buy-in commit failed:", error);
          showNotice(t("error.localSessionSaveFailed"), "error");
          return false;
        }
      }
      const result = await buyIn(command);
      if (!matchesBuyInAcknowledgement(result, command)) {
        if (stillOnGame()) {
          showNotice(result.ok ? t("error.invalidBuyInAcknowledgement") :
            describeError(result, t("error.failedBuyIn")), "error");
        }
        return false;
      }
      confirmedOperationId = result.body.operation_id;
      return true;
    },
  });
  if (!values || !stillOnGame()) return;
  showNotice(t(usedLocalFirst ? "notice.buyInSavedLocally" : "notice.buyInRecorded", { name: playerName }), "success");
  if (confirmedOperationId) refreshAfterConfirmedBuyIn(sessionId, confirmedOperationId, stillOnGame);
}

async function confirmPlayerCashOut(playerId) {
  const playerName = findPlayerName(playerId);
  const maxChips = Number(state.session.totalChips) || 0;
  if (maxChips <= 0) {
    showNotice(t("notice.noChipsToCashOut"), "error");
    return;
  }
  const defaultChips = String(Math.min(1000, maxChips));

  const sessionId = state.activeSessionId;
  const useLocalFirst = shouldUseLocalFirstSessionWrites({
    enabled: state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && currentScopeUsable(),
    runtimeStatus: state.localRuntimeStatus,
  });
  let usedLocalFirst = useLocalFirst;
  const audience = sessionAudience();
  const requestIDs = new Map();
  const values = await openModal({
    title: t("modal.confirmCashOutTitle"),
    description: t("modal.confirmCashOutDescription", {
      chips: formatNumber(maxChips),
      name: playerName,
    }),
    confirmText: t("session.cashOut"),
    confirmClass: "cash-out-action",
    fields: [
      {
        name: "chips",
        label: t("session.chips"),
        type: "number",
        min: "1",
        max: String(maxChips),
        step: 1000,
        value: defaultChips,
        placeholder: t("session.chips"),
      },
    ],
    onConfirm: async (confirmedValues) => {
      if (state.activeSessionId !== sessionId || audience !== sessionAudience() || !canMutateCurrentSession()) return false;
      const chips = Number(confirmedValues.chips);
      if (!playerId || !Number.isFinite(chips) || chips <= 0) {
        showNotice(t("notice.selectPlayerAndChips"), "error");
        return false;
      }
      if (chips > (Number(state.session?.totalChips) || 0)) {
        showNotice(t("notice.cashOutExceedsBalance"), "error");
        return false;
      }
      if (!requestIDs.has(chips)) requestIDs.set(chips, createRequestId());
      const requestId = requestIDs.get(chips);
      if (!useLocalFirst) {
        const res = await cashOut({ sessionId, playerId, chips, requestId });
        if (!res.ok) {
          showNotice(describeError(res, t("error.failedCashOut")), "error");
          return false;
        }
        await refreshSessionData({ ledger: true, confirmedOperationID: res.body?.operation_id });
        return true;
      }
      try {
        await commitLocalSessionCommand(requestId, {
          kind: "cash_out",
          sessionId,
          playerId,
          chips, requestId,
        });
        return true;
      } catch (error) {
        console.error("Local cash-out commit failed:", error);
        showNotice(t("error.localSessionSaveFailed"), "error");
        return false;
      }
    },
  });
  if (!values) return;
  showNotice(t(usedLocalFirst ? "notice.cashOutSavedLocally" : "notice.cashOutRecorded", { name: playerName }), "success");
}

function refreshTablePlayerCatalog(scope) {
  return getPlayers({ limit: 1000 }).then(result => {
    if (!result.ok || !Array.isArray(result.body) || scope !== accountScope()) return null;
    const known = new Map(state.overviewPlayersAll.map(player => [player.player_id, player]));
    const players = result.body.map(player => ({
      ...known.get(player.player_id), player_id: player.player_id, player_name: player.name,
    }));
    writeViewCache("table-players", players, scope);
    return players;
  });
}

async function confirmAddPlayer() {
  const sessionId = state.activeSessionId;
  const route = window.location.pathname;
  const audience = sessionAudience();
  const stillOnGame = () =>
    state.activeSessionId === sessionId && window.location.pathname === route &&
    sessionAudience() === audience && canMutateCurrentSession();
  if (!sessionId || !stillOnGame()) return;
  const saved = readViewCache("table-players");
  let catalog = Array.isArray(saved) ? saved : state.overviewPlayersAll;
  const available = rows => {
    const inGameIds = new Set(state.players.filter(p => p.in_game).map(p => playerId(p)));
    return sortPlayersByLastActivity(rows.filter(p => !inGameIds.has(p.player_id)));
  };
  const availablePlayers = available(catalog);
  // Never wait on the network to open this dialog. If no roster was cached,
  // populate the already-open selector when the request succeeds, without
  // changing a typed name, selection, focus or chip count.
  const refreshed = refreshTablePlayerCatalog(audience);
  const newPlayers = new Map();
  const localNewPlayers = new Set();
  const buyInRequests = new Map();
  let selectedName = "";
  let createdPlayer = false;
  let confirmedOperationId = "";
  const dialog = openModal({
    title: t("modal.addPlayerTitle"),
    description: t("modal.addPlayerDescription"),
    confirmText: t("modal.addToSession"),
    confirmClass: "rebuy-action",
    fields: [
      {
        name: "player_id",
        label: t("session.player"),
        type: "select",
        value: availablePlayers[0]?.player_id || "__new__",
        options: [
          { value: "__new__", label: t("session.newPlayerOption") },
          ...availablePlayers.map((player) => ({
            value: player.player_id,
            label: player.player_name || player.player_id,
          })),
        ],
      },
      {
        name: "name",
        label: t("session.newPlayerName"),
        type: "text",
        placeholder: t("lobby.playerNamePlaceholder"),
        showWhen: { name: "player_id", value: "__new__" },
      },
      {
        name: "chips",
        label: t("modal.initialBuyIn"),
        type: "number",
        min: "1",
        step: 1000,
        value: "1000",
        placeholder: t("session.chips"),
      },
    ],
    onConfirm: async (confirmed) => {
      if (!stillOnGame()) return false;
      const chips = Number(confirmed.chips);
      if (!confirmed.player_id || !Number.isSafeInteger(chips) || chips <= 0) {
        showNotice(t("notice.choosePlayerAndBuyIn"), "error");
        return false;
      }

      let selectedId = confirmed.player_id;
      createdPlayer = selectedId === "__new__";
      if (createdPlayer) {
        const name = (confirmed.name || "").trim();
        if (!name) {
          showNotice(t("notice.enterPlayerAndBuyIn"), "error");
          return false;
        }
        selectedName = name;
        selectedId = newPlayers.get(name);
        if (!selectedId) {
          if (state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && state.localRuntimeStatus === "available" && currentScopeUsable()) {
            selectedId = createRequestId();
            localNewPlayers.add(selectedId);
            newPlayers.set(name, selectedId);
          } else {
          const created = await createPlayer(name);
          if (!created.ok || !created.body?.player_id) {
            showNotice(describeError(created, t("error.failedCreatePlayer")), "error");
            return false;
          }
          selectedId = created.body.player_id;
          newPlayers.set(name, selectedId);
          }
        }
        if (!stillOnGame()) return false;
      } else {
        selectedName = catalog.find((item) => item.player_id === selectedId)?.player_name || findPlayerName(selectedId);
      }

      // A retry after a network timeout is the same command, not another buy-in.
      const key = JSON.stringify([selectedId, chips]);
      if (!buyInRequests.has(key)) buyInRequests.set(key, createRequestId());
      const command = { sessionId, playerId: selectedId, chips, requestId: buyInRequests.get(key) };
      if (state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && state.localRuntimeStatus === "available" && currentScopeUsable()) {
        try {
          await commitLocalSessionCommand(command.requestId, { kind: "buy_in", ...command, playerName: selectedName, newPlayer: localNewPlayers.has(selectedId) });
          return true;
        } catch (error) {
          showNotice(t("error.localSessionSaveFailed"), "error"); return false;
        }
      }
      const result = await buyIn(command);
      if (!matchesBuyInAcknowledgement(result, command)) {
        if (stillOnGame()) {
          showNotice(result.ok ? t("error.invalidBuyInAcknowledgement") :
            describeError(result, t(createdPlayer ? "error.failedCreateAdd" : "error.failedAddPlayer")), "error");
        }
        return false;
      }
      confirmedOperationId = result.body.operation_id;

      return true;
    },
  });
  const select = document.querySelector('#modal-root select[name="player_id"]');
  void refreshed.then(rows => {
    if (!rows || !select?.isConnected || !stillOnGame()) return;
    catalog = rows;
    const selected = select.value, choices = available(rows);
    select.replaceChildren(new Option(t("session.newPlayerOption"), "__new__"),
      ...choices.map(p => new Option(p.player_name || p.player_id, p.player_id)));
    select.value = Array.from(select.options).some(o => o.value === selected) ? selected : "__new__";
  }).catch(error => console.warn("Player catalog refresh failed", error));
  const values = await dialog;
  if (!values || !stillOnGame()) return;
  showNotice(t(createdPlayer ? "notice.playerCreatedAndAdded" : "notice.playerAdded", {
    name: selectedName,
  }), "success");
  if (confirmedOperationId) refreshAfterConfirmedBuyIn(sessionId, confirmedOperationId, stillOnGame);
}

async function confirmFinishSession() {
  const scope = accountScope();
  const sessionId = state.activeSessionId;
  if (state.session?.status !== "active") return;
  if ((Number(state.session.totalChips) || 0) > 0) {
    showNotice(
      t("notice.cannotFinish", {
        chips: formatNumber(state.session.totalChips),
      }),
      "error",
    );
    return;
  }

  const local = state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && currentScopeUsable() && state.localRuntimeStatus === "available";
  const requestId = createRequestId();
  const values = await openModal({
    title: t("modal.finishTitle"), description: t("modal.finishDescription"),
    confirmText: t("session.finish"), confirmClass: "results-close-bill-btn",
    onConfirm: async () => {
      if (scope !== accountScope() || state.activeSessionId !== sessionId || !canMutateCurrentSession()) return false;
      if (local) {
        let next;
        try {
          if (!currentScopeUsable()) throw new Error("Offline identity unavailable");
          const client = scopedClient(scope);
          const current = await client.readSessionSnapshot(sessionId);
          const sequence = await client.nextSessionCommandSequence(sessionId);
          const occurredAt = new Date().toISOString();
          next = finishLocalSnapshot(current, occurredAt);
          const command = lifecycleCommand("finish_session", sessionId, sequence, { session_id: sessionId }, requestId, occurredAt);
          await client.writeLocalSessionBatch(next, [command], current.local_revision);
        } catch (error) { console.error(error); showNotice(t("error.localSessionSaveFailed"), "error"); return false; }
        // Past this point it is committed even if the UI is destroyed.
        try {
          if (scope === accountScope() && state.activeSessionId === sessionId) {
            rememberLocalGame(next, scope); applySessionSnapshot(state, next, "cache"); renderSessionSlice(); void updateLocalPendingCounts();
          }
        } catch (error) { console.warn("Durable finish awaiting render", error); }
        finally {
          window.dispatchEvent(new CustomEvent(SESSION_REPLAY_REQUEST_EVENT, { detail: { sessionId } }));
        }
      } else {
        if (state.sessionPendingCount || state.sessionBlockedCount ||
            (state.localRuntimeStatus === "available" && (await listSessionProjectionCommands(sessionId)).length)) {
          showNotice(t("notice.reverseWaitingForSync"), "info"); return false;
        }
        const res = await finishSession({ sessionId, requestId });
        if (!res.ok) { showNotice(describeError(res, t("error.failedFinish")), "error"); return false; }
        void refreshSessionData();
      }
      return true;
    },
  });
  if (values && scope === accountScope() && sessionId === state.activeSessionId)
    showNotice(t(local ? "notice.finishSavedLocally" : "notice.sessionFinished"), "success");
}

async function confirmAdminDeleteSession() {
  if (!state.adminMode || !state.activeSessionId) return;

  const confirmed = await openModal({
    title: t("modal.deleteSessionTitle"),
    description: t("modal.deleteSessionDescription"),
    confirmText: t("admin.deleteSession"),
    confirmClass: "danger",
  });
  if (!confirmed) return;

  const res = await adminDeleteSession(state.activeSessionId);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      const me = await getCurrentUser();
      if (!me.ok || me.body?.user?.role !== "admin") {
        state.authUser = null;
        state.adminMode = false;
        showNotice(t("error.adminRequired"), "error");
        renderSession();
        return;
      }
    }

    showNotice(describeError(res, t("error.failedDeleteSession")), "error");
    return;
  }

  state.activeSessionId = "";
  state.session = null;
  state.players = [];
  state.operations = [];
  state.expenses = [];
  setScreen("lobby");
  pushRoute(routeToHome());
  showNotice(t("notice.sessionDeleted"), "success");
}

function bindAdminSessionConfigEditor(card) {
  if (!card) return;
  const freshCard = card.cloneNode(true);
  card.replaceWith(freshCard);
  if (!state.adminMode) return;

  const openEditor = async () => {
    await confirmAdminUpdateSessionConfig();
  };
  freshCard.addEventListener("click", openEditor);
  freshCard.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    await openEditor();
  });
}

async function confirmAdminUpdateSessionConfig() {
  if (!state.adminMode || !state.activeSessionId || !state.session) return;

  const values = await openModal({
    title: t("modal.editSessionConfigTitle"),
    confirmText: t("common.save"),
    confirmClass: "rebuy-action",
    fields: [
      {
        name: "chip_rate",
        label: t("session.chipRate"),
        type: "number",
        min: "1",
        value: state.session.chipRate,
      },
      {
        name: "big_blind",
        label: t("session.bigBlind"),
        type: "number",
        min: "1",
        value: state.session.bigBlind,
      },
    ],
  });
  if (!values) return;

  const chipRate = Number(values.chip_rate);
  const bigBlind = Number(values.big_blind);
  const currency = "RUB";
  if (!Number.isFinite(chipRate) || chipRate <= 0) {
    showNotice(t("notice.validChipRate"), "error");
    return;
  }
  if (!Number.isFinite(bigBlind) || bigBlind <= 0) {
    showNotice(t("notice.validBigBlind"), "error");
    return;
  }

  const res = await adminUpdateSessionConfig(state.activeSessionId, {
    chipRate,
    bigBlind,
    currency,
  });
  if (!res.ok) {
    showNotice(describeError(res, t("error.failedUpdateSessionConfig")), "error");
    return;
  }

  await refreshSessionData();
  showNotice(t("notice.sessionConfigUpdated"), "success");
}

async function confirmAdminDeleteSessionFinish() {
  if (!state.adminMode || !state.activeSessionId) return;

  const confirmed = await openModal({
    title: t("modal.deleteFinishTitle"),
    description: t("modal.deleteFinishDescription"),
    confirmText: t("admin.deleteFinish"),
    confirmClass: "danger",
  });
  if (!confirmed) return;

  const res = await adminDeleteSessionFinish(state.activeSessionId);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      const me = await getCurrentUser();
      if (!me.ok || me.body?.user?.role !== "admin") {
        state.authUser = null;
        state.adminMode = false;
        showNotice(t("error.adminRequired"), "error");
        renderSession();
        return;
      }
    }

    showNotice(describeError(res, t("error.failedDeleteFinish")), "error");
    return;
  }

  await refreshSessionData();
  showNotice(t("notice.finishDeleted"), "success");
}

async function confirmReverse(operationId) {
  const scope = accountScope(), sessionId = state.activeSessionId;
  const stillOnTable = () => scope === accountScope() && sessionId === state.activeSessionId && canMutateCurrentSession();
  const operation = state.operations.find((item) => item.id === operationId);
  if (!operation) return;

  const values = await openModal({
    title: t("modal.reverseTitle"),
    description: t("modal.reverseDescription", {
      type: operationLabel(operation.type),
      name: findPlayerName(operation.player_id),
      chips: formatNumber(operation.chips),
    }),
    confirmText: t("common.reverse"),
    confirmClass: "secondary",
  });
  if (!values || !stillOnTable()) return;

  if (!shouldUseLocalFirstSessionWrites({
    enabled: state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && currentScopeUsable(),
    runtimeStatus: state.localRuntimeStatus,
  })) {
    const res = await reverseOperation({ operationId, sessionId: state.activeSessionId });
    if (!res.ok) {
      showNotice(describeError(res, t("error.failedReverse")), "error");
      return;
    }
    await refreshSessionData({ ledger: true, confirmedOperationID: res.body?.operation_id });
    showNotice(t("notice.operationReversed"), "success");
    return;
  }

  const client = scopedClient(scope);
  let context;
  try {
    context = await client.readReverseTargetContext(sessionId);
  } catch (error) {
    console.error("Reverse target lookup failed:", error);
    showNotice(t("error.reverseUnavailable"), "error");
    return;
  }
  if (!stillOnTable()) return;
  const classification = classifyReverseTarget(
    context.snapshot,
    context.commands,
    operationId,
  );
  if (classification.kind === REVERSE_TARGET_KINDS.PENDING_UNSENT) {
    try {
      const cancelledAt = new Date().toISOString();
      const nextSnapshot = cancelPendingSessionCommandProjection(
        context.snapshot,
        { ...classification.command, cancelled_at: cancelledAt },
      );
      const cancelled = await client.cancelPendingOutboxCommand({
        requestId: classification.command.request_id,
        sessionId,
        snapshot: nextSnapshot,
        expectedLocalRevision: context.snapshot.local_revision,
        cancelledAt,
      });
      if (!cancelled) {
        showNotice(t("error.reverseUnavailable"), "error");
        return;
      }
      if (stillOnTable()) {
        applySessionSnapshot(state, nextSnapshot, "cache", {
          refreshStatus: state.sessionRefreshStatus,
        });
        renderSessionSlice();
        rememberLocalGame(nextSnapshot, scope); void updateLocalPendingCounts();
      }
      showNotice(t("notice.operationCancelledLocally"), "success");
    } catch (error) {
      console.error("Local operation cancellation failed:", error);
      showNotice(t("error.reverseUnavailable"), "error");
    }
    return;
  }
  if (classification.kind === REVERSE_TARGET_KINDS.POSSIBLY_SENT) {
    window.dispatchEvent(
      new CustomEvent(SESSION_REPLAY_REQUEST_EVENT, {
        detail: {
          sessionId,
          requestId: classification.command.request_id,
          allowEarlyRetry: true,
        },
      }),
    );
    showNotice(t("notice.reverseWaitingForSync"), "info");
    return;
  }
  if (classification.kind === REVERSE_TARGET_KINDS.ALREADY_REVERSED) {
    showNotice(t("notice.operationAlreadyReversed"), "info");
    return;
  }
  if (classification.kind !== REVERSE_TARGET_KINDS.SERVER_CONFIRMED) {
    showNotice(t("error.reverseUnavailable"), "error");
    return;
  }
  try {
    await commitConfirmedReverse(operationId, {
      sessionId,
      targetOperationId: operationId,
    });
    showNotice(t("notice.operationReversed"), "success");
  } catch (error) {
    console.error("Local reverse commit failed:", error);
    showNotice(t("error.localSessionSaveFailed"), "error");
  }
}

async function confirmAddExpense() {
  if (state.session?.expensesClosed && !state.adminMode) {
    showNotice(t("notice.expensesClosed"), "error");
    return;
  }

  const title = (document.getElementById("expense-title")?.value || "").trim();
  const amount = Number(document.getElementById("expense-amount")?.value);
  const participants = selectedExpenseParticipants();
  const payments = collectExpensePayments(amount);
  const paidTotal = payments.reduce((sum, payment) => sum + payment.amount, 0);

  if (!title || !Number.isFinite(amount) || amount <= 0 || participants.length === 0 || paidTotal !== amount) {
    showNotice(t("notice.invalidExpense"), "error");
    return;
  }

  const res = await createExpense({
    sessionId: state.activeSessionId,
    title,
    amount,
    participants,
    payments,
  });
  if (!res.ok) {
    showNotice(describeError(res, t("error.failedExpense")), "error");
    return;
  }

  document.getElementById("expense-title").value = "";
  document.getElementById("expense-amount").value = "";
  document.querySelectorAll("[data-expense-payer]").forEach((input) => {
    input.value = "";
  });
  state.expenseFormOpen = false;
  renderExpenseForm();
  await loadExpenses(state.activeSessionId);
  showNotice(t("notice.expenseAdded"), "success");
}

async function confirmCloseExpenses() {
  if (!state.activeSessionId || state.session?.expensesClosed) return;

  const confirmed = await openModal({
    title: t("modal.closeExpensesTitle"),
    description: t("modal.closeExpensesDescription"),
    confirmText: t("expenses.closeBill"),
    confirmClass: "results-close-bill-btn",
  });
  if (!confirmed) return;

  const res = await closeExpenses(state.activeSessionId);
  if (!res.ok) {
    showNotice(describeError(res, t("error.failedCloseExpenses")), "error");
    return;
  }

  await refreshSessionData();
  showNotice(t("notice.expensesClosed"), "success");
}

async function confirmDeleteExpense(expenseId) {
  if (state.session?.expensesClosed && !state.adminMode) {
    showNotice(t("notice.expensesClosed"), "error");
    return;
  }

  const confirmed = await openModal({
    title: t("modal.deleteExpenseTitle"),
    description: t("modal.deleteExpenseDescription"),
    confirmText: t("common.delete"),
    confirmClass: "danger",
  });
  if (!confirmed) return;

  const res = await deleteExpense(expenseId, state.activeSessionId);
  if (!res.ok) {
    showNotice(describeError(res, t("error.failedDeleteExpense")), "error");
    return;
  }

  await loadExpenses(state.activeSessionId);
  showNotice(t("notice.expenseDeleted"), "success");
}

async function refreshSessionData(options) {
  const id = state.activeSessionId;
  if (!id) return;

  const result = await refreshSessionFromServer(id, null, options);
  if (result.status === "failed") {
    showNotice(t("error.failedRefresh"), "error");
    return;
  }


}

function findPlayerName(pid) {
  const inSession = state.players.find((player) => {
    const id = playerId(player);
    return id === pid;
  });
  if (inSession) {
    return inSession.player_name || inSession.name || pid;
  }

  const overview = state.overviewPlayersAll.find((player) => player.player_id === pid);
  return overview?.player_name || pid;
}

function formatSessionDate(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatDate(value);

  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  return `${day}.${month}.${year}`;
}

function formatSessionTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";

  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function totalMoneyIn(session) {
  const chipRate = Number(session.chipRate);
  const totalBuyIn = Number(session.totalBuyIn);
  if (!Number.isFinite(chipRate) || chipRate <= 0 || !Number.isFinite(totalBuyIn)) {
    return 0;
  }
  return totalBuyIn / chipRate;
}

function settlementBalances() {
  const balances = new Map();
  for (const player of state.players || []) {
    const id = playerId(player);
    balances.set(id, Number(player.profit_money) || 0);
  }


  return balances;
}

function settlementTransfers(balances) {
  const debtors = [];
  const creditors = [];
  for (const [playerId, amount] of balances.entries()) {
    if (amount < 0) debtors.push({ playerId, amount: -amount });
    if (amount > 0) creditors.push({ playerId, amount });
  }

  debtors.sort((a, b) => b.amount - a.amount);
  creditors.sort((a, b) => b.amount - a.amount);

  const transfers = [];
  let debtorIndex = 0;
  let creditorIndex = 0;
  while (debtorIndex < debtors.length && creditorIndex < creditors.length) {
    const debtor = debtors[debtorIndex];
    const creditor = creditors[creditorIndex];
    const amount = Math.min(debtor.amount, creditor.amount);
    if (amount > 0) {
      transfers.push({ from: debtor.playerId, to: creditor.playerId, amount });
    }
    debtor.amount -= amount;
    creditor.amount -= amount;
    if (debtor.amount === 0) debtorIndex += 1;
    if (creditor.amount === 0) creditorIndex += 1;
  }

  return transfers;
}

function balancesAfterSettlementTransfers(balances, transfers) {
  const next = new Map(balances);
  for (const transfer of transfers || []) {
    const amount = Number(transfer.amount) || 0;
    if (!transfer.from || !transfer.to || amount <= 0) continue;

    next.set(transfer.from, (next.get(transfer.from) || 0) + amount);
    next.set(transfer.to, (next.get(transfer.to) || 0) - amount);
  }
  return next;
}
