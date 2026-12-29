import { acceptHistoryPage } from "../session-history-view.js";
import { gameSettlement, formatMinorMoney } from "../game-settlement.js";
import { playedStartAt, playedFinishAt, playedOperationAt } from "../game-time.js";
import { isDomainConflict, openConflictReview, rejectedFinishRemaining } from "../offline-conflicts.js";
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
  getSessionHistory,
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
import { scopedClient, currentScopeUsable, readViewCache, writeViewCache, rememberLocalPlayer, readLocalPlayerCatalog, markLocalStorageFailure, storageMayContainCommands } from "../scoped-local-db.js";
import { canQueueOffline, gameWritesSupported, accountScope, hasOfflineGrant, expectedAccount, readOfflineGrant } from "../offline-identity.js";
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
  rebaseSessionCommandOnce,
  commitProjectedSessionCommand,
  LocalProjectionError,
  prepareAddPlayerSnapshot,
  projectSessionCommand,
  projectReverseSessionCommand,
  reconcileSessionOperationAcknowledgement,
  REVERSE_TARGET_KINDS,
  SESSION_REPLAY_REQUEST_EVENT,
} from "../session-projection.js";
import { state } from "../state.js";
import {readBuyInNominal,saveBuyInNominal,readLastSessionIntent,saveLastSessionIntent,noteSessionIntentAck,
  resolveSessionIntentOperation,noteSessionIntentUndone,lastIntentReceiptRemaining,quickBuyGuard,quickBuyKey,QUICK_BUY_FEEDBACK_MS,
  makePointerIntentGate,makeSpatialQuickIntentGuard} from "../session-workflow.js";
import { deriveSyncUIStatus, SYNC_UI_STATUSES, quietActiveTableSync } from "../sync-status.js";
import { shouldUseLocalFirstSessionWrites } from "../rollout.js";
import {
  describeError,
  escapeHtml,
  formatDate,
  formatChipRate,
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
  renderTableConnectionPresentation,
  withLoading,
  playerId,
  playerName,
} from "../utils.js";
import { renderPlayers,loadPlayerDetail } from "./player.js";

