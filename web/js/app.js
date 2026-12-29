import {
	buyIn,
	cashOut,
	clearAdminAccountPlayer,
	cancelTelegramChallenge,
	completeTelegramChallenge,
	createTelegramChallenge,
  createPlayer, finishSession,
	getAccount,
	getAccountAvailablePlayers,
	getAdminAccounts,
	getAuthConfig,
	getTelegramChallengeStatus,
  getCurrentUser,
  getUnlinkedPlayers,
	login,
	logout,
	register,
	replaceAdminAccountPlayer,
  unlinkTelegram,
  reverseOperation,
	startSession,
  tableEventsURL,
	selectAccountPlayer,
} from "./api.js";
import {
	accountRequiresOnboarding,
	buildPlayerSelection,
	ownershipConflictRequiresRefresh,
	playerContext,
} from "./account-ownership-ui.js";
import { getLanguage, initI18n, onLanguageChange, setLanguage, t } from "./i18n.js";
import { initializeLocalDatabase, scopedClient, currentScopeUsable, markLocalStorageFailure, noteRestoredStorageScope, rememberLocalPlayer, adoptStorageAfterAcknowledgement, STORAGE_INSTANCE_PREFIX, storagePageSuspended, suspendScopedLocalStorage, resumeScopedLocalStorage } from "./scoped-local-db.js";
import { readLegacyOutboxCount } from "./offline-db.js";
import { accountScope, canReplay, canQueueOffline, gameWritesSupported, readOfflineGrant, restoreOfflineIdentity, saveOfflineGrant, OFFLINE_GRANT_KEY, expectedAccount, hasOfflineGrant } from "./offline-identity.js";
import { createOutboxReplay, sendPersistedCommand } from "./offline-sync.js";
import { currentUserFromResult } from "./network-contract.js";
import { SESSION_REPLAY_REQUEST_EVENT } from "./session-projection.js";
import { resolveLocalFirstSessionWrites } from "./rollout.js";
import { state } from "./state.js";
import { standardBuyInForBlind } from "./session-workflow.js";
import { quietActiveTableSync } from "./sync-status.js";
import {
  beginTelegramAuthAttempt,
  clearTelegramAuthAttempt,
  consumeTelegramAuthAttempt,
} from "./telegram-auth-flow.js";
import {
  clearTelegramBotChallenge,
  loadTelegramBotChallenge,
  saveTelegramBotChallenge,
  telegramChallengeAction,
  telegramAppURI,
} from "./telegram-bot-login.js";
import {
  applyLatestSessionDefaults,
  firstActiveSessionId,
  initSessionsFilter,
  loadSessions,
  renderSessions,
  syncSelect,
} from "./ui/lobby.js";
import {
  loadPlayerDetail,
  applyPlayersOverviewFilter,
  loadPlayersOverview,
  openPlayersStats,
  renderPlayerDetail,
  renderPlayers,
  renderPlayersOverview,
  renderPlayersStatsPage,
  sortOverviewPlayers,
} from "./ui/player.js";
import {
  initSessionActions,
  startLocalSession,
  rehydrateOpenSession,
  openSession,
  openSessionResults,
  reconcileReplayedSessionCommand,
  refreshOpenSession,
  renderActionPlayerOptions,
  renderExpenseForm,
  renderExpenses,
  renderOperations,
  renderSession,
  renderSessionSyncStatus,
  refreshSessionQueueUI,
  renderSettlement,
} from "./ui/session.js";
import { initBlindsClock, openBlindsClock, renderBlindsClock } from "./ui/blinds.js";
import {
  describeError,
  escapeHtml,
  openModal,
  playerId,
  pushRoute,
  replaceRoute,
  routeToAccount,
  routeToHome,
  setScreen,
  showNotice,
  renderTableConnectionPresentation,
} from "./utils.js";

// Aggregate indicator is deliberately independent of the table's own queue.
const ru = (r,e) => getLanguage()==="en" ? e : r;
function renderGlobalSync() {
  try {
  const bar=document.getElementById("global-sync-bar"), label=document.getElementById("global-sync-status");
  const detail=document.getElementById("global-sync-detail"), review=document.getElementById("global-sync-review"), retry=document.getElementById("global-sync-retry");
  if(!bar||!label||!detail||!review||!retry)return;
  bar.dataset.compact="false";
  bar.hidden=!state.authUser;
  label.textContent="";detail.textContent="";detail.hidden=true;review.hidden=true;retry.hidden=true;
  review.dataset.sessionId="";
  if(bar.hidden)return;
  if(!currentScopeUsable()){label.textContent=ru("Офлайн-хранилище не готово","Offline storage not ready");return;}
  const rows=state.outboxSessionStatuses || [];
  const pending=rows.reduce((n,r)=>n+r.pendingCount,0), blocked=rows.reduce((n,r)=>n+r.blockedCount,0);
  const frozen=state.localRuntimeStatus==="frozen", offline=navigator.onLine===false || state.apiReachable!==true;
  const anyTableFrozen=rows.some(r=>r.frozen);
  const authBlocked=rows.some(r=>r.frozen&&r.errorKind==="authorization");
  const onSessionScreen=document.body.dataset.screen==="session";
  const onTableRoute=isSessionRoute();
  const confirmed=Date.parse(state.sessionLastConfirmedAt||"");
  const checkedAt=Number.isFinite(confirmed)
    ? new Date(confirmed).toLocaleTimeString(getLanguage()==="en"?"en-GB":"ru-RU",{hour:"2-digit",minute:"2-digit",hour12:false}) : "";
  const grant=readOfflineGrant(), grantExpiring=grant && grant.expires-Date.now()<2*3600000;
  // A connected table can use the regular twenty-second ledger polls even
  // when its event stream is unavailable. Two missed polls plus margin is
  // a stale view; an empty global queue does not prove a checked ledger.
  const tableFresh=!onTableRoute || Boolean(state.session && state.sessionDataSource==="server" &&
    state.sessionRefreshStatus==="fresh" && !state.session.localStartPending && !state.session.localFinishPending &&
    (state.session.status!=="active" || (Number.isFinite(confirmed)&&Date.now()-confirmed<=45_000)));
  const clean=state.localRuntimeStatus==="available" && !state.localStorageLossDetected &&
    state.outboxQueueKnown && !blocked && !pending && !offline && !anyTableFrozen && !authBlocked && !grantExpiring && tableFresh;
  bar.dataset.compact=String(clean);
  // Healthy state occupies no persistent UI. Readiness remains in Profile
  // and is also available directly whenever this warning bar returns.
  if(clean||quietActiveTableSync(state,{
    onSessionScreen,online:navigator.onLine!==false,scopeUsable:currentScopeUsable(),grantExpiring,
  })){bar.hidden=true;return;}
  if(state.localStorageLossDetected) label.textContent=ru("Локальная база изменилась. Старые записи могут быть утрачены; ввод приостановлен.","Local database changed. Previous entries may be lost; writes paused.");
  else if(frozen) label.textContent=t("sync.globalStorageFrozen");
  else if(state.localRuntimeStatus!=="available") label.textContent=ru("Офлайн-хранилище не готово","Offline storage not ready");
  else if(!state.outboxQueueKnown) label.textContent=ru("Очередь ещё не проверена","Outbox not checked yet");
  else if(blocked) label.textContent=t("sync.globalBlocked",{count:blocked});
  else if(anyTableFrozen) label.textContent=t("sync.globalBlocked",{count:rows.filter(r=>r.frozen).length});
  else if(pending) label.textContent=t("sync.globalPending",{count:pending});
  else if(offline) label.textContent=t("sync.globalOffline");
  else if(!tableFresh) label.textContent=ru("Данные игры требуют сверки","Game data needs verification");
  else if(grantExpiring) label.textContent=ru("Офлайн-доступ скоро истечёт","Offline access expires soon");
  else label.textContent=ru("Нужно подтвердить вход","Sign-in must be verified");
  const currentRow=rows.find(r=>r.sessionId===state.activeSessionId);
  const currentDomain=onSessionScreen && currentRow?.frozen && currentRow.errorKind==="domain";
  const parts=[];
  if(checkedAt&&onTableRoute) parts.push(t("sync.globalConfirmed",{time:checkedAt}));
  if(onTableRoute && !tableFresh && (pending||blocked||offline)) parts.push(ru("Данные игры ещё не сверены","Game data not verified yet"));
  if(onTableRoute&&!tableFresh&&state.session?.status==="active"&&!state.tableStreamHealthy&&!offline&&!currentDomain) parts.push(ru("Проверяем связь с игрой","Checking live connection"));
  if(authBlocked) parts.push(ru("Нужно подтвердить вход","Sign-in must be verified"));
  if(grantExpiring&&label.textContent!==ru("Офлайн-доступ скоро истечёт","Offline access expires soon")) parts.push(ru("Офлайн-доступ скоро истечёт","Offline access expires soon"));
  detail.textContent=parts.join(" · "); detail.hidden=!parts.length;
  // Current domain conflicts expose their own review/retry in the table
  // card. Check the static markup, because queue refresh updates this
  // aggregate strip before the local card has been re-rendered.
  const currentReview=currentDomain && !frozen && !!document.getElementById("session-conflict-retry");
  const globalRows=currentReview?rows.filter(r=>r.sessionId!==state.activeSessionId):rows;
  const target=globalRows.find(r=>r.frozen)||globalRows.find(r=>r.pendingCount>0);
  const otherTrouble=globalRows.some(r=>r.pendingCount||r.blockedCount||r.frozen);
  review.hidden=!target;review.dataset.sessionId=target?.sessionId||"";
  retry.hidden=!(frozen||blocked||pending||offline||anyTableFrozen||!state.outboxQueueKnown||!tableFresh||state.localRuntimeStatus!=="available") ||
    Boolean(currentReview&&!otherTrouble&&!authBlocked&&!offline&&state.outboxQueueKnown&&state.localRuntimeStatus==="available");
  retry.textContent=authBlocked?ru("Войти","Sign in"):t("sync.retry");
  } finally {renderTableConnectionPresentation(state);}
}

async function retryGlobalSync() {
  const scope=accountScope();
  if(!currentScopeUsable())return;
  if(state.localRuntimeStatus==="frozen"){
    try {
      if(!await initializeLocalDatabase({recover:true}) || scope!==accountScope())return;
      await refreshQueueSummary(scope);
      subscribeToTableChanges(scope);
    }catch{return;}
  }
  if(state.outboxSessionStatuses.some(r=>r.frozen&&r.errorKind==="authorization")){
    // Explicit user action: credentials must be verified; do not automatically
    // release a repeatedly rejected account just by pressing Retry.
    state.authMode="login";state.authLoginOpen=true;
    await openAccount();
    if(state.authUser)showNotice(ru("Выйдите из аккаунта и войдите снова. Локальная очередь останется на устройстве.","Sign out and sign in again. Your queued entries stay on this device."),"info");
    return;
  }
  await refreshRemoteState({reason:"manual",force:true});
  if(scope===accountScope())void sessionOutboxReplay.requestReplay({allowEarlyRetry:true});
}
function initGlobalSync(){
  document.getElementById("global-sync-review")?.addEventListener("click",e=>{
    const id=e.currentTarget.dataset.sessionId;
    if(id && currentScopeUsable())void openSession(id);
  });
  document.getElementById("global-sync-retry")?.addEventListener("click",()=>void retryGlobalSync());
  for(const id of ["offline-preflight-btn","account-offline-preflight-btn"]) document.getElementById(id)?.addEventListener("click",()=>void openOfflinePreflight());
  for(const type of ["online","offline","poker-screen-change","poker-storage-failed"])window.addEventListener(type,()=>{renderGlobalSync();if(type==="poker-storage-failed")refreshSessionQueueUI();});
  document.addEventListener("visibilitychange",renderGlobalSync);
  onLanguageChange(renderGlobalSync);
  renderGlobalSync();
}
function exportableCommand(command) {
  // Scope is checked before and after collecting; no credentials, cookies,
  // raw response bodies, private app state, or other users' records.
  const pick=(value,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(value||{},k)).map(k=>[k,value[k]]));
  return {...pick(command,["session_id","request_id","kind","sequence","created_at","status","attempts","last_attempt_at","last_error_kind"]),
    payload:pick(command.payload,["session_id","request_id","client_id","player_id","name","chips","target_operation_id","chip_rate","big_blind","default_buy_in_chips","currency"])};
}
async function openOfflinePreflight() {
  const scope=accountScope();if(!currentScopeUsable()||!scope.startsWith("account:"))return;
  if(document.getElementById("offline-preflight-dialog")?.open)return;
  const dialog=document.createElement("dialog");dialog.id="offline-preflight-dialog";dialog.className="modal";
  const title=document.createElement("h3");title.id="offline-preflight-heading";title.textContent=t("sync.preflight");
  dialog.setAttribute("aria-labelledby",title.id);
  const info=document.createElement("p"), storage=document.createElement("p"), journalInfo=document.createElement("p"), warning=document.createElement("p"), actions=document.createElement("div");actions.className="modal-actions";
  warning.textContent=ru("Не очищайте данные сайта и не удаляйте приложение, пока очередь не пуста. Экспорт — резервная копия журнала, не подтверждение записи на сервере.","Do not clear site data or uninstall while entries are queued. Export is a journal copy, not proof of a server write.");
  function button(text,fn){const b=document.createElement("button");b.type="button";b.className="secondary";b.textContent=text;b.onclick=fn;actions.append(b);return b;}
  button(ru("Закрыть","Close"),()=>dialog.close());
  const persistButton=button(ru("Защитить локальные данные","Request persistent storage"),async()=>{
    if(scope!==accountScope())return;
    try{await navigator.storage?.persist?.();}catch{}
    await showStorage();
  });
  persistButton.hidden=typeof navigator.storage?.persist!=="function";
  const adoptButton=button(ru("Принять новую базу","Accept replacement database"),async()=>{
    if(scope!==accountScope()||!state.localStorageLossDetected)return;
    if(!window.confirm(ru("Это НЕ восстановление старой очереди. Если браузер удалил прежнюю базу, её записи могут быть утрачены. Подтверждаете использование обнаруженной базы?","This does NOT restore the previous queue. If the browser removed it, entries may have been lost. Accept the discovered database?")))return;
    try{if(await adoptStorageAfterAcknowledgement(scope)){await refreshQueueSummary(scope);dialog.close();void retryGlobalSync();}}catch{journalInfo.textContent=ru("Не удалось проверить новую базу.","Cannot verify replacement database.");}
  });
  adoptButton.hidden=!state.localStorageLossDetected;
  const exportButton=button(ru("Скачать журнал очереди","Download queued journal"),async()=>{
    if(scope!==accountScope()||!currentScopeUsable())return;
    try {
      const records=await scopedClient(scope).readOutboxSessionJournal();
      if(scope!==accountScope()||!currentScopeUsable()||!dialog.open)return;
      const payload={version:1,exported_at:new Date().toISOString(),tables:records.map(r=>({session_id:r.snapshot?.session_id||r.commands?.[0]?.session_id,commands:(r.commands||[]).map(exportableCommand)}))};
      const url=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:"application/json"}));
      const a=document.createElement("a");a.href=url;a.download="poker-pending-journal.json";a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    } catch {journalInfo.textContent=ru("Очередь не удалось прочитать; ничего не удалено.","Cannot read queue; nothing deleted.");}
  });
  dialog.append(title,info,storage,journalInfo,warning,actions);document.body.append(dialog);
  const tick=()=>{if(scope!==accountScope()||!currentScopeUsable()){dialog.close();return;}const grant=readOfflineGrant();const mins=Math.max(0,Math.floor(((grant?.expires||Date.now())-Date.now())/60000));info.textContent=ru(`До истечения офлайн-доступа: ${Math.floor(mins/60)} ч ${mins%60} мин.`,`Offline access expires in ${Math.floor(mins/60)} h ${mins%60} min.`);journalInfo.textContent=state.outboxQueueKnown?ru(`В очереди: ${state.sessionPendingCount+state.sessionBlockedCount}.`,`Queued: ${state.sessionPendingCount+state.sessionBlockedCount}.`):ru("Состояние очереди неизвестно.","Outbox state unknown.");exportButton.disabled=false;};
  async function showStorage(){
    try{const [estimate,persisted]=await Promise.all([navigator.storage?.estimate?.(),navigator.storage?.persisted?.()]);
      if(scope!==accountScope()||!dialog.open)return;
      storage.textContent=ru("Хранилище: ","Storage: ")+(persisted?ru("защищено по возможности","persistent"):ru("браузер может очистить данные","browser may evict data"))+(estimate?.quota?ru(`. Использовано ${Math.round((estimate.usage||0)/1048576)} из ${Math.round(estimate.quota/1048576)} МБ.`,`. Used ${Math.round((estimate.usage||0)/1048576)} of ${Math.round(estimate.quota/1048576)} MB.`):"");
    }catch{storage.textContent=ru("Браузер не сообщил состояние хранилища.","Storage availability unavailable.");}
  }
  const interval=setInterval(tick,1000);dialog.addEventListener("close",()=>{clearInterval(interval);dialog.remove();},{once:true});
  dialog.showModal();tick();void showStorage();
}
function makeReplay(scope) {
const client = scopedClient(scope);
return createOutboxReplay({
  store: {
    claimNextReplayCommand: client.claimNextReplayCommand,
    retryOutboxCommand: client.retryOutboxCommand,
    blockOutboxCommand: client.blockOutboxCommand,
    countPendingAndBlockedCommands: client.countPendingAndBlockedCommands,
    readReplayDiagnostics: client.readReplayDiagnostics,
    listOutboxSessionStatuses: client.listOutboxSessionStatuses,
  },
  send: async (command) => {
    // An identity/capability check can be in flight after an IDB claim.
    // No HTTP request was made: release via retry, never invent a server 401.
    if (storagePageSuspended() || !canReplay() || accountScope() !== scope)
      return { ok: false, status: 0, errorKind: "network" };
    let result = await sendPersistedCommand(command, expectedAccount(),
      { startSession, createPlayer, finishSession, buyIn, cashOut, reverseOperation },
      { timestampVersion: state.serverOfflineTimestampVersion });
    if (result.status === 404 && !result.body?.error && !(command.kind === "start_session" && command.payload?.default_buy_in_chips !== undefined)) {
      // Old deployment has no versioned routes. Keep the command intact.
      state.serverOfflineVersion = 0;
      state.serverOfflineTimestampVersion = null;
      const warning = document.getElementById("incompatible-server-warning");
      if (warning) warning.hidden = false;
      result = { ...result, ok: false, status: 503, errorKind: "server" };
    }
    console.info("session_replay_attempt", {
      request_id: command.request_id,
      command_kind: command.kind,
      session_id: command.session_id,
      attempt: command.attempts + 1,
      acknowledgement_result: result.ok ? "accepted" : result.errorKind,
      idempotent_replay: result.body?.idempotent_replay === true,
    });
    return result;
  },
  reconcile: async (command,result) => {
    const ok=await reconcileReplayedSessionCommand(command,result,client,scope);
    if (ok && command.kind === "create_player" && scope === accountScope())
      rememberLocalPlayer({player_id:command.payload.client_id,name:command.payload.name},scope);
    return ok;
  },
  isActive: () => !storagePageSuspended() && document.visibilityState !== "hidden" && canReplay() && accountScope() === scope,
  onStatus: ({
    status,
    pendingCount,
    blockedCount,
    lastSuccessfulReplayAt,
    errorDetails,
    sessionStatuses = [],
  }) => {
    if (storagePageSuspended() || accountScope() !== scope) return;
    const currentWasQueued=state.outboxSessionStatuses?.some(r=>r.sessionId===state.activeSessionId&&(r.pendingCount||r.blockedCount));
    state.sessionReplayStatus = status;
    state.sessionPendingCount = pendingCount;
    state.sessionBlockedCount = blockedCount;
    state.sessionLastSuccessfulReplayAt = lastSuccessfulReplayAt;
    state.sessionReplayError = errorDetails;
    state.outboxSessionStatuses = sessionStatuses;
    state.outboxQueueKnown = true;
    renderGlobalSync();
    refreshSessionQueueUI();
    if (status === "authorization_blocked") void recoverAuthAfterReplay(scope,sessionStatuses);
    if (state.activeSessionId && !sessionStatuses.some(row=>row.sessionId===state.activeSessionId&&(row.pendingCount||row.blockedCount)) && state.sessionDataSource === "cache") {
      const revision=JSON.stringify([scope,state.activeSessionId,state.sessionLocalRevision]);
      if(currentWasQueued||refreshAfterQueueRevision!==revision){refreshAfterQueueRevision=revision;void refreshOpenSession();}
    }
  },
});

}
let replayScope = "";
let refreshAfterQueueRevision="";
let replay = null;
function getReplay() {
  if (storagePageSuspended() || !canReplay()) return null;
  const scope = accountScope();
  if (replayScope !== scope || !replay) { replay?.dispose(); replay = makeReplay(scope); replayScope = scope; }
  return replay;
}
const sessionOutboxReplay = { requestReplay: (options) =>
  (getReplay()?.requestReplay(options) || Promise.resolve()).catch(localStorageFailed) };

let replayLifecycleInitialized = false;
let remoteRefreshLifecycleInitialized = false;
let remoteRefreshPromise = null;
let lastVisibleRefreshAt = 0;
const VISIBLE_REFRESH_INTERVAL_MS = 15_000;

document.addEventListener("DOMContentLoaded", () => {
  void bootstrapApplication();
});