const commitLocalSessionCommand = createSingleFlightCommitter(
  async ({ kind, sessionId, playerId, chips, requestId, playerName, newPlayer, requireInGame = false, requireFullRemainder = false }) => {
    const serialized = kind === "buy_in"
      ? serializeBuyInCommand({ sessionId, playerId, chips, requestId })
      : serializeCashOutCommand({ sessionId, playerId, chips, requestId });
    const scope = accountScope();
    const route = window.location.pathname;
    const client = scopedClient(scope);
    const createdAt = new Date().toISOString();
    const createPlayerRequestId = newPlayer ? createRequestId() : null;
    const provisionalOperationId = `local-${serialized.requestId}`;
    const stillCurrent = () => state.activeSessionId === sessionId &&
      scope === accountScope() && window.location.pathname === route &&
      currentScopeUsable() && state.localRuntimeStatus === "available" &&
      !state.storageSuspended && !state.localStorageLossDetected && canMutateCurrentSession();

    return rebaseSessionCommandOnce(async () => {
      if (!stillCurrent()) throw new Error("Current session snapshot is unavailable");
      const currentSnapshot = await client.readSessionSnapshot(sessionId);
      const sequence = await client.nextSessionCommandSequence(sessionId);
      if (!currentSnapshot || currentSnapshot.session?.canMutate === false || !stillCurrent()) {
        throw new Error("Current session snapshot is unavailable");
      }

      if(requireInGame&&!currentSnapshot.players.some(p=>playerId===String(p.player_id||p.id)&&p.in_game))
        throw new LocalProjectionError("player_not_in_game","Player is no longer in the game");
      if(requireFullRemainder && (Number(currentSnapshot.session?.totalChips)!==chips ||
        currentSnapshot.players.filter(p=>p.in_game).length!==1))
        throw new LocalProjectionError("cashout_remainder_changed","Visible table remainder has changed");
      const createCommand = newPlayer
        ? lifecycleCommand("create_player", sessionId, sequence, { client_id: playerId, name: playerName }, createPlayerRequestId, createdAt)
        : null;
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
      const projectionBase = playerName && kind === "buy_in"
        ? prepareAddPlayerSnapshot(currentSnapshot, {playerId, playerName, newPlayer})
        : currentSnapshot;
      return commitProjectedSessionCommand({
        snapshot: projectionBase,
        projectionCommand,
        outboxCommand,
        persist: (snapshot, command) => createCommand
          ? client.writeLocalSessionBatch(snapshot, [createCommand, command], currentSnapshot.local_revision)
          : client.writeProjectedSnapshotWithCommand(snapshot, command, undefined, currentSnapshot.local_revision),
        onCommitted: (nextSnapshot) => {
          if(scope===accountScope())saveLastSessionIntent(scope,sessionId,{kind,playerId,amount:chips,requestIds:[serialized.requestId]});
          if (createCommand) rememberLocalPlayer({player_id:playerId,name:playerName,localCreationSessionId:sessionId},scope);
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
    }, stillCurrent);
  },
);

const commitDoubleLocalBuyIn = createSingleFlightCommitter(async ({sessionId,playerId,amount,requestIds})=>{
  const scope=accountScope(),route=window.location.pathname,client=scopedClient(scope);
  const createdAt=new Date().toISOString();
  const commands=requestIds.map(requestId=>serializeBuyInCommand({sessionId,playerId,chips:amount,requestId}));
  const stillCurrent=()=>scope===accountScope()&&state.activeSessionId===sessionId&&window.location.pathname===route&&
    currentScopeUsable()&&state.localRuntimeStatus==="available"&&!state.storageSuspended&&!state.localStorageLossDetected&&canMutateCurrentSession();
  return rebaseSessionCommandOnce(async()=>{
    if(!stillCurrent())throw new Error("Current session is unavailable");
    const current=await client.readSessionSnapshot(sessionId);
    const sequence=await client.nextSessionCommandSequence(sessionId);
    if(!current||current.session?.canMutate===false||!stillCurrent()||
      !current.players.some(p=>String(p.player_id||p.id)===playerId&&p.in_game))
      throw new LocalProjectionError("player_not_in_game","Player is no longer in the game");
    let next=current;
    const outbox=[];
    for(const [index,serialized] of commands.entries()){
      const {projectionCommand,outboxCommand}=createPendingCommand({
        kind:"buy_in",sessionId,playerId,chips:amount,requestId:serialized.requestId,
        sequence:sequence+index,createdAt,provisionalOperationId:`local-${serialized.requestId}`,payload:serialized.payload,
      });
      next=projectSessionCommand(next,projectionCommand);
      outbox.push(outboxCommand);
    }
    await client.writeLocalSessionBatch(next,outbox,current.local_revision);
    // Both operations are durable. Rendering failure cannot turn this into
    // an apparent failed write or cause a second package.
    try{
      if(scope===accountScope()){
        saveLastSessionIntent(scope,sessionId,{kind:"buy_in",playerId,amount,requestIds});
        if(state.activeSessionId===sessionId){
          rememberLocalGame(next,scope);
          applySessionSnapshot(state,next,"cache",{refreshStatus:state.sessionRefreshStatus});
          renderSessionSlice();void updateLocalPendingCounts();
        }
      }
    }catch(error){console.warn("Durable package awaiting render",error);}
    finally{window.dispatchEvent(new CustomEvent(SESSION_REPLAY_REQUEST_EVENT,{detail:{sessionId,requestId:requestIds[0]}}));}
    return next;
  },stillCurrent);
});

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
      onHydrated: snapshot => {if(snapshot.last_server_refresh_status==="fresh") state.sessionLastConfirmedAt=snapshot.cached_at; renderSessionSlice();},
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

function currentQueueStatus() {
  const statuses=state.outboxSessionStatuses;
  if (!Array.isArray(statuses)||state.outboxQueueKnown!==true) return null;
  return statuses.find(x=>x.sessionId===state.activeSessionId) || {pendingCount:0,blockedCount:0,frozen:false};
}
function tableFrozen() { return Boolean(currentQueueStatus()?.frozen || state.localRuntimeStatus === "frozen"); }
export function refreshSessionQueueUI() {
  // Called on global/account changes; never manufacture a table on another route.
  if (state.session && state.session.id === state.activeSessionId) renderSessionSlice();
  else renderSessionSyncStatus();
}
async function updateLocalPendingCounts() {
  if (!currentScopeUsable()) return;
  const scope=accountScope(),client=scopedClient(scope);
  try {
    const [counts,statuses] = await Promise.all([client.countPendingAndBlockedCommands(),client.listOutboxSessionStatuses()]);
    if (scope !== accountScope()) return;
    state.sessionPendingCount=counts.pending; state.sessionBlockedCount=counts.blocked; state.outboxSessionStatuses=statuses; state.outboxQueueKnown=true;
    refreshSessionQueueUI();
  } catch (error) { console.warn("Queue status unavailable",error); }
}
function resetVisibleSessionState(sessionId) {
  resetHistoryView();
  state.sessionLastConfirmedAt = null;
  const archive = document.getElementById("historical-transfers");
  if (archive) archive.open = false;
  const archiveText = document.getElementById("historical-transfers-content");
  if (archiveText) archiveText.replaceChildren();
  const inlineArchive = document.getElementById("session-historical-transfers");
  if (inlineArchive) { inlineArchive.open=false; inlineArchive.hidden=true; }
  document.getElementById("session-historical-transfers-content")?.replaceChildren();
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
  renderSessionHeaderTitle();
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
        markLocalStorageFailure(error,audience);
        return { status: "failed" };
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
          markLocalStorageFailure(error,audience);
          throw error; // Do not replace a retained projection with an unverified queue.
        }
      },
      transformSnapshot: (snapshot) => !compactLedgerAvailable ? { ...snapshot, session: { ...snapshot.session, onlineOnly:true } }
        : client ? { ...snapshot, local_revision: snapshot.local_revision + 1 } : snapshot,
      onApplied: (snapshot) => {
        state.sessionLastConfirmedAt=snapshot.cached_at;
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
  if(scope===accountScope()&&["buy_in","cash_out"].includes(command.kind))
    noteSessionIntentAck(scope,sessionId,command.request_id,response.body?.operation_id);
  rememberLocalGame(reconciledSnapshot, scope);
  if(command.kind==="create_player") rememberLocalPlayer({player_id:command.payload.client_id,name:command.payload.name,localCreationSessionId:null},scope);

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
  if (brandTitle) brandTitle.textContent = t(state.session?.status === "active" ? "results.activeTitle" : "results.title");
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

function renderSessionHeaderTitle() {
  const title = document.querySelector(".app-brand h1");
  const session = state.session;
  if (!title || !session) return;
  title.textContent = document.body.dataset.screen==="results"?t(session.status === "active" ? "results.activeTitle" : "results.title"):
    isDomainConflict(currentQueueStatus()) || session.localFinishPending || session.localStartPending ? t("sync.conflictHeader"):
      session.status === "finished" ? t("session.headerFinished") : t("session.headerActive");
}

const desktopSessionLayout=window.matchMedia("(min-width: 1080px)");
let disclosureLayoutKey="", disclosureWide=false;
let tableInfoKey="",tableInfoMutable=null;
function renderTableWorkflowControls(mutable) {
  const button=document.getElementById("session-buy-in-default-btn");
  const nominal=readBuyInNominal(accountScope(),state.activeSessionId);
  if(button){button.hidden=!mutable;button.textContent=nominal?t("session.buyInDefault",{amount:formatNumber(nominal)}):t("session.setBuyInDefault");}
  const actions=document.getElementById("session-player-actions");
  if(actions)actions.hidden=!mutable;
  const adminPanel=document.getElementById("session-delete-admin-panel");
  const adminAllowed=Boolean(state.adminMode&&!tableFrozen()&&!state.session?.localFinishPending);
  if(adminPanel)adminPanel.hidden=!adminAllowed;
  const menu=document.getElementById("session-actions-more");
  if(menu){
    menu.hidden=!mutable&&!adminAllowed;
    if(menu.hidden)menu.open=false;
  }
  const details=document.getElementById("session-table-info");
  const key=JSON.stringify([accountScope(),state.activeSessionId]);
  if(details&&(key!==tableInfoKey||mutable!==tableInfoMutable)){
    details.open=!mutable;tableInfoKey=key;tableInfoMutable=mutable;
  }
}

function syncActiveSessionDisclosure(){
  const screen=document.getElementById("screen-session"), panel=document.getElementById("operations-panel");
  if(screen?.dataset.sessionActive!=="true"||!panel)return;
  const key=JSON.stringify([accountScope(),state.activeSessionId]);
  if(key===disclosureLayoutKey&&desktopSessionLayout.matches===disclosureWide)return;
  disclosureLayoutKey=key; disclosureWide=desktopSessionLayout.matches;
  panel.open=disclosureWide;
  document.getElementById("session-actions-more")?.removeAttribute("open");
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
  const resultsButton = document.getElementById("session-open-results-btn");
  const playerActionsHint = document.getElementById("session-player-actions-hint");
  const playerActionSwitch = document.querySelector(".session-action-switch");
  const finishActions = document.getElementById("session-finish-actions");
  const isActive = session.status === "active";
  const conflict = isDomainConflict(currentQueueStatus());
  const workspace=document.getElementById("screen-session");
  if(workspace) { workspace.dataset.sessionStatus=session.status; workspace.dataset.sessionActive=String(isActive && !tableFrozen() && !session.localStartPending); }
  syncActiveSessionDisclosure();
  const rosterCount=document.getElementById("active-roster-count");
  if(rosterCount) rosterCount.textContent=formatNumber(state.players.length);
	const canMutate = canMutateCurrentSession();
  const onTable = Number(session.totalChips) || 0;
  if(workspace)workspace.dataset.sessionMutable=String(isActive&&canMutate);

  if (titleDate) {
    titleDate.textContent = formatSessionDate(playedStartAt(session));
  }
  if (titleTime) {
    titleTime.textContent = formatSessionTime(playedStartAt(session));
  }
  renderSessionHeaderTitle();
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
    chipRate.textContent = formatChipRate(session.chipRate, session.currency);
  }
  if (bigBlind) bigBlind.textContent = formatNumber(session.bigBlind);
  if (buyIn) buyIn.textContent = formatNumber(session.totalBuyIn);
  if (cashOut) cashOut.textContent = formatNumber(session.totalCashOut);
  if (totalChips) totalChips.textContent = formatNumber(session.totalChips);
  if (totalMoney) {
    totalMoney.textContent = formatMoney(totalMoneyIn(session), session.currency);
  }
  if (status) {
    status.innerHTML = `<span>${escapeHtml(conflict ? t("sync.conflictTitle") : session.localFinishPending ? t("notice.finishSavedLocally") : session.localStartPending ? t("sync.pendingRow") : statusLabel(session.status))}</span>`;
    status.className = `session-status ${conflict ? "conflict" : session.status}`;
    status.dataset.pending=!conflict&&(session.localStartPending||session.localFinishPending)?"true":"false";
  }
  const reopenBtn = document.getElementById("admin-reopen-session-btn");
  if (reopenBtn) {
    const isVisible = state.adminMode && session.status === "finished" && !session.localFinishPending && !tableFrozen();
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
    // The remaining chips are already visible. Explain any blocker only
    // when the user explicitly opens the finish review.
    finishHint.hidden = true;
    finishHint.textContent = "";
  }
  if (playerActionsHint) playerActionsHint.hidden = !isActive || !canMutate;
  if (playerActionSwitch) playerActionSwitch.hidden = true;
  renderTableWorkflowControls(isActive&&canMutate);
	for (const id of ["session-read-only-hint", "results-read-only-hint"]) {
		const hint = document.getElementById(id);
		if (hint) { hint.hidden=canMutate; hint.textContent=t(tableFrozen()?"session.waitingForSync":"session.readOnly"); }
	}
  if (moneyPanel) moneyPanel.hidden = session.status !== "finished";
  if (resultsButton) resultsButton.hidden = true;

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

  const queue = currentQueueStatus();
  const conflict = isDomainConflict(queue);
  const localUnavailable = ["frozen", "unavailable"].includes(state.localRuntimeStatus);
  const replayStatus = queue?.frozen ? (queue.errorKind === "authorization" ? "authorization_blocked" : "domain_blocked")
    : queue?.pendingCount && queue.nextAttemptAt ? "waiting_for_retry"
    : queue?.pendingCount ? "syncing" : "idle";
  const status = deriveSyncUIStatus({
    isOnline: navigator.onLine !== false && (state.apiReachable === true || state.sessionDataSource === "server") && state.sessionRefreshStatus !== "failed",
    localRuntimeStatus: localUnavailable ? "unavailable" : state.localRuntimeStatus,
    replayStatus,
    pendingCount: queue?.pendingCount,
    blockedCount: queue?.blockedCount,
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
  const showConflict = conflict && state.session?.id === state.activeSessionId && !localUnavailable;
  const screen = document.getElementById("screen-session");
  if (screen) {
    screen.dataset.conflict = String(showConflict);
    screen.dataset.localFinishPending = String(Boolean(state.session?.localFinishPending));
  }
  const comparison = document.getElementById("session-conflict-comparison");
  const localLabel = document.getElementById("session-conflict-local-label");
  const retry = document.getElementById("session-conflict-retry");
  if (comparison) comparison.hidden = !showConflict;
  if (localLabel) localLabel.hidden = !conflict && !state.session?.localFinishPending;
  if (retry) retry.hidden = !showConflict;
  if (showConflict) {
    const remaining = rejectedFinishRemaining(queue);
    document.getElementById("session-conflict-title").textContent = t(remaining !== null || state.session.localFinishPending ? "sync.conflictRejected" : "sync.conflictTitle");
    document.getElementById("session-conflict-reason").textContent = remaining !== null
      ? t("sync.conflictRemaining", {chips: formatNumber(remaining)}) : t("sync.unconfirmedTotals");
    document.getElementById("session-conflict-local-chips").textContent = Number.isSafeInteger(state.session.totalChips) ? formatNumber(state.session.totalChips) : "—";
    document.getElementById("session-conflict-server-chips").textContent = remaining === null ? "—" : formatNumber(remaining);
    document.getElementById("session-conflict-server-label").textContent = t(remaining === null ? "sync.conflictServerUnavailable" : "sync.conflictServerChips");
  }

  const clean = Boolean(queue) && status.kind === SYNC_UI_STATUSES.ONLINE_FRESH;
  const cached = clean && state.sessionDataSource !== "server";
  const grant=readOfflineGrant();
  const routine=quietActiveTableSync(state,{
    onSessionScreen:document.body.dataset.screen==="session",online:navigator.onLine!==false,
    scopeUsable:currentScopeUsable(),grantExpiring:grant&&grant.expires-Date.now()<2*3600000,
  });
  indicator.hidden = clean && !cached || routine;
  indicator.dataset.syncStatus = cached ? "offline_clean" : queue || localUnavailable ? status.kind : "unknown";
  label.textContent = showConflict ? t("sync.conflictCount", {count: queue.blockedCount})
    : cached ? t("sync.savedData")
    : !queue && !localUnavailable ? t("sync.queueUnchecked")
    : t(translationKeys[status.kind], { count: status.pendingCount });

  const action = status.kind === SYNC_UI_STATUSES.DOMAIN_BLOCKED ? "review" : status.action;
  actionButton.hidden = !action;
  actionButton.dataset.syncAction = action || "";
  actionButton.textContent = action === "review" ? t("sync.reviewConflict") : action === "retry"
    ? t("sync.retry")
    : status.action === "authenticate"
      ? t("sync.restoreAuth")
      : "";

  let detailText = "";
  if (status.kind === SYNC_UI_STATUSES.DOMAIN_BLOCKED && !showConflict)
    detailText = t("sync.unconfirmedTotals");
  detail.hidden = !detailText;
  detail.textContent = detailText;
  renderTableConnectionPresentation(state);
}

// Expanded history is a read-only view, separate from the 50-operation projection.
let historyPage=null,historyToken="",historyBusy=false,historyError="";
function historyKey(){return JSON.stringify([accountScope(),state.activeSessionId,state.sessionLocalRevision]);}
function resetHistoryView(){historyPage=null;historyToken="";historyBusy=false;historyError="";}
function historyEligible(){const q=currentQueueStatus();return navigator.onLine!==false&&state.sessionDataSource==="server"&&state.sessionRefreshStatus==="fresh"&&q&&!q.pendingCount&&!q.blockedCount&&!q.frozen;}
async function loadOlderHistory(){
  if(historyBusy||!historyEligible())return;
  const key=historyKey(),id=state.activeSessionId,scope=accountScope(),access=sessionAccessOptions();
  if(historyToken!==key){resetHistoryView();historyToken=key;}
  historyBusy=true;historyError="";renderOperations();
  const isCurrent=()=>key===historyKey()&&key===historyToken&&scope===accountScope()&&historyEligible();
  try{
    // First page checks consistency against the canonical recent window.
    if(!historyPage){const r=await getSessionHistory(id,{...access,limit:50,offset:0});if(!isCurrent())return;
      if(!r.ok||!(historyPage=acceptHistoryPage(null,r.body,{recent:state.operations}))) {historyError="session.historyUnavailable";return;}}
    if(historyPage.hasMore){const offset=historyPage.operations.length;
      const r=await getSessionHistory(id,{...access,limit:50,offset,revision:historyPage.revision});if(!isCurrent())return;
      const accepted=r.ok&&acceptHistoryPage(historyPage,r.body,{offset});if(!accepted){historyPage=null;historyError="session.historyUnavailable";return;}historyPage=accepted;}
  }catch{if(isCurrent())historyError="session.historyUnavailable";}
  finally{if(historyToken===key){historyBusy=false;renderOperations();}}
}
function currentLastIntent() {
  const scope=accountScope(),sessionId=state.activeSessionId;
  const intent=readLastSessionIntent(scope,sessionId);
  const operation=resolveSessionIntentOperation(intent,state.operations);
  if(operation&&operation.sync_status!=="pending"&&intent?.entries[0]?.operationId!==operation.id)
    noteSessionIntentAck(scope,sessionId,intent.entries[0].requestId,operation.id);
  return {intent,operation};
}
let pendingUndoKey="",pendingUndoSafe=false;
function pendingUndoEligibility(operation){
  const scope=accountScope(),sessionId=state.activeSessionId;
  if(!operation||operation.sync_status!=="pending")return !!operation;
  const key=JSON.stringify([scope,sessionId,operation.id,state.sessionLocalRevision,state.sessionReplayStatus,state.sessionPendingCount,state.sessionBlockedCount]);
  if(key!==pendingUndoKey){
    pendingUndoKey=key;pendingUndoSafe=false;
    if(currentScopeUsable()&&state.localRuntimeStatus==="available"){
      void scopedClient(scope).readReverseTargetContext(sessionId).then(context=>{
        if(pendingUndoKey!==key||scope!==accountScope()||sessionId!==state.activeSessionId)return;
        pendingUndoSafe=classifyReverseTarget(context.snapshot,context.commands,operation.id).kind===REVERSE_TARGET_KINDS.PENDING_UNSENT;
        renderLastSessionIntent();
      }).catch(()=>{});
    }
  }
  return pendingUndoSafe;
}
let receiptExpiryTimer=null;
function renderLastSessionIntent(){
  clearTimeout(receiptExpiryTimer);
  const block=document.getElementById("session-last-record"),text=document.getElementById("session-last-record-text"),
    undo=document.getElementById("session-undo-last-btn");
  const mutable=state.session?.status==="active"&&canMutateCurrentSession();
  const {intent,operation}=currentLastIntent();
  const remaining=lastIntentReceiptRemaining(intent);
  const receiptKey=intent?.entries[0]?.requestId||"";
  // Never remove a visible target while a physical gesture is resolving or
  // a keyboard user is focused on it. The journal always retains Undo.
  const held=Boolean(block&&!block.hidden&&block.dataset.intentRequestId===receiptKey&&
    (document.body.dataset.tableGestureHold==="true"||
      (block.contains(document.activeElement)&&document.activeElement?.matches(":focus-visible"))));
  const visible=Boolean(mutable&&intent&&!intent.undone&&(remaining>0||held));
  const canUndo=visible&&pendingUndoEligibility(operation);
  if(block){
    block.hidden=!visible;
    block.dataset.intentRequestId=visible?receiptKey:"";
    block.dataset.intentCount=visible?String(intent.entries.length):"0";
  }
  if(text){
    const summary=!visible?"":intent.entries.length===2?
      t("session.lastRecordPackage",{name:findPlayerName(intent.playerId),count:2,amount:formatNumber(intent.amount)}):
      `${operationLabel(intent.kind)} · ${findPlayerName(intent.playerId)} · ${formatNumber(intent.amount)}`;
    if(text.textContent!==summary)text.textContent=summary;
  }
  if(undo){
    undo.hidden=!canUndo;
    undo.disabled=!canUndo;
    undo.dataset.requestId=canUndo&&intent.entries.length===1?receiptKey:"";
    undo.title=canUndo&&operation?`${operationLabel(operation.type)} · ${findPlayerName(operation.player_id)} · ${formatNumber(operation.chips)}`:"";
  }
  if(visible)receiptExpiryTimer=setTimeout(renderLastSessionIntent,remaining>0?remaining+25:250);
}

export function renderOperations(){
  const wrap=document.getElementById("operations-wrap"),count=document.getElementById("session-operations-count");if(!wrap||!count)return;
  const token=historyKey();if(historyToken!==token){resetHistoryView();historyToken=token;}
  if(historyPage&&!historyEligible()){historyPage=null;historyError="session.historyUnavailable";}
  const recent=state.operations,display=historyPage?.operations||recent,ids=new Set(recent.map(op=>op.id));
  renderLastSessionIntent();
  const finished=state.session?.status==="finished",pendingFinish=Boolean(state.session?.localFinishPending);
  count.textContent=historyPage?`${historyPage.total}`:recent.length>=recentLedgerOperations?`${recent.length}+`:String(recent.length);
  const reversedTargets=new Set(display.filter(o=>o.type==="reversal"&&o.reference_id).map(o=>o.reference_id));
  const rows=display.map(op=>{
    const name=findPlayerName(op.player_id),sync=op.sync_status||"confirmed",pending=sync==="pending",reversed=reversedTargets.has(op.id);
    const reversible=ids.has(op.id)&&canMutateCurrentSession()&&state.session?.status==="active"&&["buy_in","cash_out"].includes(op.type)&&!reversed;
    return `<div class="operation-row ${pending?"operation-pending":""}" data-sync-status="${escapeHtml(sync)}"><div class="row-main"><div class="row-title"><span class="operation-type ${escapeHtml(op.type)}">${escapeHtml(operationLabel(op.type))}</span> ${escapeHtml(name)}${reversed?` <span class="muted">(${escapeHtml(t("session.reversed"))})</span>`:""}</div><div class="inline-stats"><span>${escapeHtml(t("session.chips"))}: ${formatNumber(op.chips)}</span><span>${escapeHtml(formatDate(playedOperationAt(op)))}</span></div>${pending?`<span class="operation-sync-label">${escapeHtml(t("sync.pendingRow"))}</span>`:""}</div>${reversible?`<button type="button" class="secondary" data-reverse-operation="${escapeHtml(op.id)}">${escapeHtml(t("common.reverse"))}</button>`:""}</div>`;
  }).join("");
  const finishLabel=pendingFinish?t(isDomainConflict(currentQueueStatus())?"sync.finishLocalBlocked":"notice.finishSavedLocally"):statusLabel("finished");
  const finishRow=finished?`<div class="operation-row ${pendingFinish?"operation-pending":""}"><div class="row-main"><div class="row-title"><span class="operation-type finish">${escapeHtml(operationLabel("finish"))}</span> ${escapeHtml(finishLabel)}</div><div class="inline-stats">${playedFinishAt(state.session)?escapeHtml(formatDate(playedFinishAt(state.session))):"-"}</div></div></div>`:"";
  const more=historyPage?historyPage.hasMore:recent.length>=recentLedgerOperations;
  const historyNote=historyPage?`${display.length} / ${historyPage.total}`:more?t("session.historyWindow",{count:recent.length}):"";
  wrap.innerHTML=rows+finishRow+(!rows&&!finishRow?`<div class="empty-inline">${escapeHtml(t("common.noOperations"))}</div>`:"")+(historyNote?`<p class="hint">${escapeHtml(historyNote)}</p>`:"")+(historyBusy?`<p role="status">${escapeHtml(t("session.historyLoading"))}</p>`:historyError||more&&!historyEligible()?`<p role="status">${escapeHtml(t(historyError||"session.historyUnavailable"))}</p>`:"")+(more&&historyEligible()&&!historyBusy?`<button id="session-history-more" type="button" class="secondary">${escapeHtml(t("session.historyMore"))}</button>`:"")+(historyPage&&!historyPage.hasMore?`<p class="hint">${escapeHtml(t("session.historyEnd"))}</p>`:"");
  wrap.querySelector("#session-history-more")?.addEventListener("click",()=>void loadOlderHistory());
  wrap.querySelectorAll("[data-reverse-operation]").forEach(button=>button.addEventListener("click",()=>void withBusyButton(button,()=>confirmReverse(button.dataset.reverseOperation))));
}

export function renderActionPlayerOptions() {
  renderPlayerSelect(
    "cash-out-player-select",
    state.players.filter((player) => player.in_game),
  );
}

function renderSessionActionMode() {
  const mode=document.querySelector(".session-action-switch");
  if(mode)mode.hidden=true;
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

// Repurpose the very same derived ledger values on the session and result pages.
// A separate display must never turn unsettled or blocked commands into final amounts.
function settlementPresentation(derived) {
  const msg={active:"settlement.active",unbalanced:"settlement.unbalanced",checking:"settlement.checking",provisional:"settlement.provisional"}[derived.status];
  if (!["final", "provisional"].includes(derived.status)) {
    return `<p class="hint" role="status">${escapeHtml(t(msg))}</p>`;
  }
  const amountText = amount => `${amount > 0 ? "+" : ""}${formatMinorMoney(amount, state.session.currency)}`;
  const rows = [...derived.balances.entries()].sort((a,b)=>b[1]-a[1]);
  const balances = rows.map(([pid, amount])=>
    `<div class="settlement-balance-row"><span>${escapeHtml(findPlayerName(pid))}</span><strong class="${amount > 0 ? "profit-positive" : amount < 0 ? "profit-negative" : "profit-neutral"}">${escapeHtml(amountText(amount))}</strong></div>`).join("");
  // Keep gameSettlement's calculation and durable archive unchanged. The UI
  // presents each player's game result only, never recommendations to pay.
  return `${msg ? `<p class="hint settlement-preliminary" role="status">${escapeHtml(t(msg))}</p>` : ""}
    <div class="settlement-grid settlement-compact settlement-balances-only"><div><h4>${escapeHtml(t("settlement.balances"))} <small>${rows.length}</small></h4>
      <div class="settlement-row-list">${balances||`<p class="empty-inline">${escapeHtml(t("common.noData"))}</p>`}</div></div></div>
      ${derived.rounded ? `<p class="hint">${escapeHtml(t("settlement.rounding"))}</p>` : ""}`;
}

export function renderSettlement() {
  const wrap=document.getElementById("settlement-wrap"); if(!wrap)return;
  const derived=gameSettlement({session:state.session,players:state.players,queue:tableFrozen()?{frozen:true,blockedCount:1}:currentQueueStatus(),
    fresh:state.sessionDataSource==="server" && state.sessionRefreshStatus==="fresh" && state.localRuntimeStatus!=="frozen"});
  const markup=settlementPresentation(derived);
  wrap.innerHTML=markup;
  const preview=document.getElementById("session-finished-preview");
  const screen=document.getElementById("screen-session");
  const compact=["final", "provisional"].includes(derived.status);
  if (preview) { preview.hidden=!compact; preview.innerHTML=compact ? markup : ""; }
  if (screen) { screen.dataset.finalView=String(compact); screen.dataset.finalState=derived.status; }
  // The legacy read-only archive remains on the direct results route;
  // no transfer section or archive link is exposed on the finished table.
  const archive=document.getElementById("session-historical-transfers");
  if(archive) { archive.hidden=true; archive.open=false; }
  const roster=document.getElementById("finished-roster-details"), summary=document.getElementById("finished-roster-summary");
  if (roster && summary) {
    // A settled table already displays every player's signed result above.
    // Keep the underlying roster for active or unresolved tables only.
    roster.hidden=compact;
    roster.open=!compact;
    summary.hidden=true;
  }
  renderCalculationTitles(compact);
}

function renderCalculationTitles(compact=false) {
  const active=state.session?.status === "active";
  const title=document.getElementById("session-results-title"), hint=document.getElementById("session-results-hint"), section=document.getElementById("results-section-title");
  if (title) { title.dataset.i18n=active ? "results.activeOpen" : "results.open"; title.textContent=t(title.dataset.i18n); }
  if (hint) { hint.hidden=compact; hint.dataset.i18n=active ? "results.activeHint" : "results.openHint"; hint.textContent=t(hint.dataset.i18n); }
  if (compact && title) { title.dataset.i18n="settlement.detailsLink"; title.textContent=t(title.dataset.i18n); }
  if (section) { section.dataset.i18n=active ? "results.activeTitle" : "settlement.title"; section.textContent=t(section.dataset.i18n); }
}

function renderResultsSummary() {
  const pending = document.getElementById("results-pending-finish");
  if (pending) {
    const conflict = isDomainConflict(currentQueueStatus());
    pending.hidden = !state.session?.localFinishPending && !conflict;
    pending.textContent = t(conflict ? state.session?.localFinishPending ? "sync.finishLocalBlocked" : "sync.conflictTitle" : "notice.finishSavedLocally");
  }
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

let sheetPointerBlockUntil=0;
const tablePointerGate=makePointerIntentGate({now:()=>performance.now()});
const tableSpatialQuickGuard=makeSpatialQuickIntentGuard({now:()=>performance.now()});
function tablePhysicalClick(event){
  if(!event?.isTrusted||event.detail===0||document.body.dataset.screen!=="session")return null;
  return {scope:accountScope(),sessionId:state.activeSessionId,
    pointerType:event.pointerType||(event.sourceCapabilities?.firesTouchEvents?"touch":"mouse"),
    x:event.clientX,y:event.clientY};
}
let releaseGestureTimer=null;
function releaseTableGestureGeometry(){
  clearTimeout(releaseGestureTimer);releaseGestureTimer=null;
  document.body.removeAttribute("data-table-gesture-hold");
  for(const element of document.querySelectorAll("[data-table-gesture-element]")){
    delete element.dataset.tableGestureElement;
    element.style.removeProperty("--table-gesture-height");
  }
}
function holdTableGestureGeometry(){
  if(document.body.dataset.tableGestureHold==="true")return;
  document.body.dataset.tableGestureHold="true";
  for(const id of ["global-sync-bar","session-sync-status","session-sync-status-detail"]){
    const element=document.getElementById(id);
    const height=element?.getBoundingClientRect().height||0;
    if(element&&height>0){
      element.dataset.tableGestureElement="true";
      element.style.setProperty("--table-gesture-height",Math.ceil(height)+"px");
    }
  }
}
function tableGestureIdentity(target){
  if(document.body.dataset.screen!=="session"||!state.activeSessionId)return null;
  const disclosure=target.closest?.("#session-table-info > summary,#session-actions-more > summary,#operations-panel > summary");
  if(disclosure)return JSON.stringify([accountScope(),state.activeSessionId,window.location.pathname,"disclosure",disclosure.parentElement.id]);
  let button=target.closest?.("button");
  // A tap on an active player's text row opens that same player's sheet.
  if(!button)button=target.closest?.("#players-wrap [data-open-player]")?.querySelector(".session-player-open:not([hidden])");
  if(!button)return null;
  const data=button.dataset;
  let action=null;
  if(data.sessionQuickBuyPlayer)action=["quick",data.sessionQuickBuyPlayer,data.buyAmount,data.inGame];
  else if(data.sessionOpenPlayer)action=["player",data.sessionOpenPlayer];
  else if(data.reverseOperation)action=["reverse",data.reverseOperation];
  else if(data.sessionSheetAction||button.id==="modal-confirm-btn"||button.id==="modal-cancel-btn"){
    const root=button.closest("#modal-root");
    if(root){
      const fields=button.id==="modal-confirm-btn"?[root.querySelector('[name="chips"]')?.value,
        root.querySelector('[name="player_id"]')?.value,root.querySelector('[name="name"]')?.value]:[];
      action=["dialog",root.dataset.dialogInstance,data.sessionSheetAction||button.id,...fields];
    }
   }else if(["admin-delete-session-btn","session-sync-summary-btn","session-connection-close"].includes(button.id)||isSessionMutationControl(button))action=[button.id,data.requestId||""];
  return action?JSON.stringify([accountScope(),state.activeSessionId,window.location.pathname,...action]):null;
}
export function initSessionActions() {
  desktopSessionLayout.addEventListener("change",syncActiveSessionDisclosure);
  window.addEventListener("poker-dialog-closed",event=>{
    if(event.detail?.pointer && document.body.dataset.screen==="session") sheetPointerBlockUntil=performance.now()+280;
  });
  document.addEventListener("pointerdown",event=>{
    if(!event.isTrusted||event.button!==0)return;
    tablePointerGate.down(event.pointerId,tableGestureIdentity(event.target));
    if(document.body.dataset.screen==="session"){
      clearTimeout(releaseGestureTimer);holdTableGestureGeometry();
    }
  },true);
  const endPointer=(event,cancelled)=>{
    if(!event.isTrusted)return;
    tablePointerGate.up(event.pointerId,cancelled);
    if(!tablePointerGate.hasActive()){
      clearTimeout(releaseGestureTimer);
      // The click normally follows pointerup immediately. Retain geometry
      // until it is validated; a scroll/cancel has a bounded fallback.
      releaseGestureTimer=setTimeout(releaseTableGestureGeometry,cancelled?0:350);
    }
  };
  document.addEventListener("pointerup",event=>endPointer(event,false),true);
  document.addEventListener("pointercancel",event=>endPointer(event,true),true);
  document.addEventListener("click",event=>{
    if(!event.isTrusted||event.detail===0)return;
    const identity=tableGestureIdentity(event.target);
    const matched=tablePointerGate.click(identity);
    const button=event.target.closest?.("button");
    const clickThrough=performance.now()<sheetPointerBlockUntil&&(
      Boolean(button&&(button.id==="modal-confirm-btn"||button.id==="admin-delete-session-btn"||isSessionMutationControl(button)))||
      Boolean(event.target.closest?.("#session-table-info > summary,#session-actions-more > summary,#operations-panel > summary")));
    const spatialRepeat=identity!==null&&tableSpatialQuickGuard.isRepeat(tablePhysicalClick(event));
    if(!matched||clickThrough||spatialRepeat){event.preventDefault();event.stopImmediatePropagation();}
    if(!tablePointerGate.hasActive()){
      clearTimeout(releaseGestureTimer);releaseGestureTimer=setTimeout(releaseTableGestureGeometry,0);
    }
  },true);
  const resetTableGesture=()=>{tablePointerGate.reset();releaseTableGestureGeometry();};
  window.addEventListener("poker-screen-change",()=>{
    if(document.body.dataset.screen!=="session")resetTableGesture();
  });
  // Some browser/OS interruptions end input without dispatching pointerup.
  // Do not retain obsolete pointer identity or a hidden placeholder.
  window.addEventListener("blur",resetTableGesture);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)resetTableGesture();});
  const more=document.getElementById("session-actions-more");
  const closeMore=(focus=false)=>{
    if(!more?.open)return;
    more.open=false;
    if(focus&&!more.hidden)more.querySelector("summary")?.focus({preventScroll:true});
  };
  document.addEventListener("click",event=>{if(more?.open&&!more.contains(event.target))closeMore();});
  document.addEventListener("keydown",event=>{
    if(event.key==="Escape"&&more?.open){event.preventDefault();closeMore(true);}
  });
  more?.addEventListener("focusout",event=>{
    if(more.open&&event.relatedTarget&&!more.contains(event.relatedTarget))closeMore();
  });
  window.addEventListener("poker-screen-change",()=>{
    closeMore();
    if(document.body.dataset.screen==="session")renderLastSessionIntent();
    else clearTimeout(receiptExpiryTimer);
  });
  window.addEventListener("storage",event=>{
    if(event.key?.startsWith("poker-workflow-v1:")&&document.body.dataset.screen==="session"&&state.session){
      renderTableWorkflowControls(state.session.status==="active"&&canMutateCurrentSession());
      renderPlayers();renderLastSessionIntent();
    }
  });
  for(const archiveId of ["historical-transfers", "session-historical-transfers"]) {
    const archive = document.getElementById(archiveId);
    const archiveText = document.getElementById(`${archiveId}-content`);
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
  }
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if(more?.open&&more.contains(button)){
      closeMore(true);
      // Block a repeated tap at the former menu location, not a deliberate
      // confirmation elsewhere in the newly opened sheet.
      tableSpatialQuickGuard.note(tablePhysicalClick(event));
    }

    if (button.id === "session-sync-status-action" || button.id === "session-conflict-retry") {
      const action = button.dataset.syncAction;
      if (action === "review") {
        if (!currentScopeUsable()) return;
        const scope = accountScope(), client = scopedClient(scope);
        const currentSessionId = state.activeSessionId;
        const diagnostic = await client.readReplayDiagnostics(currentSessionId);
        const sessionId = diagnostic?.sessionId;
        if (!sessionId || diagnostic.errorKind !== "domain" || !currentScopeUsable() || scope !== accountScope() ||
            sessionId !== currentSessionId || state.activeSessionId !== sessionId) return;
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
			showNotice(t(tableFrozen()?"session.waitingForSync":"session.readOnly"), "info");
			return;
		}

    const quickPlayerId=button.dataset.sessionQuickBuyPlayer;
    if(quickPlayerId){
      const target=gameplayTarget(quickPlayerId),player=target.player();
      if(!target.inContext()||!player)return;
      const amount=readBuyInNominal(target.scope,target.sessionId);
      if(!player.in_game){
        await withDialogButton(button,()=>confirmPlayerRebuy(quickPlayerId,{initialChips:amount,allowRejoin:true}));
      }else if(!amount){
        await withDialogButton(button,configureBuyInNominal);
      }else if(Number(button.dataset.buyAmount)===amount){
        await quickBuy(quickPlayerId,amount,1,event);
      }else renderPlayers();
      return;
    }
    const sheetPlayerId=button.dataset.sessionOpenPlayer;
    if(sheetPlayerId){
      await withDialogButton(button,()=>openPlayerActionSheet(sheetPlayerId));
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
      case "session-buy-in-default-btn":
        await withDialogButton(button,configureBuyInNominal);
        break;
      case "session-undo-last-btn": {
        const {intent,operation}=currentLastIntent();
        if(pendingUndoEligibility(operation)&&intent?.entries[0].requestId===button.dataset.requestId){
          await withBusyButton(button,async()=>{
            if(operation.sync_status==="pending"){
              const scope=accountScope(),sessionId=state.activeSessionId;
              try {
                const context=await scopedClient(scope).readReverseTargetContext(sessionId);
                if(scope!==accountScope()||sessionId!==state.activeSessionId||
                  classifyReverseTarget(context.snapshot,context.commands,operation.id).kind!==REVERSE_TARGET_KINDS.PENDING_UNSENT){
                  renderLastSessionIntent();showNotice(t("notice.reverseWaitingForSync"),"info");return;
                }
              }catch{showNotice(t("error.reverseUnavailable"),"info");return;}
            }
            await confirmReverse(operation.id);
          });
        }else renderLastSessionIntent();
        break;
      }
      case "session-add-player-btn":
        await withDialogButton(button, () => confirmAddPlayer());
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
	if (tableFrozen()) return false;
	if (!state.authUiEnabled) return true;
	return Boolean(gameWritesSupported() && state.authUser && (state.authChecked || hasOfflineGrant()) && state.session?.canMutate);
}

function isSessionMutationControl(button) {
	if (
		button.hasAttribute("data-session-quick-buy-player") ||
        button.hasAttribute("data-session-open-player") ||
		button.hasAttribute("data-reverse-operation") ||
		button.hasAttribute("data-delete-expense") ||
		button.hasAttribute("data-delete-settlement-transfer")
	) return true;
	return new Set([
		"session-add-player-btn",
        "session-buy-in-default-btn",
        "session-undo-last-btn",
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


// Dialog preparation is not a write. Retain the single-open guard without a
// loading spinner or disabling the focus-restoration target behind the modal.
const dialogOpeners = new WeakSet();
async function withDialogButton(button, action) {
  if (button.disabled || dialogOpeners.has(button)) return;
  dialogOpeners.add(button);
  try {
    await action();
  } finally {
    dialogOpeners.delete(button);
  }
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

// A direct (non-durable) request is only safe if this exact table has a
// known-empty queue. The new-install online-only escape hatch is allowed only
// when no account storage could contain previously accepted local commands.
async function canDirectWriteCurrentTable(sessionId,scope) {
  const valid=()=>sessionId===state.activeSessionId&&scope===accountScope()&&canMutateCurrentSession()&&navigator.onLine!==false;
  if(!valid())return false;
  try {
    if(state.localRuntimeStatus==="available"&&currentScopeUsable()) {
      const q=await scopedClient(scope).readSessionQueueStatus(sessionId);
      if(valid()&&q&&q.pendingCount===0&&q.blockedCount===0&&!q.frozen)return true;
    } else if(valid()&&!storageMayContainCommands(scope)&&state.sessionDataSource==="server"&&state.localRuntimeStatus!=="frozen"&&
        !state.sessionPendingCount&&!state.sessionBlockedCount) return true;
  }catch(error){console.warn("Direct command queue check failed",error);}
  showNotice(t("notice.gameDataNotConfirmed"),"error");return false;
}
function durablePlayerCreationAvailable(){
  return state.localFirstSessionWritesEnabled&&canQueueOffline()&&!state.session?.onlineOnly&&state.localRuntimeStatus==="available"&&currentScopeUsable();
}
function newPlayerRequiresDurableStorage(){return state.authUiEnabled&&Boolean(state.authUser)&&state.localFirstSessionWritesEnabled;}

function chipPresets(...values) {
  return [...new Set(values.filter(x=>Number.isSafeInteger(x)&&x>0))].sort((a,b)=>a-b).map(value=>({value:String(value),label:formatNumber(value)}));
}
function chipLabel(value){const n=Number(value);return Number.isSafeInteger(n)&&n>0?formatNumber(n):"—";}

function localGameplayAvailable(){
  return shouldUseLocalFirstSessionWrites({
    enabled:state.localFirstSessionWritesEnabled&&canQueueOffline()&&!state.session?.onlineOnly&&currentScopeUsable(),
    runtimeStatus:state.localRuntimeStatus,
  });
}
function gameplayTarget(playerId){
  const scope=accountScope(),sessionId=state.activeSessionId,route=window.location.pathname;
  const inContext=()=>scope===accountScope()&&sessionId===state.activeSessionId&&route===window.location.pathname&&
    state.session?.status==="active"&&canMutateCurrentSession();
  const player=()=>state.players.find(p=>String(p.player_id||p.id)===playerId);
  return {scope,sessionId,inContext,player};
}
async function configureBuyInNominal(){
  const scope=accountScope(),sessionId=state.activeSessionId,route=window.location.pathname;
  const values=await openModal({
    title:t("session.setBuyInDefault"),description:t("session.buyInDefaultHint"),
    fields:[{name:"chips",label:t("session.chips"),type:"number",min:"1",max:String(Number.MAX_SAFE_INTEGER),required:true,
      value:String(readBuyInNominal(scope,sessionId)??"")}],
    initialFocus:"chips",confirmText:t("session.buyInDefaultSave"),
  });
  const amount=Number(values?.chips);
  if(!values||scope!==accountScope()||sessionId!==state.activeSessionId||route!==window.location.pathname||
    state.session?.status!=="active"||!canMutateCurrentSession()||!Number.isSafeInteger(amount)||amount<=0)return;
  if(saveBuyInNominal(scope,sessionId,amount)){
    renderTableWorkflowControls(true);renderPlayers();
    showNotice(t("session.buyInDefaultChanged"),"success");
  }
}
async function quickBuy(playerId,amount,count=1,pointerEvent=null){
  const target=gameplayTarget(playerId);
  if(!target.inContext()||!target.player()||readBuyInNominal(target.scope,target.sessionId)!==amount)return;
  if(!target.player().in_game){
    if(count===1)await confirmPlayerRebuy(playerId,{initialChips:amount,allowRejoin:true});
    return;
  }
  if(!localGameplayAvailable()){
    if(count===1)await confirmPlayerRebuy(playerId,{initialChips:amount});
    return;
  }
  if(!Number.isSafeInteger(amount)||amount<=0||![1,2].includes(count)||!Number.isSafeInteger(amount*count))return;
  const key=quickBuyKey(target.scope,target.sessionId,playerId,amount);
  const release=quickBuyGuard.acquire(key); if(!release)return;
  // Before any async persistence or rendering can move the row, latch the
  // coordinates of this accepted physical quick activation. Another player's
  // deliberate tap elsewhere remains available while this write is pending.
  tableSpatialQuickGuard.note(tablePhysicalClick(pointerEvent));
  renderPlayers();
  let accepted=false;
  try {
    const requestId=createRequestId();
    if(count===2){
      await commitDoubleLocalBuyIn(requestId,{sessionId:target.sessionId,playerId,amount,requestIds:[requestId,createRequestId()]});
    }else{
      await commitLocalSessionCommand(requestId,{kind:"buy_in",sessionId:target.sessionId,playerId,chips:amount,requestId,requireInGame:true});
    }
    accepted=true;
    if(target.inContext()){
      const record=readLastSessionIntent(target.scope,target.sessionId);
      const banner=document.getElementById("session-last-record");
      if(!record||record.entries.length!==count||record.entries[0].requestId!==requestId||
        !banner||banner.hidden||!banner.getClientRects().length||
        banner.dataset.intentRequestId!==requestId||Number(banner.dataset.intentCount)!==count)
        showNotice(t("session.quickBuySaved"),"success");
    }
  }catch(error){
    console.error("Quick buy-in commit failed:",error);
    if(target.inContext())showNotice(t("session.quickBuyFailed"),"error");
  }finally{
    release(accepted);
    renderPlayers();renderLastSessionIntent();
    if(accepted)setTimeout(()=>{if(target.inContext())renderPlayers();},QUICK_BUY_FEEDBACK_MS+20);
  }
}
async function openPlayerActionSheet(playerId){
  const target=gameplayTarget(playerId),player=target.player();
  if(!target.inContext()||!player)return;
  const active=!!player.in_game,amount=readBuyInNominal(target.scope,target.sessionId);
  const canDouble=active&&amount&&Number.isSafeInteger(amount*2)&&localGameplayAvailable();
  const choices=[];
  if(amount){
    choices.push({value:"standard",label:active?t("session.standardBuy",{amount:formatNumber(amount)}):`${t("session.rejoinPlayer")} · ${formatNumber(amount)}`,className:"rebuy-action"});
    if(active)choices.push({value:"double",label:t("session.doubleBuy",{amount:formatNumber(amount*2)}),
      detail:canDouble?`2 × ${formatNumber(amount)}`:t("session.quickBuyDoubleUnavailable"),disabled:!canDouble});
  }else choices.push({value:"nominal",label:t("session.setBuyInDefault")});
  choices.push({value:"other",label:t("session.otherBuy")});
  if(active&&Number(state.session.totalChips)>0)choices.push({value:"cashout",label:t("session.cashOut"),className:"cash-out-action"});
  choices.push({value:"details",label:t("session.playerDetails")});
  const result=await openModal({title:t("session.playerActionsTitle",{name:findPlayerName(playerId)}),
    modalClass:"session-player-sheet",choices,showConfirm:false});
  if(!result||!target.inContext()||!target.player())return;
  switch(result.action){
    case "nominal": await configureBuyInNominal();break;
    case "standard":
      if(active&&!target.player().in_game)return; // don't silently rejoin
      if(amount===readBuyInNominal(target.scope,target.sessionId))await quickBuy(playerId,amount);
      break;
    case "double":
      if(canDouble&&target.player().in_game&&amount===readBuyInNominal(target.scope,target.sessionId))
        await quickBuy(playerId,amount,2);
      break;
    case "other":
      if(active&&!target.player().in_game)return;
      await confirmPlayerRebuy(playerId,{allowRejoin:!active});break;
    case "cashout": if(target.player().in_game)await confirmPlayerCashOut(playerId);break;
    case "details": await loadPlayerDetail(playerId);break;
  }
}
async function confirmPlayerRebuy(playerId,{initialChips=null,allowRejoin=false}={}) {
  const player = state.players.find((item) => (item.player_id || item.id) === playerId);
  if (!playerId || !player || (!allowRejoin&&!player.in_game)) {
    showNotice(t("notice.selectPlayerAndChips"), "error");
    return;
  }

  const playerName = findPlayerName(playerId);
  const chips = initialChips;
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
    title: allowRejoin?t("session.rejoinPlayer"):t("modal.confirmBuyInTitle"),
    descriptionFromValues: v=>t("modal.confirmBuyInDescription",{chips:chipLabel(v.chips),name:playerName}),
    confirmTextFromValues: v=>t("modal.buyInCTA",{chips:chipLabel(v.chips),name:playerName}),
    confirmText: t("session.buyIn"), initialFocus:"chips",
    confirmClass: "rebuy-action",
    fields: [
      {
        name: "chips",
        label: t("session.chips"),
        type: "number",
        min: "1",
        max: String(Number.MAX_SAFE_INTEGER),
        required: true,
        presets:chipPresets(readBuyInNominal(accountScope(),sessionId)),
        value: chips > 0 ? String(chips) : "",
        placeholder: t("session.chips"),
      },
    ],
    onConfirm: async (confirmedValues) => {
      if (!stillOnGame() || (!allowRejoin&&!state.players.some(p=>String(p.player_id||p.id)===playerId&&p.in_game))) return false;
      const nextChips = Number(confirmedValues.chips);
      if (!Number.isSafeInteger(nextChips) || nextChips <= 0) {
        showNotice(t("notice.selectPlayerAndChips"), "error");
        return false;
      }
      if (!requestIDs.has(nextChips)) requestIDs.set(nextChips, createRequestId());
      const command = { sessionId, playerId, chips: nextChips, requestId: requestIDs.get(nextChips) };
      if (usedLocalFirst) {
        try {
          await commitLocalSessionCommand(command.requestId, { kind: "buy_in", ...command,requireInGame:!allowRejoin });
          return true;
        } catch (error) {
          console.error("Local buy-in commit failed:", error);
          showNotice(t("error.localSessionSaveFailed"), "error");
          return false;
        }
      }
      if (!await canDirectWriteCurrentTable(sessionId,audience)||!stillOnGame())return false;
      const result = await buyIn({...command,expectedAccount:expectedAccount()});
      if (!matchesBuyInAcknowledgement(result, command)) {
        if (stillOnGame()) {
          showNotice(result.ok ? t("error.invalidBuyInAcknowledgement") :
            describeError(result, t("error.failedBuyIn")), "error");
        }
        return false;
      }
      confirmedOperationId = result.body.operation_id;
      if(audience===accountScope())saveLastSessionIntent(audience,sessionId,{kind:"buy_in",playerId,amount:nextChips,requestIds:[command.requestId],operationIds:[confirmedOperationId]});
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
  if(!state.players.some(p=>String(p.player_id||p.id)===playerId&&p.in_game))return;
  const solePlayer=state.players.filter(p=>p.in_game).length===1;

  const sessionId = state.activeSessionId;
  const useLocalFirst = shouldUseLocalFirstSessionWrites({
    enabled: state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && currentScopeUsable(),
    runtimeStatus: state.localRuntimeStatus,
  });
  let usedLocalFirst = useLocalFirst;
  const route=window.location.pathname,audience = sessionAudience();
  const requestIDs = new Map();
  const values = await openModal({
    title: t("modal.confirmCashOutTitle"),
    descriptionFromValues:v=>`${t("modal.confirmCashOutDescription",{chips:chipLabel(v.chips),name:playerName})} ${t("modal.cashOutLimit",{chips:formatNumber(maxChips)})}`,
    confirmTextFromValues:v=>t("modal.cashOutCTA",{chips:chipLabel(v.chips),name:playerName}),
    confirmText:t("session.cashOut"),initialFocus:"chips",
    confirmClass: "cash-out-action",
    fields: [
      {
        name: "chips",
        label: t("session.chips"),
        type: "number",
        min: "1",
        max: String(maxChips),
        required: true,
        presets:solePlayer&&useLocalFirst?[{value:String(maxChips),label:t("modal.cashOutMaximum",{chips:formatNumber(maxChips)})}]:[],
        value: "",
        placeholder: t("session.chips"),
      },
    ],
    onConfirm: async (confirmedValues) => {
      if (state.activeSessionId !== sessionId || audience !== sessionAudience() || route!==window.location.pathname || !canMutateCurrentSession() ||
        !state.players.some(p=>String(p.player_id||p.id)===playerId&&p.in_game)) return false;
      const chips = Number(confirmedValues.chips);
      const fullRemainder=solePlayer&&useLocalFirst&&chips===maxChips;
      if(fullRemainder&&(state.players.filter(p=>p.in_game).length!==1||Number(state.session.totalChips)!==maxChips)){
        showNotice(t("notice.gameDataNotConfirmed"),"info");return false;
      }
      if (!playerId || !Number.isSafeInteger(chips) || chips <= 0) {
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
        if(!await canDirectWriteCurrentTable(sessionId,audience)||route!==window.location.pathname)return false;
        const res = await cashOut({ sessionId, playerId, chips, requestId,expectedAccount:expectedAccount() });
        if (!res.ok) {
          showNotice(describeError(res, t("error.failedCashOut")), "error");
          return false;
        }
        if(audience===accountScope()&&res.body?.operation_id&&res.body.request_id===requestId&&
          res.body.session_id===sessionId&&res.body.player_id===playerId&&res.body.type==="cash_out"&&res.body.chips===chips)
          saveLastSessionIntent(audience,sessionId,{kind:"cash_out",playerId,amount:chips,requestIds:[requestId],operationIds:[res.body.operation_id]});
        await refreshSessionData({ ledger: true, confirmedOperationID: res.body?.operation_id });
        return true;
      }
      try {
        await commitLocalSessionCommand(requestId, {
          kind: "cash_out",
          sessionId,
          playerId,
          chips, requestId,requireInGame:true,requireFullRemainder:fullRemainder,
        });
        return true;
      } catch (error) {
        console.error("Local cash-out commit failed:", error);
        showNotice(t("error.localSessionSaveFailed"), "error");
        return false;
      }
    },
  });
  if (!values || sessionId!==state.activeSessionId || audience!==sessionAudience()) return;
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
  const mergeCatalog=(...lists)=>{
    const merged=new Map();for(const p of lists.flat().filter(p=>p?.player_id))merged.set(p.player_id,{...merged.get(p.player_id),...p,player_name:p.player_name||p.name||p.player_id});return [...merged.values()];
  };
  let catalog=mergeCatalog(Array.isArray(saved)?saved:state.overviewPlayersAll,state.players);
  const localCatalog=readLocalPlayerCatalog(audience);
  const available = rows => {
    const inGameIds = new Set(state.players.filter(p => p.in_game).map(p => playerId(p)));
    return sortPlayersByLastActivity(rows.filter(p => !inGameIds.has(p.player_id) && (!p.localCreationSessionId || p.localCreationSessionId===sessionId)));
  };
  const availablePlayers = available(catalog);
  // Never wait on the network to open this dialog. If no roster was cached,
  // populate the already-open selector when the request succeeds, without
  // changing a typed name, selection, focus or chip count.
  const refreshed = refreshTablePlayerCatalog(audience);
  const newPlayers = new Map();
  const creationRequests = new Map();
  const localNewPlayers = new Set();
  const buyInRequests = new Map();
  let selectedName = "";
  let createdPlayer = false;
  let confirmedOperationId = "";
  const dialog = openModal({
    title: t("modal.addPlayerTitle"),
    description:t("modal.addPlayerDescription"),
    confirmTextFromValues:v=>v.player_id?t("modal.buyInCTA",{chips:chipLabel(v.chips),name:v.player_id==="__new__"?(v.name?.trim()||t("session.newPlayerOption")):(catalog.find(p=>p.player_id===v.player_id)?.player_name||findPlayerName(v.player_id))}):t("modal.addToSession"),
    confirmText:t("modal.addToSession"),initialFocus:"player_id",
    confirmClass: "rebuy-action",
    fields: [
      {
        name: "player_id",
        label: t("session.player"),
        type:"select",searchable:true,searchPlaceholder:t("session.searchPlayer"),
        value: availablePlayers.length ? "" : "__new__",
        options: [
          {value:"",label:t("session.selectPlayer")},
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
        presets:chipPresets(readBuyInNominal(audience,sessionId)),
        value: String(readBuyInNominal(audience,sessionId)??""),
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
        if(newPlayerRequiresDurableStorage()&&!durablePlayerCreationAvailable()) {showNotice(t("notice.newPlayerStorageRequired"),"error");return false;}
        const name = (confirmed.name || "").trim();
        if (!name) {
          showNotice(t("notice.enterPlayerAndBuyIn"), "error");
          return false;
        }
        // A newly created offline identity belongs to this account and must not
        // be recreated with another UUID just because its create has not replayed.
        const localRows=await localCatalog.catch(()=>[]);
        if(!stillOnGame())return false;
        catalog=mergeCatalog(catalog,localRows,state.players);
        const canonical=n=>String(n||"").normalize("NFKC").trim().replace(/\s+/g," ").toLocaleLowerCase();
        if(catalog.some(p=>canonical(p.player_name||p.name)===canonical(name))){showNotice(t("modal.chooseExistingName"),"error");return false;}
        selectedName = name;
        selectedId = newPlayers.get(name);
        if (!selectedId) {
          if (durablePlayerCreationAvailable()) {
            selectedId = createRequestId();
            localNewPlayers.add(selectedId);
            newPlayers.set(name, selectedId);
          } else {
            if(newPlayerRequiresDurableStorage()){showNotice(t("notice.newPlayerStorageRequired"),"error");return false;}
            if(!await canDirectWriteCurrentTable(sessionId,audience)||!stillOnGame())return false;
            if(!creationRequests.has(name))creationRequests.set(name,createRequestId());
            const created=await createPlayer(name,{requestId:creationRequests.get(name),expectedAccount:expectedAccount()});
            if(!created.ok||!created.body?.player_id){showNotice(describeError(created,t("error.failedCreatePlayer")),"error");return false;}
            selectedId=created.body.player_id;newPlayers.set(name,selectedId);
          }
        }
        if (!stillOnGame()) return false;
      } else {
        if(!available(catalog).some(p=>p.player_id===selectedId)||state.players.some(p=>playerId(p)===selectedId&&p.in_game)){showNotice(t("modal.chooseExistingName"),"error");return false;}
        selectedName = catalog.find((item) => item.player_id === selectedId)?.player_name || findPlayerName(selectedId);
      }

      // A retry after a network timeout is the same command, not another buy-in.
      const key = JSON.stringify([selectedId, chips]);
      if (!buyInRequests.has(key)) buyInRequests.set(key, createRequestId());
      const command = { sessionId, playerId: selectedId, chips, requestId: buyInRequests.get(key) };
      if (durablePlayerCreationAvailable()) {
        try {
          await commitLocalSessionCommand(command.requestId, { kind: "buy_in", ...command, playerName: selectedName, newPlayer: localNewPlayers.has(selectedId) });
          return true;
        } catch (error) {
          const key = error?.code === "player_already_in_game" ? "notice.playerAlreadyInGame"
            : error?.code === "player_name_conflict" ? "modal.chooseExistingName" : "error.localSessionSaveFailed";
          showNotice(t(key), "error"); return false;
        }
      }
      if(createdPlayer&&newPlayerRequiresDurableStorage()){showNotice(t("notice.newPlayerStorageRequired"),"error");return false;}
      if(!await canDirectWriteCurrentTable(sessionId,audience)||!stillOnGame())return false;
      const result = await buyIn({...command,expectedAccount:expectedAccount()});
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
  const select=document.querySelector('#modal-root select[name="player_id"]');
  function updateOptions(rows){
    if(!Array.isArray(rows)||!select?.isConnected||!stillOnGame())return;
    catalog=mergeCatalog(catalog,rows,state.players);
    const selected=select.value,choices=available(catalog);
    select.replaceChildren(new Option(t("session.selectPlayer"),""),new Option(t("session.newPlayerOption"),"__new__"),...choices.map(p=>new Option(p.player_name||p.player_id,p.player_id)));
    select.value=Array.from(select.options).some(o=>o.value===selected)?selected:"";
    select.dispatchEvent(new Event("modal-options-changed",{bubbles:true}));
    select.dispatchEvent(new Event("change",{bubbles:true}));
  }
  void localCatalog.then(updateOptions).catch(error=>console.warn("Local player catalog unavailable",error));
  void refreshed.then(updateOptions).catch(error=>console.warn("Player catalog refresh failed",error));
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
  const route=window.location.pathname;
  if (state.session?.status !== "active" || !canMutateCurrentSession()) return;
  const summary=t("session.finishReviewSummary",{
    buyIn:formatNumber(state.session.totalBuyIn),cashOut:formatNumber(state.session.totalCashOut),chips:formatNumber(state.session.totalChips),
  });
  const description=t("session.finishReviewDescription")+"\n"+summary;
  if (state.session.totalChips !== 0) {
    await openModal({title:t("session.finishReviewTitle"),modalClass:"session-finish-review",showConfirm:false,
      description:description+"\n"+t("session.finishReviewBlocked",{chips:formatNumber(state.session.totalChips)})});
    return;
  }

  const local = state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && currentScopeUsable() && state.localRuntimeStatus === "available";
  const requestId = createRequestId();
  const values = await openModal({
    title: t("session.finishReviewTitle"), description, modalClass:"session-finish-review",
    confirmText:t("session.finishReviewConfirm"), confirmClass:"results-close-bill-btn",
    onConfirm: async () => {
      if (scope !== accountScope() || state.activeSessionId !== sessionId || route!==window.location.pathname ||
        !canMutateCurrentSession()||state.session?.status!=="active"||state.session.totalChips!==0) return false;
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
        if(!await canDirectWriteCurrentTable(sessionId,scope)||scope!==accountScope()||state.activeSessionId!==sessionId)return false;
        const res = await finishSession({ sessionId, requestId,expectedAccount:expectedAccount() });
        if (!res.ok) { showNotice(describeError(res, t("error.failedFinish")), "error"); return false; }
        void refreshSessionData();
      }
      return true;
    },
  });
  if (values && scope === accountScope() && sessionId === state.activeSessionId)
    showNotice(t(local ? "notice.finishSavedOnDevice" : "notice.sessionFinished"), "success");
}

function adminTableTarget(){
  const sessionId=state.activeSessionId,scope=accountScope(),revision=state.sessionLocalRevision;
  return {sessionId,scope,revision,valid:()=>Boolean(state.adminMode&&scope===accountScope()&&sessionId===state.activeSessionId&&revision===state.sessionLocalRevision&&state.session?.id===sessionId)};
}
async function canApplyAdminChange(target){
  if(!target.valid()||!currentScopeUsable()||state.localRuntimeStatus!=="available"||navigator.onLine===false) {showNotice(t("notice.gameDataNotConfirmed"),"error");return false;}
  try {const client=scopedClient(target.scope),q=await client.readSessionQueueStatus(target.sessionId);
    if(!target.valid()||q?.pendingCount||q?.blockedCount||q?.frozen){showNotice(t("session.waitingForSync"),"info");return false;}
    return true;
  }catch{showNotice(t("notice.gameDataNotConfirmed"),"error");return false;}
}
async function confirmAdminDeleteSession(){
  const target=adminTableTarget();if(!await canApplyAdminChange(target))return;
  const confirmed=await openModal({title:t("modal.deleteSessionTitle"),description:t("modal.deleteSessionDescription"),confirmText:t("admin.deleteSession"),confirmClass:"danger"});
  if(!confirmed||!await canApplyAdminChange(target))return;
  const result=await adminDeleteSession(target.sessionId);
  if(target.scope!==accountScope())return;
  if(!result.ok){showNotice(describeError(result,t("error.failedDeleteSession")),"error");return;}
  try{await scopedClient(target.scope).deleteCleanSessionSnapshot(target.sessionId);}catch{}
  if(target.sessionId===state.activeSessionId){resetVisibleSessionState(target.sessionId);state.activeSessionId="";setScreen("lobby");pushRoute(routeToHome());}
  showNotice(t("notice.sessionDeleted"),"success");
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

async function confirmAdminUpdateSessionConfig(){
  const target=adminTableTarget();if(!await canApplyAdminChange(target))return;
  const original={...state.session};
  const values=await openModal({title:t("modal.editSessionConfigTitle"),confirmText:t("common.save"),confirmClass:"rebuy-action",
    descriptionFromValues:v=>`${t("modal.adminRateImpact")} ${formatMoney(original.totalBuyIn/original.chipRate,original.currency)} → ${Number(v.chip_rate)>0?formatMoney(original.totalBuyIn/Number(v.chip_rate),original.currency):"—"}`,
    fields:[{name:"chip_rate",label:t("session.chipRate"),type:"number",min:"1",value:original.chipRate},{name:"big_blind",label:t("session.bigBlind"),type:"number",min:"1",value:original.bigBlind}]});
  if(!values)return;
  const chipRate=Number(values.chip_rate),bigBlind=Number(values.big_blind),currency=original.currency;
  if(!Number.isSafeInteger(chipRate)||chipRate<=0){showNotice(t("notice.validChipRate"),"error");return;}
  if(!Number.isSafeInteger(bigBlind)||bigBlind<=0){showNotice(t("notice.validBigBlind"),"error");return;}
  if(!["RUB","USD"].includes(currency)||!await canApplyAdminChange(target))return;
  const r=await adminUpdateSessionConfig(target.sessionId,{chipRate,bigBlind});
  if(target.scope!==accountScope())return;
  if(!r.ok){showNotice(describeError(r,t("error.failedUpdateSessionConfig")),"error");return;}
  if(target.sessionId===state.activeSessionId)await refreshSessionData();
  showNotice(t("notice.sessionConfigUpdated"),"success");
}
async function confirmAdminDeleteSessionFinish(){
  const target=adminTableTarget();if(!await canApplyAdminChange(target))return;
  const confirmed=await openModal({title:t("modal.deleteFinishTitle"),description:t("modal.deleteFinishDescription"),confirmText:t("admin.deleteFinish"),confirmClass:"danger"});
  if(!confirmed||!await canApplyAdminChange(target))return;
  const result=await adminDeleteSessionFinish(target.sessionId);
  if(target.scope!==accountScope())return;
  if(!result.ok){showNotice(describeError(result,t("error.failedDeleteFinish")),"error");return;}
  if(target.sessionId===state.activeSessionId)await refreshSessionData();showNotice(t("notice.finishDeleted"),"success");
}

async function confirmReverse(operationId) {
  const scope = accountScope(), sessionId = state.activeSessionId;
  const route=window.location.pathname;
  const stillOnTable = () => scope === accountScope() && sessionId === state.activeSessionId && window.location.pathname===route && canMutateCurrentSession();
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
  const currentOperation=state.operations.find(op=>op.id===operation.id||
    (operation.request_id&&op.request_id===operation.request_id))||
    (operation.request_id&&readLastSessionIntent(scope,sessionId)?.entries.some(e=>e.requestId===operation.request_id)
      ? currentLastIntent().operation:null);
  if(!currentOperation||currentOperation.type!==operation.type||currentOperation.player_id!==operation.player_id||
    Number(currentOperation.chips)!==Number(operation.chips)){showNotice(t("error.reverseUnavailable"),"error");return;}
  operationId=currentOperation.id;

  if (!shouldUseLocalFirstSessionWrites({
    enabled: state.localFirstSessionWritesEnabled && canQueueOffline() && !state.session?.onlineOnly && currentScopeUsable(),
    runtimeStatus: state.localRuntimeStatus,
  })) {
    if(!await canDirectWriteCurrentTable(sessionId,scope)||!stillOnTable())return;
    const requestId=createRequestId();
    const res = await reverseOperation({operationId,sessionId,requestId,expectedAccount:expectedAccount()});
    if (!res.ok) {
      showNotice(describeError(res, t("error.failedReverse")), "error");
      return;
    }
    noteSessionIntentUndone(scope,sessionId,operation);
    await refreshSessionData({ ledger: true, confirmedOperationID: res.body?.operation_id });
    renderLastSessionIntent();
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
      noteSessionIntentUndone(scope,sessionId,operation);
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
  if (classification.kind === REVERSE_TARGET_KINDS.DEPENDENT_COMMANDS) { showNotice(t("notice.reverseDependent"),"info"); return; }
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
    noteSessionIntentUndone(scope,sessionId,operation);renderLastSessionIntent();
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