async function bootstrapApplication() {
  try {
    window.pokerStartup?.setPhase("bootstrap");
    initI18n();
    registerAppShellServiceWorker();
    if (restoreOfflineIdentity()) noteRestoredStorageScope();
    watchGrantExpiry();
    initGlobalSync();
    initializeForegroundStorageLifecycle();
    if(!storagePageSuspended())void readLegacyOutboxCount().then(count => {
      const legacy = document.getElementById("legacy-outbox-warning");
      if (legacy && count > 0) legacy.hidden = false;
    });
    initializeLocalRuntime();
    applyUiFeatureFlags();
    initPlayersSort();
    initPlayersOverviewFilters();
    initSessionsFilter();
    initAuth();
    initTelegramAuthRecovery();
    initAccountPanel();
    initGuestPlayerSelect();
    initSessionActions();
    initBlindsClock();
    initLanguageSelect();
    onLanguageChange(renderCurrentLanguage);

    window.addEventListener("popstate", () => {
      void openInitialRoute({ fromHistory: true }).catch((error) => {
        window.pokerStartup?.fail("bootstrap", error, { phase: "route_change" });
      }).finally(syncTableEvents);
    });

    const openButton = document.getElementById("open-workspace-btn");
    const sessionSelect = document.getElementById("active-session-select");
    if (openButton && sessionSelect) {
      openButton.addEventListener("click", async () => {
        let sessionId = sessionSelect.value;
        if (!sessionId) {
          sessionId = firstActiveSessionId();
        }

        if (!sessionId) {
          showNotice(t("notice.noSession"), "info");
          return;
        }

        await openSession(sessionId);
      });
    }

    const startForm = document.getElementById("start-session-form");
    const startToggle = document.getElementById("start-session-toggle");
    renderStartChipRateLabel();
    applyLatestSessionDefaults();
    if (startForm && startToggle) {
      const handleStartSession = async (event) => {
        event.preventDefault();
				if (state.authUiEnabled && (!state.authUser || !gameWritesSupported())) {
					showNotice(t("error.unauthorized"), "error");
					return;
				}



        const currency = defaultCurrency();
        const initialBlind = defaultStartNumber("big_blind", 1);
        const values = await openModal({
          title: t("modal.startTitle"),
          confirmText: t("lobby.startSession"),
          confirmClass: "rebuy-action",
          fields: [
            {
              name: "chip_rate",
              label: t("lobby.chipRate", { currencySymbol: currencySymbol() }),
              type: "number",
              min: 1, max: Number.MAX_SAFE_INTEGER, required: true,
              value: defaultStartNumber("chip_rate", 1),
            },
            {
              name: "big_blind",
              label: t("lobby.bigBlind"),
              type: "number",
              min: 1,
              max: Number.MAX_SAFE_INTEGER,
              required: true,
              value: initialBlind,
            },
            {
              name: "default_buy_in_chips",
              label: t("lobby.defaultBuyIn"),
              type: "number", min: 1, max: Number.MAX_SAFE_INTEGER, required: true,
              value: standardBuyInForBlind(initialBlind) ?? "",
              suggestFrom: { name: "big_blind", calculate: standardBuyInForBlind },
            },
          ],
        });
        if (!values) return;

        const chipRate = Number(values.chip_rate);
        const bigBlind = Number(values.big_blind);
        const defaultBuyInChips = Number(values.default_buy_in_chips);
        if (!Number.isSafeInteger(chipRate) || chipRate <= 0) {
          showNotice(t("notice.validChipRate"), "error");
          return;
        }
        if (!Number.isSafeInteger(bigBlind) || bigBlind <= 0) {
          showNotice(t("notice.validBigBlind"), "error");
          return;
        }

        if (!Number.isSafeInteger(defaultBuyInChips) || defaultBuyInChips <= 0) {
          showNotice(t("notice.validDefaultBuyIn"), "error");
          return;
        }
        if (!gameWritesSupported()) return;
        if (state.authUser && canQueueOffline() && currentScopeUsable() && state.localFirstSessionWritesEnabled && state.localRuntimeStatus === "available") {
          try {
            await startLocalSession({ chipRate, bigBlind, defaultBuyInChips, currency });
            showNotice(t("notice.sessionStarted"), "success");
          } catch (error) {
            console.error(error);
            showNotice(t("error.localSessionSaveFailed"), "error");
          }
          return;
        }
        if(state.authUiEnabled && state.localFirstSessionWritesEnabled){
          showNotice(ru("Нельзя начать новую игру без надёжного локального хранилища. Проверьте готовность к офлайну.","Cannot start a new game without reliable local storage. Check offline readiness."),"error");
          return;
        }
        const res = await startSession({ chipRate, bigBlind, defaultBuyInChips, currency });
        if (!res.ok || !res.body?.session_id) {
          showNotice(describeError(res, t("error.failedStartSession")), "error");
          return;
        }

        await Promise.all([loadSessions(), loadPlayersOverview()]);
        applyLatestSessionDefaults({ force: true });
        await openSession(res.body.session_id);
        showNotice(t("notice.sessionStarted"), "success");
      };

      startToggle.addEventListener("click", handleStartSession);
      startForm.addEventListener("submit", handleStartSession);
    }

    showInitialRouteShell();
    initializeRemoteRefreshLifecycle();
    window.pokerStartup?.ready();
    // Route rendering does not wait for authentication or the network.
    void (async () => {
      if (!storagePageSuspended() && currentScopeUsable()) await openInitialRoute({ cacheOnly: true });
      void refreshRemoteState({ reason: "startup", force: true });
    })().catch(() => { void refreshRemoteState({ reason: "startup", force: true }); });
    window.addEventListener("storage", (event) => {
      if (event.key===STORAGE_INSTANCE_PREFIX+accountScope()){location.reload();return;}
      if (event.key !== null && event.key !== OFFLINE_GRANT_KEY) return;
      if ((state.authUser?.id && !hasOfflineGrant()) || (!state.authUser && event.newValue)) {
        // Another tab logged out or switched accounts. Never render its old view.
        location.reload();
      }
    });
    // The online event misses captive portals and partially broken connections.
    window.setInterval(() => {
      if (storagePageSuspended() || document.visibilityState !== "visible") return;
      expireStaleView();
      // Healthy sessions already receive table events. Only poll to recover
      // from an outage (including networks reporting "online" incorrectly).
      if (navigator.onLine !== false && (!state.authChecked || state.apiReachable !== true || (state.authUiEnabled && state.serverOfflineVersion !== 1) || state.sessionRefreshStatus === "failed"))
        void refreshRemoteState({ reason: "periodic" });
      checkTableStream();
      renderGlobalSync();
    }, VISIBLE_REFRESH_INTERVAL_MS);
  } catch (error) {
    window.pokerStartup?.fail("bootstrap", error, { fatal: true, phase: "bootstrap" });
  }
}

let grantExpiryTimer = null;
let grantOwner = "";
function watchGrantExpiry() {
  clearTimeout(grantExpiryTimer);
  const grant = readOfflineGrant();
  grantOwner = grant?.id || "";
  if (grant) grantExpiryTimer = setTimeout(expireStaleView, Math.max(1, grant.expires - Date.now() + 1));
}
function expireStaleView() {
  if (!grantOwner || !state.authUser || grantOwner !== state.authUser.id) return;
  if (hasOfflineGrant()) { watchGrantExpiry(); return; }
  grantOwner = "";
  state.authUser = null; state.authChecked = false; state.adminMode = false;
  state.serverOfflineVersion = null;
  state.serverOfflineTimestampVersion = null;
  clearLocalAudienceView(); renderAuthPanel(); syncAdminMode();
  if (navigator.onLine !== false) void refreshRemoteState({ reason: "expired", force: true });
}

function showInitialRouteShell() {
  const [, section, rawId, subSection] = window.location.pathname.split("/");
  if (section === "session" && rawId && subSection === "results") return setScreen("results");
  if (section === "session" && rawId) return setScreen("session");
  if (section === "player" && rawId) return setScreen("player");
  if (section === "players" && rawId === "stats") return setScreen("players-stats");
  if (section === "profile") return setScreen("account");
  if (section === "blinds") return setScreen("blinds");
  return setScreen("lobby");
}

let lobbyLoadPromise = null;

function loadLobbyData(options = {}) {
  if (options.cacheOnly) return Promise.all([loadSessions(options),loadPlayersOverview(options)]);
  if (lobbyLoadPromise) return lobbyLoadPromise;
  lobbyLoadPromise = Promise.all([loadSessions(options), loadPlayersOverview(options)])
    .finally(() => { lobbyLoadPromise = null; });
  return lobbyLoadPromise;
}

let currentTableStream = null;
let tablePollAt=0, tablePollFlight=null, tableStreamGeneration=null;
const TABLE_STREAM_TIMEOUT_MS=18_000, TABLE_COHERENT_POLL_MS=20_000;
function checkTableStream() {
  if (storagePageSuspended() || document.visibilityState==="hidden" || navigator.onLine===false || !state.activeSessionId || state.session?.status!=="active" || !isSessionRoute()) return;
  const now=Date.now(), stream=currentTableStream;
  const healthy=Boolean(stream?.lastEvidence && now-stream.lastEvidence<TABLE_STREAM_TIMEOUT_MS);
  state.tableStreamHealthy=healthy;
  // Poll coherently even if heartbeat frames arrive: a notification can be
  // lost without disconnect. Never use three independent API reads.
  const seenConfirmed=Date.parse(state.sessionLastConfirmedAt||"")||0;
  const lastCheck=Math.max(tablePollAt,seenConfirmed);
  if ((!healthy || now-lastCheck >= TABLE_COHERENT_POLL_MS) && now-tablePollAt>=TABLE_COHERENT_POLL_MS && !tablePollFlight) {
    tablePollAt=now;
    tablePollFlight=Promise.resolve(refreshOpenSession()).catch(()=>{}).finally(()=>{tablePollFlight=null;renderGlobalSync();});
  }
  if(stream && !healthy && now-stream.openedAt>=TABLE_STREAM_TIMEOUT_MS) {
    stream.source.close();clearTimeout(stream.retry);currentTableStream=null;syncTableEvents();
  }
  renderGlobalSync();
}

function syncTableEvents() {
  const match = /^\/session\/([^/]+)(?:\/results)?$/.exec(window.location.pathname);
  const sessionId = state.activeSessionId;
  const guestId = state.authUser ? "" : state.guestPlayerId;
  const screen = document.body.dataset.screen;
  const key = match && sessionId && match[1] === encodeURIComponent(sessionId) &&
      state.session?.id === sessionId && state.session?.status === "active" &&
      (screen === "session" || screen === "results") &&
      !storagePageSuspended() && document.visibilityState !== "hidden" && navigator.onLine !== false &&
      typeof window.EventSource === "function"
    ? JSON.stringify([sessionId, guestId, authIdentity()])
    : null;

  if (currentTableStream?.key === key) return;
  if (tableStreamGeneration!==key) { tableStreamGeneration=key;tablePollAt=0; }
  state.tableStreamHealthy=false;
  if (currentTableStream) {
    clearTimeout(currentTableStream.retry);
    currentTableStream.source.close();
  }
  currentTableStream = null;
  if (!key) return;

  const source = new EventSource(tableEventsURL(sessionId, guestId));
  const stream = { key, source, running: false, pending: null, retry: null, failures: 0, openedAt:Date.now(),lastEvidence:0 };
  currentTableStream = stream;

  async function drain() {
    if (stream.running || currentTableStream !== stream) return;
    stream.running = true;
    try {
      while (stream.pending && currentTableStream === stream) {
        const signal = stream.pending;
        stream.pending = null;
        // The stream only invalidates local data. Reads still check permissions.
        const result = await refreshOpenSession({
          ledger: signal.kind === "ledger",
          confirmedOperationID: signal.operation_id,
        });
        if (result?.status === "failed" && currentTableStream === stream) {
          if (stream.pending) continue;
          if (stream.failures < 3) {
            stream.failures++;
            stream.pending = signal;
            stream.retry = window.setTimeout(() => {
              stream.retry = null;
              void drain();
            }, 1000 * 2 ** (stream.failures - 1));
          }
          break;
        }
        stream.failures = 0;
      }
    } catch (error) {
      console.warn("Table update could not be applied", error);
    } finally {
      stream.running = false;
      if (state.session?.status !== "active") syncTableEvents();
    }
  }

  const evidence=()=>{if(currentTableStream===stream){stream.lastEvidence=Date.now();state.tableStreamHealthy=true;renderGlobalSync();}};
  source.addEventListener("ready",evidence);source.addEventListener("heartbeat",evidence);
  source.addEventListener("error",()=>{if(currentTableStream===stream){stream.lastEvidence=0;state.tableStreamHealthy=false;checkTableStream();}});
  source.addEventListener("table", (event) => {
    if (currentTableStream !== stream) return;
    let signal;
    try { signal = JSON.parse(event.data); } catch { return; }
    if (!["ready", "full", "ledger"].includes(signal?.kind)) return;
    evidence();
    // Do not skip earlier invalidations when more than one arrives.
    stream.pending = stream.pending ? { kind: "full" } : signal;
    clearTimeout(stream.retry);
    stream.retry = null;
    stream.failures = 0;
    void drain();
  });
}

function initializeRemoteRefreshLifecycle() {
  if (remoteRefreshLifecycleInitialized) return;
  remoteRefreshLifecycleInitialized = true;
  for (const event of ["poker-screen-change", "poker-route-change", "online", "offline"]) {
    window.addEventListener(event, () => queueMicrotask(syncTableEvents));
  }
  document.addEventListener("visibilitychange", syncTableEvents);
  window.setInterval(checkTableStream,5_000);
  window.addEventListener("poker-screen-change", (event) => {
    if (!storagePageSuspended() && event.detail === "lobby") {
      void loadLobbyData({cacheOnly: !state.authChecked || navigator.onLine===false}).catch((error) => console.warn("Lobby refresh failed", error));
    }
  });
  window.addEventListener("offline", () => {
    state.serverOfflineVersion = null;
    state.serverOfflineTimestampVersion = null;
    state.replayIdentityVerified = false;
  });
  window.addEventListener("online", () => {
    state.serverOfflineVersion = null;
    state.serverOfflineTimestampVersion = null;
    state.replayIdentityVerified = false;
    if(storagePageSuspended())return;
    // A previous refresh may still be unwinding its offline requests.
    const active = remoteRefreshPromise;
    if (active) void active.then(() => refreshRemoteState({ reason: "online", force: true }));
    else void refreshRemoteState({ reason: "online", force: true });
  });
  document.addEventListener("visibilitychange", () => {
    if (storagePageSuspended() || foregroundResume || document.visibilityState !== "visible") return;
    expireStaleView();
    void refreshRemoteState({ reason: "visible" });
  });
}

function refreshRemoteState({ reason, force = false }) {
  if (storagePageSuspended()) return Promise.resolve();
  if (remoteRefreshPromise) return remoteRefreshPromise;
  const now = Date.now();
  if (!force && reason === "visible" && now - lastVisibleRefreshAt < VISIBLE_REFRESH_INTERVAL_MS) {
    return Promise.resolve();
  }
  if (reason === "visible") lastVisibleRefreshAt = now;

  remoteRefreshPromise = runRemoteRefresh(reason)
    .catch((error) => {
      window.pokerStartup?.degraded("initial_api", error, "remote_refresh");
      showNotice(t("error.startupNetwork"), "error");
    })
    .finally(() => {
      remoteRefreshPromise = null;
      syncTableEvents();
    });
  return remoteRefreshPromise;
}

async function runRemoteRefresh(reason) {
  const generation=foregroundStorageGeneration;
  const priorAuth = authIdentity();
  const priorPath = window.location.pathname;
  window.pokerStartup?.setPhase("auth_initialization");
  state.replayIdentityVerified = false;
  const configResult = await loadAuthConfig();
  if(storagePageSuspended()||generation!==foregroundStorageGeneration)return;
  state.apiReachable = configResult.ok;
  reportRemoteFailure(configResult, "auth", "auth_config");
  applyUiFeatureFlags();

  let authResult = null;
  let telegramReturn = null;
  if (state.authUiEnabled) {
    authResult = await loadCurrentUser();
    if(storagePageSuspended()||generation!==foregroundStorageGeneration)return;
    state.apiReachable = authResult.ok || authResult.status === 401;
    if (authResult?.status !== 401) reportRemoteFailure(authResult, "auth", "session_restore");
    void loadGuestPlayers().then(result => reportRemoteFailure(result, "auth", "guest_players"));
    telegramReturn = handleTelegramReturn();
  } else {
    state.authChecked = true;
    state.authUser = null;
    void resumeReplayAfterAuthentication();
    syncAdminMode();
  }

  window.pokerStartup?.setPhase("initial_api");
  const sameView = priorPath === window.location.pathname;
  const refreshInPlace =
    sameView && !telegramReturn?.forceProfile &&
    (priorAuth === authIdentity() || state.sessionDataSource === "cache") && state.session && isSessionRoute();
  let lobbyResults = [];
  if (refreshInPlace) {
    await refreshOpenSession();
  } else if (telegramReturn?.forceProfile) {
    await openAccount({ replace: true });
  } else if (sameView) {
    if (document.body.dataset.screen === "lobby") {
      lobbyResults = await loadLobbyData();
    }
    if (priorPath === window.location.pathname) await openInitialRoute();
  }
  applyTelegramReturn(telegramReturn);

  const failures = flattenResults(lobbyResults).filter((result) => result && result.ok === false);
  failures.forEach((result) => reportRemoteFailure(result, "initial_api", reason));
  if (failures.length || configResult?.ok === false || (authResult?.ok === false && authResult.status !== 401)) {
    showNotice(t("error.startupNetwork"), "error");
  }
}

function flattenResults(results) {
  if (!Array.isArray(results)) return [results];
  return results.flatMap((result) => Array.isArray(result) ? flattenResults(result) : [result]);
}

function reportRemoteFailure(result, category, phase) {
  if (!result || result.ok !== false) return;
  const error = new Error(result.text || `${category} request failed`);
  if (result.errorKind === "timeout") error.name = "TimeoutError";
  const diagnosticCategory = result.errorKind === "offline" || result.errorKind === "network"
    ? result.errorKind
    : category;
  window.pokerStartup?.degraded(diagnosticCategory, error, phase);
}

async function loadAuthConfig() {
  const generation=foregroundStorageGeneration;
  const res = await getAuthConfig();
  if(storagePageSuspended()||generation!==foregroundStorageGeneration)return res;
  state.serverOfflineVersion = res.ok ? (res.body?.offline_first_version === 1 ? 1 : 0) : null;
  state.serverOfflineTimestampVersion = state.serverOfflineVersion === 1 && res.body?.offline_timestamp_version === 1 ? 1 : null;
  const warning = document.getElementById("incompatible-server-warning");
  if (warning) warning.hidden = !res.ok || !res.body?.enabled || state.serverOfflineVersion === 1;
  if (res.ok && typeof res.body?.enabled === "boolean") {
    state.authUiEnabled = res.body.enabled;
    state.telegramAuthAvailability = res.body.telegram_enabled === true
      ? "enabled"
      : "disabled";
    state.telegramBotEnabled = res.body.telegram_bot_enabled === true;
  }
  return res;
}

function handleTelegramReturn() {
  const url = new URL(window.location.href);
  const result = url.searchParams.get("telegram");
  const error = url.searchParams.get("telegram_error");
  let feedbackKind = null;
  let noticeKey = null;
  let mode = state.authUser ? "link" : "login";
  let attemptAgeMs = null;

  if (result === "linked") noticeKey = "notice.telegramLinked";
  if (result === "logged_in") noticeKey = "notice.telegramLoginSuccess";

  if (result || error || state.authUser) {
    clearTelegramAuthAttempt();
  }
  if (error) {
    feedbackKind = ["cancelled", "provider_unavailable", "disabled"].includes(error)
      ? error
      : "failed";
  } else if (!result && !state.authUser) {
    const attempt = consumeTelegramAuthAttempt();
    if (attempt) {
      mode = attempt.mode;
      attemptAgeMs = attempt.ageMs;
      feedbackKind = "incomplete";
    }
  }

  if (result || error) {
    url.searchParams.delete("telegram");
    url.searchParams.delete("telegram_error");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }

  if (feedbackKind) {
    state.telegramAuthFeedback = { kind: feedbackKind, mode };
    renderTelegramAuthFeedback();
    console.warn("telegram_auth_recovery", {
      category: feedbackKind,
      mode,
      online: navigator.onLine,
      attempt_age_ms: attemptAgeMs == null ? undefined : Math.round(attemptAgeMs),
    });
  }

  return {
    forceProfile: Boolean(feedbackKind),
    noticeKey,
  };
}

function applyTelegramReturn(result) {
  renderTelegramAuthFeedback();
  if (result?.noticeKey) showNotice(t(result.noticeKey), "success");
}

function localStorageFailed(error) {
  if(storagePageSuspended()||error?.code==="storage_suspended")return;
  markLocalStorageFailure(error,accountScope());
  renderGlobalSync();
  refreshSessionQueueUI();
  console.warn("Local session storage unavailable", error);
}

let foregroundStorageGeneration=0,foregroundResume=null,foregroundLifecycleInstalled=false;
function initializeForegroundStorageLifecycle(){
  if(foregroundLifecycleInstalled)return;
  foregroundLifecycleInstalled=true;
  const suspend=()=>{
    if(storagePageSuspended())return;
    foregroundStorageGeneration++;
    state.replayIdentityVerified=false;
    state.serverOfflineVersion=null;state.serverOfflineTimestampVersion=null;
    replay?.dispose();replay=null;replayScope="";
    unsubscribeTableChanges?.();unsubscribeTableChanges=null; subscribedScope="";
    suspendScopedLocalStorage();syncTableEvents();
    // Durable operations committed before suspend remain on disk, including
    // a send whose server acknowledgement was never received.
  };
  const resume=()=>{
    if(document.visibilityState==="hidden"||!storagePageSuspended())return;
    const generation=++foregroundStorageGeneration;
    resumeScopedLocalStorage();
    if(state.localRuntimeStatus!=="frozen")state.localRuntimeStatus="initializing";
    foregroundResume=(async()=>{
      expireStaleView();
      const scope=accountScope(), stillHere=()=>!storagePageSuspended()&&generation===foregroundStorageGeneration&&scope===accountScope();
      try{
        if(state.localRuntimeStatus!=="frozen"&&currentScopeUsable()&&await initializeLocalDatabase()){
          if(!stillHere())return;
          subscribeToTableChanges(scope);await refreshQueueSummary(scope);
          if(!stillHere())return;
          if(state.activeSessionId&&isSessionRoute())await rehydrateOpenSession(scope,state.activeSessionId,"foreground_resume");
          else await openInitialRoute({fromHistory:true,cacheOnly:true});
        }
      }catch(error){if(stillHere())localStorageFailed(error);}
      if(storagePageSuspended()||generation!==foregroundStorageGeneration)return;
      if(navigator.onLine!==false){
        if(remoteRefreshPromise)await remoteRefreshPromise;
        if(!storagePageSuspended()&&generation===foregroundStorageGeneration)await refreshRemoteState({reason:"foreground-resume",force:true});
      }
      renderGlobalSync();
    })().finally(()=>{if(generation===foregroundStorageGeneration)foregroundResume=null;});
  };
  document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="hidden")suspend();else resume();});
  document.addEventListener("freeze",suspend);
  document.addEventListener("resume",resume);
  window.addEventListener("pagehide",suspend);
  window.addEventListener("pageshow",resume);
  window.addEventListener("focus",resume);
  // Some WebViews miss a resume/visibility event. Only actual visible
  // documents can self-heal; JS timers do not run during a true page freeze.
  window.setInterval(()=>{if(document.visibilityState==="visible"&&storagePageSuspended())resume();},5000);
  if(document.visibilityState==="hidden")suspend();
}

function initializeLocalRuntime() {
  const scope = accountScope();
  state.localRuntimeStatus = "initializing";
  state.localRuntimeError = "";
  initializeReplayLifecycle();
  if(storagePageSuspended())return;
  void initializeLocalDatabase().then((ready) => {
    if (accountScope() !== scope || !ready) return;
    renderGlobalSync();
    renderSessionSyncStatus();
    subscribeToTableChanges(scope);
    void refreshQueueSummary(scope);
    void resumeReplayAfterAuthentication();
  }).catch(error => { if (accountScope() === scope) localStorageFailed(error); });
}

function initializeReplayLifecycle() {
  if (replayLifecycleInitialized) return;
  replayLifecycleInitialized = true;
  window.addEventListener(SESSION_REPLAY_REQUEST_EVENT, (event) => {
    void sessionOutboxReplay.requestReplay({
      allowEarlyRetry: event.detail?.allowEarlyRetry === true,
    });
  });
  window.addEventListener("online", renderSessionSyncStatus);
  window.addEventListener("offline", renderSessionSyncStatus);
  // Foreground lifecycle verifies the instance and owner before requesting replay.
}

function registerAppShellServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  void navigator.serviceWorker.register("/sw.js").catch((error) => {
    console.warn("App shell service worker registration failed", error);
    window.pokerStartup?.degraded("service_worker", error, "service_worker_registration");
  });
}

let subscribedScope = "";
let unsubscribeTableChanges = null;
function subscribeToTableChanges(scope) {
  if (!scope || scope === subscribedScope) return;
  unsubscribeTableChanges?.();
  subscribedScope = scope;
  unsubscribeTableChanges = scopedClient(scope).subscribeLocalRuntimeChanges(({ detail }) => {
    if (storagePageSuspended() || scope !== accountScope() || !currentScopeUsable()) return;
    void refreshQueueSummary(scope);
    if (document.body.dataset.screen === "lobby") void loadLobbyData({cacheOnly:true});
    if (!detail?.remote) return;
    if (detail.sessionId === state.activeSessionId) void rehydrateOpenSession(scope, detail.sessionId, detail.type);
    if (detail.type === "local_projection_committed" || detail.type === "local_reverse_committed")
      void sessionOutboxReplay.requestReplay();
  });
}

let replayAuthorizationScope = "";
let boundedAuthRecovery = null;
const resumeFlights=new Map();
const retriedAuthHeads = new Set();
const authBlocks = statuses => statuses.filter(row=>row.frozen && row.errorKind==="authorization" && row.errorDetails?.status!==403);
const authHeadKey = (scope,row) => JSON.stringify([scope,row.sessionId,row.headRequestId]);
async function refreshQueueSummary(scope = accountScope()) {
  const generation=foregroundStorageGeneration;
  if (storagePageSuspended() || !currentScopeUsable() || scope!==accountScope()) return;
  try {
    const rows=await scopedClient(scope).listOutboxSessionStatuses();
    if(storagePageSuspended() || generation!==foregroundStorageGeneration || scope!==accountScope() || !currentScopeUsable()) return;
    state.outboxSessionStatuses=rows;
    state.outboxQueueKnown=true;
    state.sessionPendingCount=rows.reduce((sum,row)=>sum+row.pendingCount,0);
    state.sessionBlockedCount=rows.reduce((sum,row)=>sum+row.blockedCount,0);
    renderGlobalSync();
    refreshSessionQueueUI();
  } catch { /* scoped storage guard already froze any unsafe fallback */ }
}
async function recoverAuthAfterReplay(scope,statuses) {
  const blocks=authBlocks(statuses);
  if (storagePageSuspended() || !blocks.length || scope!==accountScope() || !state.authUser) return;
  state.replayIdentityVerified=false;
  renderGlobalSync();
  if (boundedAuthRecovery || blocks.some(row=>retriedAuthHeads.has(authHeadKey(scope,row)))) return;
  const owner=state.authUser.id;
  // Re-check the account and API online; don't fabricate an authentication
  // result and don't reuse another account's cookie to release the outbox.
  boundedAuthRecovery=(async()=>{
    if(remoteRefreshPromise) await remoteRefreshPromise;
    if (storagePageSuspended() || scope!==accountScope() || owner!==state.authUser?.id || navigator.onLine===false) return;
    await refreshRemoteState({reason:"replay-401",force:true});
    if(scope!==accountScope() || owner!==state.authUser?.id || !canReplay()) return;
    await resumeReplayAfterAuthentication({autoRelease:true});
  })();
  try { await boundedAuthRecovery; } finally { boundedAuthRecovery=null; }
}
function resumeReplayAfterAuthentication(options={}) {
  const scope=accountScope();
  if(!scope)return Promise.resolve();
  const active=resumeFlights.get(scope);
  if(active)return options.release||options.autoRelease?active.then(()=>scope===accountScope()?resumeReplayAfterAuthentication(options):undefined):active;
  const next=resumeVerifiedScope(scope,options).finally(()=>{if(resumeFlights.get(scope)===next)resumeFlights.delete(scope);});
  resumeFlights.set(scope,next);
  return next;
}
async function resumeVerifiedScope(scope,{ release = false, autoRelease = false } = {}) {
  const generation=foregroundStorageGeneration;
  const stillCurrent=()=>!storagePageSuspended()&&generation===foregroundStorageGeneration&&scope===accountScope();
  if (!stillCurrent() || !currentScopeUsable()) return;
  // A quota/IDB failure is not an ordinary network outage. Recovery is an
  // explicit user action after checking writable storage.
  if (state.localRuntimeStatus==="frozen") return;
  try {
    if (!await initializeLocalDatabase() || !stillCurrent()) return;
    subscribeToTableChanges(scope);
    await refreshQueueSummary(scope);
    if (!stillCurrent() || !canReplay()) return;
    const firstVerification = replayAuthorizationScope !== scope;
    replayAuthorizationScope=scope;
    const blocks=authBlocks(state.outboxSessionStatuses);
    if (release || autoRelease || firstVerification || blocks.length) {
      if (release) for(const key of [...retriedAuthHeads]) if(JSON.parse(key)[0]===scope) retriedAuthHeads.delete(key);
      if (blocks.length && !blocks.some(row=>retriedAuthHeads.has(authHeadKey(scope,row)))) {
        for (const row of blocks) retriedAuthHeads.add(authHeadKey(scope,row));
        await scopedClient(scope).releaseAuthorizationBlockedCommands();
      } else if (blocks.length) { state.replayIdentityVerified=false; renderGlobalSync(); return; }
    } else if(blocks.length) return;
    if (stillCurrent()) void sessionOutboxReplay.requestReplay({ allowEarlyRetry: release || autoRelease || firstVerification });
  } catch (error) { if (scope === accountScope()) localStorageFailed(error); }
}

function applyUiFeatureFlags() {
  let storage; try { storage = window.localStorage; } catch {}
  const localFirst = resolveLocalFirstSessionWrites({
    storage,
    documentRef: document,
  });
  state.localFirstSessionWritesEnabled = localFirst.enabled;
  state.localFirstSessionWritesFlagSource = localFirst.source;
  console.info("session_runtime_rollout", {
    local_first_writes_enabled: localFirst.enabled,
    flag_source: localFirst.source,
  });
  document.body.classList.toggle("auth-ui-disabled", !state.authUiEnabled);
}

function initAuth() {
  const accountButton = document.getElementById("header-account-btn");
  const form = document.getElementById("auth-login-form");
  const logoutButton = document.getElementById("account-logout-btn");
  const registerButton = document.getElementById("auth-register-btn");
	const loginModeButton = document.getElementById("auth-login-mode-btn");
	const playerMode = document.getElementById("auth-player-mode");

  if (accountButton) {
    accountButton.addEventListener("click", async () => {
      if (!state.authUser) {
        state.authLoginOpen = true;
        state.authMode = "login";
      }
      await openAccount();
    });
  }

  if (form) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();

      const email = document.getElementById("auth-email")?.value?.trim() || "";
      const password = document.getElementById("auth-password")?.value || "";
      const passwordConfirm =
        document.getElementById("auth-password-confirm")?.value || "";
		const registering = state.authMode === "register";
      if (!email || !password) {
        showNotice(t("notice.authCredentialsRequired"), "error");
        return;
      }
		if (registering && password !== passwordConfirm) {
        showNotice(t("notice.authPasswordsMismatch"), "error");
        return;
		}
		const player = registering
			? buildPlayerSelection(
				playerMode?.value,
				document.getElementById("auth-existing-player")?.value,
				document.getElementById("auth-new-player-name")?.value,
			)
			: null;
		if (registering && !player) {
			showNotice(t("notice.playerSelectionRequired"), "error");
			return;
		}
		if (registering && !window.confirm(t("ownership.confirm"))) return;

		const res = registering
			? await register({ email, password, player })
        : await login({ email, password });
      if (!res.ok || !res.body?.user) {
        showNotice(
          describeError(
            res,
            t(registering ? "error.registerFailed" : "error.loginFailed"),
          ),
          "error",
        );
        return;
      }

      if (state.authUser?.id !== res.body.user.id) clearLocalAudienceView();
      saveOfflineGrant(res.body.user); watchGrantExpiry();
      state.authUser = res.body.user; state.replayIdentityVerified = true;
      state.authChecked = true;
      state.authLoginOpen = false;
      state.authMode = "login";
      form.reset();
      renderAuthPanel();
      syncAdminMode();
      await loadAccount();
		if (state.accountOnboardingRequired) await openAccount({ replace: true });
      await refreshRemoteState({reason:"explicit-login",force:true});
      await resumeReplayAfterAuthentication({ release: true });
      showNotice(
        t(registering ? "notice.registrationSuccess" : "notice.loginSuccess"),
        "success",
      );
      await Promise.all([loadSessions(), loadPlayersOverview()]);
    });
  }

  if (logoutButton) {
    logoutButton.addEventListener("click", async () => {
      const res = await logout();
      if (!res.ok && res.status !== 401) {
        showNotice(describeError(res, t("error.logoutFailed")), "error");
        return;
      }

      saveOfflineGrant(null); watchGrantExpiry();
      state.authUser = null;
      state.authChecked = true;
      clearLocalAudienceView();
      state.authLoginOpen = false;
      state.authMode = "login";
      clearAccount();
      renderAuthPanel();
      syncAdminMode();
      await loadGuestPlayers();
      if (window.location.pathname === "/profile") {
        setScreen("lobby");
        pushRoute(routeToHome());
      }
      showNotice(t("notice.logoutSuccess"), "success");
      await Promise.all([loadSessions(), loadPlayersOverview()]);
    });
  }

  if (registerButton) {
    registerButton.addEventListener("click", () => {
		state.authMode = "register";
		void loadRegistrationPlayers();
		renderAuthPanel();
      document.getElementById("auth-password")?.focus();
    });
  }

  if (loginModeButton) {
    loginModeButton.addEventListener("click", () => {
      state.authMode = "login";
      renderAuthPanel();
      document.getElementById("auth-email")?.focus();
    });
	}

	if (playerMode) {
		playerMode.addEventListener("change", renderRegistrationOwnership);
	}
}

function initTelegramAuthRecovery() {
  for (const id of ["account-telegram-link", "telegram-auth-retry"]) {
    const link = document.getElementById(id);
    if (!link) continue;
    link.addEventListener("click", () => {
      const target = new URL(link.href, window.location.href);
      const mode = target.searchParams.get("mode") === "link" ? "link" : "login";
      beginTelegramAuthAttempt({ mode });
      state.telegramAuthFeedback = null;
      renderTelegramAuthFeedback();
      console.info("telegram_auth_navigation", { mode, online: navigator.onLine });
    });
  }

  document.getElementById("auth-telegram-login")?.addEventListener("click", () => {
    if (!state.telegramBotEnabled) {
      beginTelegramAuthAttempt({ mode: "login" });
      window.location.assign("/auth/telegram/start?mode=login");
      return;
    }
    void startTelegramBotLogin();
  });

  document.getElementById("telegram-bot-open")?.addEventListener("click", openTelegramForChallenge);
  document.getElementById("telegram-bot-cancel")?.addEventListener("click", () => void cancelActiveTelegramChallenge());
  document.getElementById("telegram-bot-browser-fallback")?.addEventListener("click", () => {
    beginTelegramAuthAttempt({ mode: "login" });
    clearActiveTelegramChallenge();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.telegramBotChallenge) {
      void pollTelegramChallenge(true);
    }
  });

  const restored = loadTelegramBotChallenge();
  if (restored) {
    state.telegramBotChallenge = restored;
    renderTelegramBotWaiting();
    void pollTelegramChallenge(true);
  }

  document.getElementById("telegram-auth-dismiss")?.addEventListener("click", () => {
    state.telegramAuthFeedback = null;
    clearTelegramAuthAttempt();
    renderTelegramAuthFeedback();
  });
}

let telegramPollTimer = null;

async function startTelegramBotLogin() {
  const button = document.getElementById("auth-telegram-login");
  if (button) button.disabled = true;
  const res = await createTelegramChallenge();
  if (button) button.disabled = false;
  if (!res.ok || !res.body?.challenge) {
    showNotice(describeError(res, t("telegramBot.failed")), "error");
    return;
  }
  state.telegramBotChallenge = saveTelegramBotChallenge(res.body);
  renderTelegramBotWaiting();
  openTelegramForChallenge();
  scheduleTelegramChallengePoll();
}

function openTelegramForChallenge() {
  const challenge = state.telegramBotChallenge;
  if (!challenge) return;
  window.location.assign(telegramAppURI(challenge.bot_username, challenge.challenge));
}

function renderTelegramBotWaiting(statusKey = "") {
  const panel = document.getElementById("telegram-bot-waiting");
  const code = document.getElementById("telegram-bot-code");
  const status = document.getElementById("telegram-bot-status");
  if (!panel || !code || !status) return;
  panel.hidden = !state.telegramBotChallenge;
  code.textContent = state.telegramBotChallenge?.verification_code || "";
  status.textContent = statusKey ? t(statusKey) : "";
}

function scheduleTelegramChallengePoll() {
  if (telegramPollTimer) clearTimeout(telegramPollTimer);
  if (!state.telegramBotChallenge || document.visibilityState === "hidden") return;
  telegramPollTimer = setTimeout(() => void pollTelegramChallenge(false), 2000);
}

async function pollTelegramChallenge(immediate) {
  const challenge = state.telegramBotChallenge;
  if (!challenge || document.visibilityState === "hidden") return;
  if (!immediate && Date.parse(challenge.expires_at) <= Date.now()) {
    renderTelegramBotWaiting("telegramBot.expired");
    return;
  }
  const res = await getTelegramChallengeStatus(challenge.challenge);
  if (!res.ok) {
    if (res.status === 404 || res.status === 409) renderTelegramBotWaiting("telegramBot.expired");
    else scheduleTelegramChallengePoll();
    return;
  }
  switch (telegramChallengeAction(res.body?.status)) {
    case "complete": {
      const complete = await completeTelegramChallenge(challenge.challenge);
      if (!complete.ok) { renderTelegramBotWaiting("telegramBot.failed"); return; }
      clearActiveTelegramChallenge();
      state.authLoginOpen = false;
      await loadCurrentUser();
      showNotice(t("notice.telegramLoginSuccess"), "success");
      break;
    }
    case "denied": renderTelegramBotWaiting("telegramBot.denied"); break;
    case "expired": renderTelegramBotWaiting("telegramBot.expired"); break;
    default: scheduleTelegramChallengePoll();
  }
}

async function cancelActiveTelegramChallenge() {
  const challenge = state.telegramBotChallenge;
  if (challenge) await cancelTelegramChallenge(challenge.challenge);
  clearActiveTelegramChallenge();
}

function clearActiveTelegramChallenge() {
  if (telegramPollTimer) clearTimeout(telegramPollTimer);
  telegramPollTimer = null;
  state.telegramBotChallenge = null;
  clearTelegramBotChallenge();
  renderTelegramBotWaiting();
}

function telegramAuthActionAvailable() {
  return state.telegramBotEnabled || state.telegramAuthAvailability !== "disabled";
}

function telegramOIDCActionAvailable() {
  return state.telegramAuthAvailability !== "disabled";
}

function renderTelegramAuthFeedback() {
  const panel = document.getElementById("telegram-auth-feedback");
  const title = document.getElementById("telegram-auth-feedback-title");
  const message = document.getElementById("telegram-auth-feedback-message");
  const retry = document.getElementById("telegram-auth-retry");
  if (!panel || !title || !message || !retry) return;

  const feedback = state.telegramAuthFeedback;
  panel.hidden = !feedback;
  if (!feedback) return;

  const copyKind = feedback.kind === "provider_unavailable" ? "provider" : feedback.kind;
  title.textContent = t(`telegramRecovery.${copyKind}Title`);
  message.textContent = t(`telegramRecovery.${copyKind}Message`);
  retry.href = `/auth/telegram/start?mode=${feedback.mode === "link" ? "link" : "login"}`;
  retry.hidden = feedback.kind === "disabled";
}

async function loadRegistrationPlayers() {
	state.registrationPlayersLoading = true;
	renderRegistrationOwnership();
	const res = await getUnlinkedPlayers({ limit: 200 });
	state.registrationPlayersLoading = false;
	state.registrationPlayers = res.ok && Array.isArray(res.body?.players) ? res.body.players : [];
	renderRegistrationOwnership();
	if (!res.ok) showNotice(describeError(res, t("error.failedLoadAvailablePlayers")), "error");
}

function renderRegistrationOwnership() {
	const container = document.getElementById("auth-player-selection");
	const mode = document.getElementById("auth-player-mode");
	const existingField = document.getElementById("auth-existing-player-field");
	const newField = document.getElementById("auth-new-player-field");
	const existing = document.getElementById("auth-existing-player");
	if (!container || !mode || !existingField || !newField || !existing) return;
	const registering = state.authMode === "register";
	container.hidden = !registering;
	existingField.hidden = mode.value !== "existing";
	newField.hidden = mode.value !== "new";
	existing.disabled = state.registrationPlayersLoading;
	existing.innerHTML = `
		<option value="">${escapeHtml(t(state.registrationPlayersLoading ? "ownership.loading" : "account.selectPlayer"))}</option>
		${state.registrationPlayers.map((player) => `<option value="${escapeHtml(playerId(player))}">${escapeHtml(playerContext(player))}</option>`).join("")}
	`;
}

function clearLocalAudienceView() {
  replay?.dispose(); replay = null; replayScope = ""; replayAuthorizationScope = "";
  unsubscribeTableChanges?.(); unsubscribeTableChanges = null; subscribedScope = "";
  state.activeSessionId = ""; state.session = null; state.sessionDataSource = "none";
  state.selectedPlayerId = ""; state.selectedPlayerDetail = null; state.playersStatsRows = [];
  state.players = []; state.operations = []; state.expenses = []; state.settlementDrafts = {};
  state.overviewSessions = []; state.overviewActiveSessions=null; state.overviewSessionPageItems = [];
  state.overviewPlayers = []; state.overviewPlayersAll = [];
  state.overviewActiveRecentPlayerIds = new Set();
  state.sessionPendingCount = 0; state.sessionBlockedCount = 0;
  state.outboxSessionStatuses=[]; state.outboxQueueKnown=false; state.sessionLastConfirmedAt=null;
  state.localRuntimeStatus="uninitialized"; state.localRuntimeError="";state.storageNeedsRecovery=false; state.localStorageLossDetected=false;
  state.lobbyViewStatus="unavailable"; state.playerDetailViewStatus="unavailable"; state.playersStatsViewStatus="unavailable";
  state.sessionReplayStatus = "idle"; state.sessionReplayError = null; state.sessionLastSuccessfulReplayAt = null;
  state.adminAccounts = []; state.adminAccountsLoading = false;
  window.dispatchEvent(new Event("poker-audience-change"));
  clearAccount(); renderPlayersStatsPage(); renderSessions(); renderPlayersOverview(); syncSelect();
  // Clear existing table DOM immediately, not only after a successful network read.
  for (const id of ["players-wrap", "operations-wrap", "settlement-wrap", "expenses-wrap", "player-detail-wrap", "historical-transfers-content"]) {
    const el = document.getElementById(id); if (el) el.replaceChildren();
  }
  setScreen("lobby");
  renderGlobalSync();
}
function authIdentity() {
  const user = state.authUser;
  const id = user?.user_id ?? user?.id ?? user?.email ?? "";
  return JSON.stringify([state.authUiEnabled, id, user?.role ?? ""]);
}

async function loadCurrentUser() {
  const generation=foregroundStorageGeneration;
  const before = state.authUser;
  const priorIdentity = authIdentity();
  const previouslyChecked = state.authChecked;
  const res = await getCurrentUser();
  const decision = currentUserFromResult(res);
  // A stale request or outage must not undo someone else's successful login.
  if (storagePageSuspended() || generation!==foregroundStorageGeneration || !decision.confirmed || state.authUser !== before) return res;
  state.authChecked = true;
  saveOfflineGrant(decision.user); watchGrantExpiry();
  state.authUser = decision.user; state.replayIdentityVerified = Boolean(decision.user);
  if (priorIdentity !== authIdentity() && before?.id !== decision.user?.id) clearLocalAudienceView();
  renderAuthPanel();
  if (!previouslyChecked || priorIdentity !== authIdentity()) syncAdminMode();
  if (currentScopeUsable() && !boundedAuthRecovery) void resumeReplayAfterAuthentication();
  if (state.authUser) {
    if (!previouslyChecked || priorIdentity !== authIdentity() || window.location.pathname === "/profile") void loadAccount().then(() => {
      if (state.accountOnboardingRequired && state.authUser?.id === decision.user?.id) void openAccount({ replace: true });
    });
  } else {
    clearAccount();
  }
  return res;
}

function renderAuthPanel() {
  if (!state.authUiEnabled) return;

  const form = document.getElementById("auth-login-form");
  const accountButton = document.getElementById("header-account-btn");
  const accountButtonLabel = accountButton?.querySelector(".visually-hidden");
  const menu = document.getElementById("auth-menu");
  const registerRow = document.getElementById("auth-register-row");
  const registerButton = document.getElementById("auth-register-btn");
  const loginModeButton = document.getElementById("auth-login-mode-btn");
  const confirmPassword = document.getElementById("auth-password-confirm");
  const submitButton = document.getElementById("auth-submit-btn");
  const telegramLogin = document.getElementById("auth-telegram-login");
  const emailDivider = document.getElementById("auth-email-divider");
  const modeHint = document.getElementById("auth-mode-hint");
  const guestPlayerLabel = document.getElementById("guest-player-label");
  const accountPanel = document.getElementById("account-panel");

  if (!form || !accountButton || !menu || !registerRow) return;

  const user = state.authUser;
  const menuOpen = !user && state.authLoginOpen;
  accountButton.classList.toggle("authenticated", Boolean(user));
  accountButton.setAttribute("aria-label", t(user ? "account.title" : "auth.login"));
  if (accountButtonLabel) accountButtonLabel.textContent = t(user ? "account.title" : "auth.login");
  menu.hidden = !menuOpen;
  if (accountPanel) accountPanel.hidden = !user;
  form.hidden = !menuOpen;
  registerRow.hidden = Boolean(user) || !state.authLoginOpen;
  if (guestPlayerLabel) guestPlayerLabel.hidden = Boolean(user);

  const registering = state.authMode === "register";
  if (registerButton) registerButton.hidden = registering;
  if (loginModeButton) loginModeButton.hidden = !registering;
  if (modeHint) modeHint.hidden = registering;
  if (confirmPassword) confirmPassword.hidden = !registering;
	if (submitButton) {
		submitButton.textContent = t(registering ? "auth.register" : "auth.login");
	}
	const telegramAvailable = telegramAuthActionAvailable() && !registering;
	if (telegramLogin) telegramLogin.hidden = !telegramAvailable;
	if (emailDivider) emailDivider.hidden = !telegramAvailable;
	renderRegistrationOwnership();
	renderStartSessionAccess();
}

function renderStartSessionAccess() {
	const button = document.getElementById("start-session-toggle");
	const hint = button?.querySelector("small");
	if (!button || !hint) return;
	const loginRequired = state.authUiEnabled && !state.authUser;
	button.disabled = loginRequired;
	button.setAttribute("aria-disabled", loginRequired ? "true" : "false");
	hint.textContent = t(loginRequired ? "lobby.startAuthRequired" : "lobby.startHint");
}

function initGuestPlayerSelect() {
  state.guestPlayerId = loadGuestPlayerId();

  const select = document.getElementById("guest-player-select");
  if (!select) return;

  select.addEventListener("change", async () => {
    state.guestPlayerId = select.value;
    saveGuestPlayerId(state.guestPlayerId);
    await loadSessions();
  });
}

async function loadGuestPlayers() {
  if (!state.authUiEnabled) {
    state.guestPlayers = [];
    state.guestPlayerId = "";
    renderGuestPlayerSelect();
    return { ok: true, status: 200, errorKind: "none" };
  }

  if (state.authUser) {
    state.guestPlayers = [];
    renderGuestPlayerSelect();
    return { ok: true, status: 200, errorKind: "none" };
  }

  const res = await getUnlinkedPlayers({ limit: 200 });
  if (!res.ok) return res;
  state.guestPlayers = Array.isArray(res.body?.players) ? res.body.players : [];
  const selectedExists = state.guestPlayers.some((player) => {
    const id = playerId(player);
    return id === state.guestPlayerId;
  });
  if (state.guestPlayerId && !selectedExists) {
    state.guestPlayerId = "";
    saveGuestPlayerId("");
  }
  renderGuestPlayerSelect();
  return res;
}

function renderGuestPlayerSelect() {
  const select = document.getElementById("guest-player-select");
  if (!select) return;

  select.innerHTML = `
    <option value="">${escapeHtml(t("guest.noPlayer"))}</option>
    ${state.guestPlayers
      .map((player) => {
        const id = playerId(player);
        return `<option value="${escapeHtml(id)}">${escapeHtml(player.name)}</option>`;
      })
      .join("")}
  `;
  select.value = state.guestPlayerId;
}

async function openAccount({ replace = false } = {}) {
  if (!state.authUiEnabled) {
    setScreen("lobby");
    if (replace) {
      replaceRoute(routeToHome());
    } else {
      pushRoute(routeToHome());
    }
    return;
  }

  if (!state.authUser) {
    state.authLoginOpen = true;
  }
  setScreen("account");
  if (replace) {
    replaceRoute(routeToAccount());
  } else {
    pushRoute(routeToAccount());
  }

	if (state.authUser) {
		await loadAccount();
  } else {
    clearAccount();
    renderAccountPanel();
  }
  renderAuthPanel();
}

function initAccountPanel() {
  if (!state.authUiEnabled) return;

  const form = document.getElementById("account-link-form");
	const mode = document.getElementById("account-player-mode");
	const adminSearch = document.getElementById("admin-account-search-form");
	const adminAccount = document.getElementById("admin-account-select");
	const adminReplace = document.getElementById("admin-account-replace");
	const adminClear = document.getElementById("admin-account-clear");
	const telegramUnlink = document.getElementById("account-telegram-unlink");

  if (form) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
		const selection = buildPlayerSelection(
			mode?.value,
			document.getElementById("account-player-select")?.value,
			document.getElementById("account-new-player-name")?.value,
		);
		if (!selection) {
			showNotice(t("notice.playerSelectionRequired"), "error");
        return;
      }
		if (!window.confirm(t("ownership.confirm"))) return;

		const res = await selectAccountPlayer(selection);
      if (!res.ok) {
			showNotice(describeError(res, t("error.failedClaimPlayer")), "error");
			if (ownershipConflictRequiresRefresh(res)) await loadAccount();
        return;
      }

		showNotice(t("notice.accountPlayerClaimed"), "success");
      await loadAccount();
      await Promise.all([loadSessions(), loadPlayersOverview()]);
    });
  }

	mode?.addEventListener("change", renderAccountPanel);
	adminSearch?.addEventListener("submit", async () => {
		state.adminAccountsQuery = document.getElementById("admin-account-query")?.value?.trim() || "";
		await loadAdminAccounts();
	});
	adminAccount?.addEventListener("change", renderAdminOwnershipPanel);
	adminReplace?.addEventListener("click", replaceAdminOwnership);
	adminClear?.addEventListener("click", clearAdminOwnership);
	telegramUnlink?.addEventListener("click", async () => {
		if (!window.confirm(t("account.telegramUnlinkConfirm"))) return;
		const res = await unlinkTelegram();
		if (!res.ok) {
			showNotice(describeError(res, t("error.telegramUnlinkFailed")), "error");
			return;
		}
		showNotice(t("notice.telegramUnlinked"), "success");
		await loadAccount();
	});
}

async function loadAccount() {
  if (!state.authUiEnabled) {
    clearAccount();
    return;
  }

  if (!state.authUser) {
    clearAccount();
    return;
  }

  const scope = accountScope();
  state.accountLoading = true;
  renderAccountPanel();

	const [accountRes, availableRes] = await Promise.all([
    getAccount(),
    getAccountAvailablePlayers({ limit: 200 }),
  ]);

  if (scope !== accountScope()) return;
  state.accountLoading = false;
  if (!accountRes.ok) {
    state.accountPlayers = [];
    state.accountAvailablePlayers = [];
    renderAccountPanel();
    showNotice(describeError(accountRes, t("error.failedLoadAccount")), "error");
    return;
  }

	state.account = accountRes.body;
	state.accountOnboardingRequired = accountRequiresOnboarding(accountRes.body);
	state.accountPlayers = accountRes.body?.player ? [accountRes.body.player] : [];
  state.accountAvailablePlayers = availableRes.ok && Array.isArray(availableRes.body?.players)
    ? availableRes.body.players
    : [];
	renderAccountPanel();
	if (state.adminMode) await loadAdminAccounts();

  if (!availableRes.ok) {
    showNotice(describeError(availableRes, t("error.failedLoadAvailablePlayers")), "error");
  }
}

function clearAccount() {
	state.account = null;
	state.accountOnboardingRequired = false;
  state.accountPlayers = [];
  state.accountAvailablePlayers = [];
  state.accountLoading = false;
  renderAccountPanel();
}

function renderAccountPanel() {
  const panel = document.getElementById("account-panel");
  const linked = document.getElementById("account-linked-players");
  const select = document.getElementById("account-player-select");
	const form = document.getElementById("account-link-form");
	const mode = document.getElementById("account-player-mode");
	const existingField = document.getElementById("account-existing-player-field");
	const newField = document.getElementById("account-new-player-field");
	const guidance = document.getElementById("account-admin-guidance");
	const adminPanel = document.getElementById("admin-account-ownership");
	const footerActions = document.getElementById("account-footer-actions");
	const loginMethods = document.getElementById("account-login-methods");
	const telegramStatus = document.getElementById("account-telegram-status");
	const telegramLink = document.getElementById("account-telegram-link");
	const telegramUnlink = document.getElementById("account-telegram-unlink");
	if (!panel || !linked || !select || !form || !mode || !existingField || !newField) return;

  if (!state.authUiEnabled) {
    panel.hidden = true;
    return;
  }

  const user = state.authUser;
  panel.hidden = false;
	if (!user) {
    linked.innerHTML = `<div class="empty-inline">${escapeHtml(t("account.loginRequired"))}</div>`;
		form.hidden = true;
		if (adminPanel) adminPanel.hidden = true;
		if (footerActions) footerActions.hidden = true;
		if (loginMethods) loginMethods.hidden = true;
		return;
	}
	if (footerActions) footerActions.hidden = false;
	const telegramIdentity = Array.isArray(state.account?.identities)
		? state.account.identities.find((identity) => identity.provider === "telegram")
		: null;
	if (loginMethods) loginMethods.hidden = !telegramOIDCActionAvailable();
	if (telegramStatus) {
		const telegramName = telegramIdentity?.username
			? `@${telegramIdentity.username}`
			: telegramIdentity?.display_name || "Telegram";
		telegramStatus.textContent = telegramIdentity
			? t("account.telegramLinked", { name: telegramName })
			: t("account.telegramNotLinked");
	}
	if (telegramLink) telegramLink.hidden = !telegramOIDCActionAvailable() || Boolean(telegramIdentity);
	if (telegramUnlink) telegramUnlink.hidden = !telegramOIDCActionAvailable() || !telegramIdentity;

  if (state.accountLoading) {
    linked.innerHTML = `<div class="empty-inline">${escapeHtml(t("account.loading"))}</div>`;
	} else if (!state.account?.player) {
		linked.innerHTML = `<div class="empty-inline">${escapeHtml(t("account.onboardingRequired"))}</div>`;
  } else {
		const player = state.account.player;
		linked.innerHTML = `
          <div class="account-player-row">
			<strong>${escapeHtml(player.name)}</strong>
			<span class="hint">${escapeHtml(playerId(player).slice(0, 8))}</span>
          </div>
        `;
  }

  select.innerHTML = `
    <option value="">${escapeHtml(t("account.selectPlayer"))}</option>
    ${state.accountAvailablePlayers
      .map((player) => {
        const id = playerId(player);
		return `<option value="${escapeHtml(id)}">${escapeHtml(playerContext(player))}</option>`;
      })
      .join("")}
  `;
	existingField.hidden = mode.value !== "existing";
	newField.hidden = mode.value !== "new";
	form.hidden = state.accountLoading || Boolean(state.account?.player);
	if (guidance) guidance.hidden = !state.account?.player;
	if (!state.accountLoading && !state.account?.player && mode.value === "existing" && state.accountAvailablePlayers.length === 0) {
    linked.insertAdjacentHTML(
      "beforeend",
      `<div class="hint account-empty-hint">${escapeHtml(t("account.noAvailablePlayers"))}</div>`,
    );
	}
	if (adminPanel) adminPanel.hidden = !state.adminMode;
	renderAdminOwnershipPanel();
}

async function loadAdminAccounts() {
	if (!state.adminMode) return;
	const scope = accountScope();
	state.adminAccountsLoading = true;
	renderAdminOwnershipPanel();
	const res = await getAdminAccounts({ query: state.adminAccountsQuery, limit: 100 });
	if (scope !== accountScope() || !state.adminMode) return;
	state.adminAccountsLoading = false;
	state.adminAccounts = res.ok && Array.isArray(res.body?.accounts) ? res.body.accounts : [];
	renderAdminOwnershipPanel();
	if (!res.ok) showNotice(describeError(res, t("error.failedLoadAdminAccounts")), "error");
}

function renderAdminOwnershipPanel() {
	const panel = document.getElementById("admin-account-ownership");
	const accountSelect = document.getElementById("admin-account-select");
	const playerSelect = document.getElementById("admin-account-player-select");
	const current = document.getElementById("admin-account-current");
	const empty = document.getElementById("admin-account-empty");
	if (!panel || !accountSelect || !playerSelect || !current || !empty) return;
	panel.hidden = !state.adminMode;
	if (!state.adminMode) return;
	const previous = accountSelect.value;
	accountSelect.disabled = state.adminAccountsLoading;
	accountSelect.innerHTML = state.adminAccounts.map((account) => `<option value="${escapeHtml(account.id)}">${escapeHtml(account.email)} · ${escapeHtml(account.player?.name || t("adminOwnership.unassigned"))}</option>`).join("");
	if (state.adminAccounts.some((account) => account.id === previous)) accountSelect.value = previous;
	const selected = state.adminAccounts.find((account) => account.id === accountSelect.value) || state.adminAccounts[0];
	current.textContent = selected?.player ? t("adminOwnership.current", { player: selected.player.name }) : t("adminOwnership.unassigned");
	playerSelect.innerHTML = `<option value="">${escapeHtml(t("account.selectPlayer"))}</option>${state.accountAvailablePlayers.map((player) => `<option value="${escapeHtml(playerId(player))}">${escapeHtml(playerContext(player))}</option>`).join("")}`;
	empty.hidden = state.adminAccountsLoading || state.adminAccounts.length > 0;
}

async function replaceAdminOwnership() {
	const userId = document.getElementById("admin-account-select")?.value || "";
	const playerIdValue = document.getElementById("admin-account-player-select")?.value || "";
	if (!userId || !playerIdValue) {
		showNotice(t("notice.adminOwnershipSelectionRequired"), "error");
		return;
	}
	if (!window.confirm(t("adminOwnership.confirmReplace"))) return;
	const res = await replaceAdminAccountPlayer(userId, playerIdValue);
	if (!res.ok) {
		showNotice(describeError(res, t("error.failedReplaceOwnership")), "error");
		if (ownershipConflictRequiresRefresh(res)) await Promise.all([loadAccount(), loadAdminAccounts()]);
		return;
	}
	showNotice(t("notice.adminOwnershipReplaced"), "success");
	await loadAccount();
}

async function clearAdminOwnership() {
	const userId = document.getElementById("admin-account-select")?.value || "";
	if (!userId || !window.confirm(t("adminOwnership.confirmClear"))) return;
	const res = await clearAdminAccountPlayer(userId);
	if (!res.ok) {
		showNotice(describeError(res, t("error.failedClearOwnership")), "error");
		return;
	}
	showNotice(t("notice.adminOwnershipCleared"), "success");
	await loadAccount();
}

function initLanguageSelect() {
  const select = document.getElementById("language-select");
  if (!select) return;

  select.addEventListener("change", () => {
    setLanguage(select.value);
  });
}

function initPlayersSort() {
  const select = document.getElementById("overview-players-sort");
  if (!select) return;

  select.value = state.overviewPlayersSort;
  select.closest("label")?.addEventListener("click", (event) => {
    event.stopPropagation();
  });
  select.addEventListener("click", (event) => {
    event.stopPropagation();
  });
  select.addEventListener("change", () => {
    state.overviewPlayersSort = select.value || "last_activity";
    sortOverviewPlayers();
    renderPlayersOverview();
  });
}

function initPlayersOverviewFilters() {
  const filter = document.getElementById("overview-players-filter-toggle");
  if (!filter) return;

  filter.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    state.overviewPlayersShowAll = !state.overviewPlayersShowAll;
    applyPlayersOverviewFilter();
  });
}

function renderCurrentLanguage() {
  if (state.authUiEnabled) {
    renderAuthPanel();
    renderAccountPanel();
    renderGuestPlayerSelect();
  }
  renderTelegramAuthFeedback();
  renderStartChipRateLabel();
  renderSessions();
  syncSelect();
  renderPlayersOverview();
  if (state.session) {
    renderSession();
    renderOperations();
    renderActionPlayerOptions();
    renderExpenseForm();
    renderExpenses();
    renderSettlement();
  }
  if (state.players.length) {
    renderPlayers();
  }
  if (state.selectedPlayerDetail) {
    renderPlayerDetail();
  }
  if (document.body.dataset.screen === "players-stats") {
    renderPlayersStatsPage();
  }
  if (document.body.dataset.screen === "blinds") {
    renderBlindsClock();
  }
}

function isSessionRoute() {
  const [, section, rawId] = window.location.pathname.split("/");
  return section === "session" && Boolean(rawId);
}

function defaultCurrency() {
  return "RUB";
}

function currencySymbol() {
  return "₽";
}

function renderStartChipRateLabel() {
  const label = document.getElementById("start-chip-rate-label");
  if (!label) return;

  label.textContent = t("lobby.chipRate", {
    currencySymbol: currencySymbol(),
  });
}

function defaultStartNumber(field, fallback) {
  const latest = state.overviewSessions[0];
  const value = Number(latest?.[field]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

async function openInitialRoute({ fromHistory = false, cacheOnly = false } = {}) {
	if (state.authUser && state.accountOnboardingRequired) {
		await openAccount({ replace: true });
		return;
	}
  const [, section, rawId, subSection] = window.location.pathname.split("/");
  const id = rawId ? decodeURIComponent(rawId) : "";

  if (section === "session" && id && subSection === "results") {
    await openSessionResults(id, { replace: !fromHistory, cacheOnly });
    return;
  }

  if (section === "session" && id) {
    await openSession(id, { replace: !fromHistory, cacheOnly });
    return;
  }

  if (section === "blinds") {
    await openBlindsClock({
      replace: !fromHistory, cacheOnly,
      mode: id === "presentation" ? "presentation" : "default",
    });
    return;
  }
  if (section === "player" && id) {
    await loadPlayerDetail(id, { replace: !fromHistory, cacheOnly });
    return;
  }

  if (section === "players" && id === "stats") {
    await openPlayersStats({ replace: !fromHistory, cacheOnly });
    return;
  }

  if (cacheOnly && section !== "" && section !== undefined) return;
  if (cacheOnly) { await loadLobbyData({ cacheOnly: true }); return; }
  if (section === "profile") {
    if (!state.authUiEnabled) {
      setScreen("lobby");
      if (!fromHistory) replaceRoute(routeToHome());
      return;
    }
    await openAccount({ replace: !fromHistory });
    return;
  }



  setScreen("lobby");
  if (!fromHistory) replaceRoute(routeToHome());
}

function syncAdminMode() {
  state.adminMode = state.authChecked && state.authUser?.role === "admin";
  document.body.classList.toggle("admin-mode", state.adminMode);
  if (state.session) {
    renderSession();
    renderOperations();
    renderActionPlayerOptions();
    renderExpenseForm();
    renderExpenses();
    renderSettlement();
  }
}

function loadGuestPlayerId() {
  try {
    return localStorage.getItem("poker-guest-player-id") || "";
  } catch {
    return "";
  }
}

function saveGuestPlayerId(playerId) {
  try {
    if (playerId) {
      localStorage.setItem("poker-guest-player-id", playerId);
    } else {
      localStorage.removeItem("poker-guest-player-id");
    }
  } catch {}
}
