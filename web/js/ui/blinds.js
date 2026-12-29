import {
  getBlindClock,
  getBlindClockPushStatus,
  getPushConfig,
  nextBlindClockLevel,
  pauseBlindClock,
  previousBlindClockLevel,
  resetBlindClock,
  resetBlindClockToDefault,
  resumeBlindClock,
  sendBlindClockPushTest,
  startBlindClock,
  subscribeBlindClockPush,
  unsubscribeBlindClockPush,
  updateBlindClockLevels,
} from "../api.js";
import { t } from "../i18n.js";
import { state } from "../state.js";
import { accountScope } from "../offline-identity.js";
import { currentScopeUsable, readViewCache, writeViewCache } from "../scoped-local-db.js";
import {
  describeError,
  escapeHtml,
  formatNumber,
  openModal,
  pushRoute,
  replaceRoute,
  routeToBlinds,
  setBlindsMode,
  setScreen,
  showNotice,
  withLoading,
} from "../utils.js";

const CLOCK_CACHE_KEY = "blinds-clock";
let clockState = null;
let clockScope = "";
let clockVerified = false;
let clockObservedAt = 0;
let audienceVersion = 0;
let requestVersion = 0;
let refreshTask = null;
let changeTask = null;
let selectedLevelIndex = 0;
let runtimeStatus = "idle";
let runtimeLevelIndex = -1;
let runtimeRemainingSeconds = 0;
let runtimeTickAtMs = 0;
let tickerId = null;
let resyncId = null;
let lastCountdownAlertKey = "";
let audioContext = null;
let editorOpen = false;
let audioWarmupDone = false;
let heroEventHideId = null;
let heroEventCleanupId = null;
let pushConfig = null;
let pushBusy = false;
let pushSubscribed = false;
let pushSupported = false;
let pushSettings = {
  notifyWarning60: true,
  notifyWarning10: true,
};
const PUSH_SETTINGS_STORAGE_KEY = "blindsPushSettings";

let gameReturn = null;

function validGameReturn(value) {
  return Boolean(value && value.scope === accountScope() && currentScopeUsable()
    && /^\/session\/[^/]+(?:\/results)?$/.test(value.path)
    && Number.isFinite(value.scroll) && value.scroll >= 0);
}

function rememberGameReturn() {
  const prior = window.location.pathname;
  gameReturn = null;
  if (state.activeSessionId && /^\/session\/[^/]+(?:\/results)?$/.test(prior)
      && currentScopeUsable()) {
    gameReturn = { path: prior, scope: accountScope(), scroll: Math.max(0, window.scrollY || 0),
      mode: state.sessionPlayerActionMode };
  }
}

function persistReturnRoute() {
  if (!validGameReturn(gameReturn)) return;
  window.history.replaceState({ ...(window.history.state || {}), pokerBlindsOrigin: gameReturn },
    "", window.location.pathname);
}

async function returnFromBlinds() {
  const origin = gameReturn;
  if (validGameReturn(origin)) {
    const [, , encodedId, resultScreen] = origin.path.split("/");
    let sessionId;
    try { sessionId = decodeURIComponent(encodedId); } catch { sessionId = ""; }
    if (sessionId) {
      // The session module performs the usual audience/snapshot checks.
      const { openSession, openSessionResults } = await import("./session.js");
      if (!validGameReturn(origin) || document.body.dataset.screen !== "blinds") return;
      if (origin.mode === "rebuy" || origin.mode === "cash-out") state.sessionPlayerActionMode = origin.mode;
      if (resultScreen === "results") await openSessionResults(sessionId, { replace: true });
      else await openSession(sessionId, { replace: true });
      if (window.location.pathname === origin.path && validGameReturn(origin)) {
        window.scrollTo({ top: origin.scroll, left: 0 });
        gameReturn = null;
        return;
      }
    }
  }
  gameReturn = null;
  setScreen("lobby");
  replaceRoute("/");
}

let initAbortController = null;

export function initBlindsClock() {
  if (initAbortController) initAbortController.abort();
  initAbortController = new AbortController();
  const { signal } = initAbortController;

  if (tickerId) window.clearInterval(tickerId);
  if (resyncId) window.clearInterval(resyncId);
  if (audioContext) { audioContext.close(); audioContext = null; audioWarmupDone = false; }

  tickerId = window.setInterval(() => {
    if (document.body.dataset.screen !== "blinds") return;
    tickRuntime();
    renderBlindsClock({ updateEditor: false });
  }, 1000);

  resyncId = window.setInterval(() => {
    if (document.body.dataset.screen === "blinds") void refreshBlindClock({ silent: true });
  }, 15000);

  window.addEventListener("poker-audience-change", () => {
    gameReturn = null;
    clearClock();
    renderBlindsClock();
  }, { signal });
  window.addEventListener("offline", () => {
    requestVersion++;
    refreshTask = null;
    useSnapshot();
    renderBlindsClock();
  }, { signal });
  window.addEventListener("online", () => {
    if (document.body.dataset.screen === "blinds") void refreshBlindClock({ silent: true });
  }, { signal });

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible" && document.body.dataset.screen === "blinds") {
      void unlockAudio();
      await refreshBlindClock({ silent: true });
    }
  }, { signal });

  document.addEventListener("pointerdown", () => {
    if (document.body.dataset.screen === "blinds") {
      void unlockAudio();
    }
  }, { signal });

  document.getElementById("open-blinds-clock-btn")?.addEventListener("click", async () => {
    await openBlindsClock();
  }, { signal });

  document.getElementById("header-blinds-clock-btn")?.addEventListener("click", async () => {
    await openBlindsClock();
  }, { signal });

  document.getElementById("blinds-open-presentation-btn")?.addEventListener("click", async () => {
    await openBlindsClock({ mode: "presentation", replace: true });
  }, { signal });

  document.getElementById("blinds-exit-presentation-btn")?.addEventListener("click", async () => {
    await openBlindsClock({ mode: "default", replace: true });
  }, { signal });

  document.getElementById("blinds-push-toggle-btn")?.addEventListener("click", async () => {
    await togglePushSubscription();
  }, { signal });

  document.getElementById("blinds-push-test-btn")?.addEventListener("click", async () => {
    await sendPushTest();
  }, { signal });

  document.getElementById("blinds-push-warning-60")?.addEventListener("change", async (event) => {
    const target = event.currentTarget;
    if (!(target instanceof HTMLInputElement)) return;
    await updatePushSettings({ notifyWarning60: target.checked });
  }, { signal });

  document.getElementById("blinds-push-warning-10")?.addEventListener("change", async (event) => {
    const target = event.currentTarget;
    if (!(target instanceof HTMLInputElement)) return;
    await updatePushSettings({ notifyWarning10: target.checked });
  }, { signal });

  document.getElementById("blinds-back-home-btn")?.addEventListener("click", () => {
    void returnFromBlinds();
  }, { signal });

  document.getElementById("blinds-toggle-editor-btn")?.addEventListener("click", () => {
    editorOpen = !editorOpen;
    renderBlindsClock({ updateEditor: true });
  }, { signal });

  document.getElementById("blinds-toggle-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    const action = currentToggleAction();
    if (!action) return;

    if (action === "start" || action === "resume") {
      await unlockAudio();
    }

    const res = await runClockChange(target,
      action === "start" ? startBlindClock : action === "pause" ? pauseBlindClock : resumeBlindClock);

    handleMutationResult(res, {
      eventMessage:
        action === "start"
          ? t("blinds.eventStarted")
          : action === "pause"
            ? t("blinds.eventPaused")
            : t("blinds.eventResumed"),
      eventTone: action === "pause" ? "warning" : "success",
      errorMessage: t("error.internal_error"),
    });
  }, { signal });

  document.getElementById("blinds-reset-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    const confirmed = await openModal({
      title: t("blinds.resetTitle"),
      description: t("blinds.resetDescription"),
      confirmText: t("blinds.resetTimer"),
      confirmClass: "secondary",
    });
    if (!confirmed) return;

    const res = await runClockChange(target, resetBlindClock);
    handleMutationResult(res, {
      eventMessage: t("blinds.eventReset"),
      eventTone: "warning",
      errorMessage: t("error.internal_error"),
    });
  }, { signal });

  document.getElementById("blinds-reset-default-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    const confirmed = await openModal({
      title: t("blinds.resetDefaultTitle"),
      description: t("blinds.resetDefaultDescription"),
      confirmText: t("blinds.resetDefault"),
      confirmClass: "secondary",
    });
    if (!confirmed) return;

    const res = await runClockChange(target, resetBlindClockToDefault);
    handleMutationResult(res, {
      eventMessage: t("blinds.eventResetDefault"),
      eventTone: "warning",
      errorMessage: t("error.internal_error"),
    });
  }, { signal });

  document.getElementById("blinds-previous-level-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    await unlockAudio();
    const res = await runClockChange(target, previousBlindClockLevel);
    handleMutationResult(res, {
      eventMessage: t("blinds.eventLevelMoved"),
      eventTone: "warning",
      errorMessage: t("error.internal_error"),
    });
  }, { signal });

  document.getElementById("blinds-next-level-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    await unlockAudio();
    const res = await runClockChange(target, nextBlindClockLevel);
    handleMutationResult(res, {
      eventMessage: t("blinds.eventLevelMoved"),
      eventTone: "warning",
      errorMessage: t("error.internal_error"),
    });
  }, { signal });

  document.getElementById("blinds-add-level-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    if (!clockState) return;

    const levels = clockState.levels.map(cloneLevelInput);
    const last = levels.at(-1) || { small_blind: 10, big_blind: 20, duration_minutes: 30 };
    levels.push({
      small_blind: Number(last.small_blind) || 10,
      big_blind: Number(last.big_blind) || 20,
      duration_minutes: Number(last.duration_minutes) || 30,
    });

    const res = await runClockChange(target, () => updateBlindClockLevels(levels));
    handleMutationResult(res, {
      successMessageFromBody: (body) =>
        t("notice.blindsLevelAdded", { level: body?.levels?.length || levels.length }),
      errorMessage: t("error.invalid_blind_clock_level"),
      onSuccess: (body) => {
        selectedLevelIndex = Math.max((body?.levels?.length || levels.length) - 1, 0);
      },
    });
  }, { signal });

  document.getElementById("blinds-delete-level-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    if (!clockState?.levels?.[selectedLevelIndex]) return;

    const confirmed = await openModal({
      title: t("blinds.deleteLevelTitle"),
      description: t("blinds.deleteLevelDescription", {
        level: selectedLevelIndex + 1,
      }),
      confirmText: t("blinds.deleteLevel"),
      confirmClass: "danger",
    });
    if (!confirmed) return;

    const levels = clockState.levels
      .map(cloneLevelInput)
      .filter((_, index) => index !== selectedLevelIndex);

    const deletedLevelNumber = selectedLevelIndex + 1;
    const res = await runClockChange(target, () => updateBlindClockLevels(levels));
    handleMutationResult(res, {
      successMessage: t("notice.blindsLevelDeleted", { level: deletedLevelNumber }),
      errorMessage: t("error.invalid_blind_clock_level"),
      onSuccess: () => {
        selectedLevelIndex = Math.max(Math.min(selectedLevelIndex, levels.length - 1), 0);
      },
    });
  }, { signal });

  document.getElementById("blinds-delete-all-levels-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    const confirmed = await openModal({
      title: t("blinds.deleteAllLevelsTitle"),
      description: t("blinds.deleteAllLevelsDescription"),
      confirmText: t("blinds.deleteAllLevels"),
      confirmClass: "danger",
    });
    if (!confirmed) return;

    const res = await runClockChange(target, () => updateBlindClockLevels([]));
    handleMutationResult(res, {
      successMessage: t("notice.blindsAllLevelsDeleted"),
      errorMessage: t("error.blind_clock_has_no_levels"),
    });
  }, { signal });

  document.getElementById("blinds-save-level-btn")?.addEventListener("click", async () => {
    const target = mutationTarget();
    if (!target) return;
    if (!clockState?.levels?.[selectedLevelIndex]) return;

    const sbInput = document.getElementById("blinds-level-sb");
    const bbInput = document.getElementById("blinds-level-bb");
    const durationInput = document.getElementById("blinds-level-duration");
    const applyDurationInput = document.getElementById("blinds-apply-duration-next");
    if (!(sbInput instanceof HTMLInputElement) || !(bbInput instanceof HTMLInputElement) || !(durationInput instanceof HTMLInputElement)) {
      return;
    }

    const smallBlind = Number(sbInput.value);
    const bigBlind = Number(bbInput.value);
    const durationMinutes = Number(durationInput.value);
    if (
      !Number.isFinite(smallBlind) ||
      smallBlind <= 0 ||
      !Number.isFinite(bigBlind) ||
      bigBlind <= 0 ||
      !Number.isFinite(durationMinutes) ||
      durationMinutes <= 0
    ) {
      showNotice(t("error.invalid_blind_clock_level"), "error");
      return;
    }

    const levels = clockState.levels.map(cloneLevelInput);
    levels[selectedLevelIndex] = {
      small_blind: smallBlind,
      big_blind: bigBlind,
      duration_minutes: durationMinutes,
    };
    if (applyDurationInput instanceof HTMLInputElement && applyDurationInput.checked) {
      for (let index = selectedLevelIndex + 1; index < levels.length; index += 1) {
        levels[index] = {
          ...levels[index],
          duration_minutes: durationMinutes,
        };
      }
    }

    const res = await runClockChange(target, () => updateBlindClockLevels(levels));
    handleMutationResult(res, {
      successMessage: t("notice.blindsLevelSaved", { level: selectedLevelIndex + 1 }),
      errorMessage: t("error.invalid_blind_clock_level"),
    });
  }, { signal });

  document.getElementById("blinds-level-select")?.addEventListener("change", (event) => {
    const target = event.currentTarget;
    if (!(target instanceof HTMLSelectElement)) return;
    selectedLevelIndex = clampLevelIndex(Number(target.value), clockState?.levels?.length || 0);
    renderBlindsClock({ updateEditor: true });
  }, { signal });
}

export function openBlindsClock({ replace = false, mode = "default", cacheOnly = false } = {}) {
  const entering = document.body.dataset.screen !== "blinds";
  if (entering) rememberGameReturn();
  if (!validGameReturn(gameReturn) && validGameReturn(window.history.state?.pokerBlindsOrigin))
    gameReturn = window.history.state.pokerBlindsOrigin;
  setScreen("blinds");
  setBlindsMode(mode);
  if (replace) replaceRoute(routeToBlinds(mode));
  else pushRoute(routeToBlinds(mode));
  persistReturnRoute();

  const scope = accountScope();
  if (clockScope !== scope || (!clockVerified && !currentScopeUsable())) clearClock();
  clockScope = scope;
  if (!clockState && currentScopeUsable()) {
    const saved = readViewCache(CLOCK_CACHE_KEY);
    if (validClock(saved?.clock) && Number.isFinite(saved.observedAt) && saved.observedAt <= Date.now()) {
      clockObservedAt = saved.observedAt;
      applyClockState(saved.clock, { announceLevelChange: false });
      useSnapshot();
    }
  }
  if (navigator.onLine === false || entering || cacheOnly) useSnapshot();
  renderBlindsClock();
  if (cacheOnly || !canReadRemote()) return;
  void refreshBlindClock({ silent: Boolean(clockState), announceLevelChange: false });
  // Push configuration/registration must never hold up the route or timer.
  if (supportsWebPush()) void refreshPushState();
}

export function renderBlindsClock({ updateEditor = true } = {}) {
  const hasGameReturn = validGameReturn(gameReturn);
  const backLabel = document.getElementById("blinds-back-label");
  const backButton = document.getElementById("blinds-back-home-btn");
  const backIcon = document.getElementById("blinds-back-icon");
  const label = t(hasGameReturn ? "blinds.returnGame" : "nav.backHome");
  if (backLabel && backLabel.textContent !== label) backLabel.textContent = label;
  if (backButton) { backButton.setAttribute("aria-label", label); backButton.title = label; }
  if (backIcon) {
    const icon = hasGameReturn ? "/static/svg/07-chevron-right-white.svg" : "/static/svg/01-home-filled-white.svg";
    if (backIcon.getAttribute("src") !== icon) backIcon.setAttribute("src", icon);
    backIcon.classList.toggle("is-back-chevron", hasGameReturn);
  }
  const currentLevelEl = document.getElementById("blinds-current-level");
  const currentBlindEl = document.getElementById("blinds-current-blinds");
  const nextBlindEl = document.getElementById("blinds-next-blinds");
  const timerEl = document.getElementById("blinds-timer");
  const statusEl = document.getElementById("blinds-status");
  const totalLevelsEl = document.getElementById("blinds-total-levels");
  const upcomingLevelsEl = document.getElementById("blinds-upcoming-levels");
  const toggleButton = document.getElementById("blinds-toggle-btn");
  const toggleEditorButton = document.getElementById("blinds-toggle-editor-btn");
  const prevButton = document.getElementById("blinds-previous-level-btn");
  const nextButton = document.getElementById("blinds-next-level-btn");
  const pushButton = document.getElementById("blinds-push-toggle-btn");
  const pushTestButton = document.getElementById("blinds-push-test-btn");
  const pushWarning60 = document.getElementById("blinds-push-warning-60");
  const pushWarning10 = document.getElementById("blinds-push-warning-10");
  const pushSettingsWrap = document.getElementById("blinds-push-settings");

  const levels = Array.isArray(clockState?.levels) ? clockState.levels : [];
  const currentLevel = levels[runtimeLevelIndex] || null;
  const nextLevel = levels[runtimeLevelIndex + 1] || null;
  const status = runtimeStatus || clockState?.status || "idle";

  const canChange = Boolean(mutationTarget());
  if (currentLevelEl) {
    currentLevelEl.textContent =
      runtimeLevelIndex >= 0 ? t("blinds.levelValue", { level: runtimeLevelIndex + 1 }) : "-";
  }
  if (currentBlindEl) {
    currentBlindEl.textContent = currentLevel
      ? `${formatNumber(currentLevel.small_blind)} / ${formatNumber(currentLevel.big_blind)}`
      : "-";
  }
  if (nextBlindEl) {
    nextBlindEl.textContent = nextLevel
      ? `${formatNumber(nextLevel.small_blind)} / ${formatNumber(nextLevel.big_blind)}`
      : t("blinds.noNextLevel");
  }
  if (timerEl) {
    timerEl.textContent = clockState ? formatDuration(runtimeRemainingSeconds) : "--:--";
    timerEl.classList.toggle("is-warning", status === "running" && runtimeRemainingSeconds <= 60 && runtimeRemainingSeconds > 10);
    timerEl.classList.toggle("is-danger", status === "running" && runtimeRemainingSeconds <= 10);
  }
  if (statusEl) {
    const label =
      status === "idle"
        ? t("blinds.statusStopped")
        : t(`blinds.status${capitalize(status)}`);
    statusEl.textContent = clockState
      ? (clockVerified ? label : label + " · " + t("blinds.snapshot"))
      : t(refreshTask ? "blinds.waiting" : "blinds.unavailable");
    statusEl.classList.toggle("status-finished", status === "finished");
    statusEl.classList.toggle("status-active", status !== "finished");
  }
  const presentationState = document.getElementById("blinds-presentation-state");
  if (presentationState) {
    presentationState.hidden = document.body.dataset.blindsMode !== "presentation" || clockVerified;
    presentationState.textContent = clockState ? t("blinds.snapshot")
      : t(refreshTask ? "blinds.waiting" : "blinds.unavailable");
  }
  const staleEnd = document.getElementById("blinds-stale-end");
  if (staleEnd) staleEnd.hidden = !clockState || clockVerified || runtimeStatus !== "running" || runtimeRemainingSeconds > 0;
  if (totalLevelsEl) {
    totalLevelsEl.textContent = formatNumber(levels.length);
  }
  if (upcomingLevelsEl) {
    upcomingLevelsEl.textContent = formatNumber(Math.max(levels.length - runtimeLevelIndex - 1, 0));
  }

  if (toggleButton) {
    const action = currentToggleAction();
    toggleButton.disabled = !canChange || !action;
    toggleButton.textContent =
      action === "pause"
        ? t("blinds.pause")
        : action === "resume"
          ? t("blinds.resume")
          : t("blinds.start");
    toggleButton.classList.toggle("secondary", action === "pause");
  }
  if (toggleEditorButton) {
    toggleEditorButton.textContent = editorOpen ? t("blinds.closeEditor") : t("blinds.editStructure");
  }
  const resetButton = document.getElementById("blinds-reset-btn");
  if (resetButton) resetButton.disabled = !canChange;
  if (prevButton) prevButton.disabled = !canChange || runtimeLevelIndex <= 0 || levels.length === 0;
  if (nextButton) nextButton.disabled = !canChange || runtimeLevelIndex < 0 || runtimeLevelIndex >= levels.length - 1;
  if (pushButton) {
    pushButton.hidden = !pushConfig?.enabled;
    pushButton.disabled = !canChange || pushBusy || !pushConfig?.enabled;
    pushButton.textContent = !pushConfig?.enabled
      ? t("blinds.alertsUnsupported")
      : pushSubscribed
        ? t("blinds.disableAlerts")
        : t("blinds.enableAlerts");
  }
  if (pushTestButton) {
    pushTestButton.hidden = !pushConfig?.enabled;
    pushTestButton.disabled = !canChange || pushBusy || !pushConfig?.enabled || !pushSubscribed;
  }
  if (pushSettingsWrap) {
    pushSettingsWrap.hidden = !pushConfig?.enabled;
  }
  if (pushWarning60 instanceof HTMLInputElement) {
    pushWarning60.checked = pushSettings.notifyWarning60;
    pushWarning60.disabled = !canChange || pushBusy || !pushConfig?.enabled;
  }
  if (pushWarning10 instanceof HTMLInputElement) {
    pushWarning10.checked = pushSettings.notifyWarning10;
    pushWarning10.disabled = !canChange || pushBusy || !pushConfig?.enabled;
  }

  if (updateEditor) {
    renderLevelEditor();
  }
}

function renderLevelEditor() {
  const structurePanel = document.getElementById("blinds-structure-panel");
  const shell = document.getElementById("blinds-structure-shell");
  const collapsedWrap = document.getElementById("blinds-structure-collapsed");
  const collapsedSelect = document.getElementById("blinds-level-select-collapsed");
  const collapsedSummary = document.getElementById("blinds-collapsed-summary");
  const select = document.getElementById("blinds-level-select");
  const lockHint = document.getElementById("blinds-level-lock-hint");
  const sbInput = document.getElementById("blinds-level-sb");
  const bbInput = document.getElementById("blinds-level-bb");
  const durationInput = document.getElementById("blinds-level-duration");
  const addButton = document.getElementById("blinds-add-level-btn");
  const saveButton = document.getElementById("blinds-save-level-btn");
  const deleteButton = document.getElementById("blinds-delete-level-btn");
  const deleteAllButton = document.getElementById("blinds-delete-all-levels-btn");
  const resetDefaultButton = document.getElementById("blinds-reset-default-btn");
  const applyDurationInput = document.getElementById("blinds-apply-duration-next");

  if (
    !(collapsedSelect instanceof HTMLSelectElement) ||
    !(select instanceof HTMLSelectElement) ||
    !(sbInput instanceof HTMLInputElement) ||
    !(bbInput instanceof HTMLInputElement) ||
    !(durationInput instanceof HTMLInputElement)
  ) {
    return;
  }

  const levels = Array.isArray(clockState?.levels) ? clockState.levels : [];
  selectedLevelIndex = clampLevelIndex(selectedLevelIndex, levels.length);
  const selectedLevel = levels[selectedLevelIndex] || null;
  const locked = isSelectedLevelLocked();
  const canChange = Boolean(mutationTarget());
  const canEdit = canChange && editorOpen && runtimeStatus !== "finished";

  if (structurePanel) structurePanel.classList.toggle("is-editing", editorOpen);
  if (shell) shell.hidden = !editorOpen;
  if (collapsedWrap) collapsedWrap.hidden = editorOpen;

  const optionsMarkup = levels.length
    ? levels
        .map((level, index) => {
          const suffix =
            index < runtimeLevelIndex
              ? t("blinds.levelLocked")
              : index === runtimeLevelIndex
                ? t("blinds.levelCurrent")
                : "";
          const label = `${t("blinds.levelValue", { level: index + 1 })} - ${formatNumber(level.small_blind)}/${formatNumber(level.big_blind)} · ${formatNumber(level.duration_minutes)} ${t("blinds.minutesShort")}${suffix ? ` · ${suffix}` : ""}`;
          return `<option value="${index}">${escapeHtml(label)}</option>`;
        })
        .join("")
    : `<option value="">${escapeHtml(t("blinds.noLevels"))}</option>`;

  select.innerHTML = optionsMarkup;
  collapsedSelect.innerHTML = optionsMarkup;

  if (levels.length) {
    select.value = String(selectedLevelIndex);
    collapsedSelect.value = String(selectedLevelIndex);
  }
  select.disabled = levels.length === 0;
  collapsedSelect.disabled = levels.length === 0;

  collapsedSelect.onchange = (event) => {
    const target = event.currentTarget;
    if (!(target instanceof HTMLSelectElement)) return;
    selectedLevelIndex = clampLevelIndex(Number(target.value), levels.length);
    renderBlindsClock({ updateEditor: true });
  };

  setEditorInputValueUnlessFocused(
    sbInput,
    selectedLevel ? String(selectedLevel.small_blind) : "",
  );
  setEditorInputValueUnlessFocused(
    bbInput,
    selectedLevel ? String(selectedLevel.big_blind) : "",
  );
  setEditorInputValueUnlessFocused(
    durationInput,
    selectedLevel ? String(selectedLevel.duration_minutes) : "",
  );

  sbInput.disabled = locked || !canEdit;
  bbInput.disabled = locked || !canEdit;
  durationInput.disabled = locked || !canEdit;
  if (applyDurationInput instanceof HTMLInputElement) {
    applyDurationInput.disabled = locked || !canEdit || selectedLevelIndex >= levels.length - 1;
  }
  if (saveButton) saveButton.disabled = locked || !canEdit;
  if (deleteButton) deleteButton.disabled = locked || levels.length <= 1 || !canEdit;
  if (deleteAllButton) deleteAllButton.disabled = !canChange || levels.length === 0 || runtimeStatus !== "idle";
  if (resetDefaultButton) resetDefaultButton.disabled = !canChange;
  if (addButton) {
    addButton.disabled = !canChange || runtimeStatus === "finished";
    addButton.hidden = !editorOpen;
  }
  if (deleteAllButton) {
    deleteAllButton.hidden = !editorOpen;
  }

  if (collapsedSummary) {
    if (!selectedLevel) {
      collapsedSummary.textContent = t("blinds.noLevels");
    } else {
      collapsedSummary.textContent = `${t("blinds.levelValue", { level: selectedLevelIndex + 1 })} · ${formatNumber(selectedLevel.small_blind)}/${formatNumber(selectedLevel.big_blind)} · ${selectedLevel.duration_minutes} ${t("blinds.minutesShort")}`;
    }
  }

  if (lockHint) {
    if (!selectedLevel) {
      lockHint.hidden = false;
      lockHint.textContent = t("blinds.noLevels");
    } else if (locked && runtimeStatus === "running") {
      lockHint.hidden = false;
      lockHint.textContent =
        selectedLevelIndex === runtimeLevelIndex
          ? t("blinds.lockedCurrentLevelWhileRunning")
          : t("blinds.lockedCompletedLevel");
    } else if (locked && runtimeStatus !== "idle") {
      lockHint.hidden = false;
      lockHint.textContent = t("blinds.lockedCompletedLevel");
    } else {
      lockHint.hidden = true;
      lockHint.textContent = "";
    }
  }
}

function setEditorInputValueUnlessFocused(input, value) {
  if (document.activeElement === input) return;
  input.value = value;
}

function validClock(value) {
  return Boolean(value && ["idle", "running", "paused", "finished"].includes(value.status) &&
    Array.isArray(value.levels) && value.levels.every(level => level &&
      [level.small_blind, level.big_blind, level.duration_minutes].every(n => Number.isSafeInteger(n) && n > 0)) &&
    Number.isInteger(value.current_level_index) &&
    (value.levels.length ? value.current_level_index >= 0 && value.current_level_index < value.levels.length :
      value.current_level_index === -1 && value.status === "idle") &&
    Number.isSafeInteger(value.remaining_seconds) && value.remaining_seconds >= 0);
}

function clearClock() {
  audienceVersion++;
  requestVersion++;
  refreshTask = changeTask = null;
  clockScope = "";
  clockState = null;
  clockVerified = false;
  clockObservedAt = 0;
  runtimeRemainingSeconds = selectedLevelIndex = 0;
  runtimeStatus = "idle";
  runtimeLevelIndex = -1;
  editorOpen = false;
  pushConfig = null;
  pushSubscribed = false;
  const flash = document.getElementById("blinds-level-flash");
  if (flash) flash.hidden = true;
  for (const id of ["blinds-level-flash-label", "blinds-level-flash-level", "blinds-level-flash-blinds"])
    document.getElementById(id)?.replaceChildren();
  for (const id of ["blinds-level-sb", "blinds-level-bb", "blinds-level-duration"]) {
    const input = document.getElementById(id);
    if (input) input.value = "";
  }
}

function canReadRemote() {
  return navigator.onLine !== false && state.authChecked && Boolean(accountScope());
}

function mutationTarget() {
  return !changeTask && clockVerified && canReadRemote() && clockScope === accountScope()
    ? { scope: clockScope, version: audienceVersion } : null;
}

function acceptClock(body, announceLevelChange) {
  clockScope = accountScope();
  clockObservedAt = Date.now();
  clockVerified = true;
  applyClockState(body, { announceLevelChange });
  writeViewCache(CLOCK_CACHE_KEY, { observedAt: clockObservedAt, clock: body }, clockScope);
  if (navigator.onLine === false) useSnapshot();
}

function useSnapshot() {
  clockVerified = false;
  if (!clockState) return;
  if (!currentScopeUsable() || clockScope !== accountScope()) { clearClock(); return; }
  // Estimate only the last *confirmed* level. Other devices may have paused or
  // skipped it, so do not announce or infer the next level from an old copy.
  runtimeStatus = clockState.status;
  runtimeLevelIndex = clockState.current_level_index;
  runtimeRemainingSeconds = clockState.remaining_seconds;
  runtimeTickAtMs = clockObservedAt;
  tickRuntime();
}

function handleClockUnavailable(res) {
  if ([401, 403].includes(res?.status)) {
    writeViewCache(CLOCK_CACHE_KEY, null, clockScope);
    clearClock();
  } else useSnapshot();
}

// Read only; mutations are never retried, queued, or applied optimistically.
async function runClockChange(target, send) {
  if (!mutationTarget() || target.version !== audienceVersion || target.scope !== accountScope()) return null;
  requestVersion++;
  refreshTask = null;
  changeTask = target;
  renderBlindsClock();
  try {
    const result = await send();
    if (target.version !== audienceVersion || target.scope !== accountScope()) return null;
    return { ...result, target };
  } finally {
    if (changeTask === target) {
      changeTask = null;
      renderBlindsClock();
    }
  }
}

async function refreshBlindClock({ silent = false, announceLevelChange = true } = {}) {
  if (!canReadRemote() || changeTask || refreshTask) return;
  const scope = accountScope();
  const version = ++requestVersion;
  refreshTask = version;
  if (!clockState) renderBlindsClock();
  try {
    const res = await getBlindClock();
    if (version !== requestVersion || scope !== accountScope()) return;
    if (res.ok && validClock(res.body)) {
      acceptClock(res.body, announceLevelChange && document.body.dataset.screen === "blinds");
    } else {
      handleClockUnavailable(res);
      if (!silent && !clockState && document.body.dataset.screen === "blinds")
        showNotice(describeError(res, t("error.internal_error")), "error");
    }
  } finally {
    if (refreshTask === version) refreshTask = null;
    renderBlindsClock();
  }
}

function applyClockState(body, { announceLevelChange = true } = {}) {
  const previousLevel = runtimeLevelIndex;
  const previousStatus = runtimeStatus;

  clockState = body;
  runtimeStatus = body.status || "idle";
  runtimeLevelIndex = Number.isInteger(body.current_level_index) ? body.current_level_index : -1;
  runtimeRemainingSeconds = Math.max(Number(body.remaining_seconds) || 0, 0);
  runtimeTickAtMs = Date.now();
  selectedLevelIndex = clampLevelIndex(selectedLevelIndex, clockState?.levels?.length || 0);

  if (
    announceLevelChange &&
    previousLevel >= 0 &&
    runtimeLevelIndex >= 0 &&
    runtimeLevelIndex !== previousLevel
  ) {
    showHeroEvent({
      label: t("blinds.levelStarted"),
      tone: "success",
      levelIndex: runtimeLevelIndex,
    });
    playLevelChangeAlert();
  } else if (previousStatus === "paused" && runtimeStatus === "running") {
    void unlockAudio();
  }

  lastCountdownAlertKey = "";
}

function tickRuntime() {
  if (!clockState) return;
  if (clockScope !== accountScope() || (!clockVerified && !currentScopeUsable())) {
    clearClock();
    renderBlindsClock();
    return;
  }

  const now = Date.now();
  const elapsedSeconds = Math.floor((now - runtimeTickAtMs) / 1000);
  if (elapsedSeconds <= 0) return;

  runtimeTickAtMs += elapsedSeconds * 1000;
  if (runtimeStatus !== "running") return;

  if (!clockVerified) {
    runtimeRemainingSeconds = Math.max(runtimeRemainingSeconds - elapsedSeconds, 0);
    return;
  }
  const levels = Array.isArray(clockState.levels) ? clockState.levels : [];
  let remaining = runtimeRemainingSeconds - elapsedSeconds;
  let levelIndex = runtimeLevelIndex;

  while (remaining <= 0 && levelIndex >= 0 && levelIndex < levels.length - 1) {
    levelIndex += 1;
    remaining += Number(levels[levelIndex].duration_minutes || 0) * 60;
    showHeroEvent({
      label: t("blinds.levelStarted"),
      tone: "success",
      levelIndex,
    });
    playLevelChangeAlert();
  }

  if (remaining <= 0 && levelIndex === levels.length - 1) {
    runtimeStatus = "finished";
    runtimeRemainingSeconds = 0;
    runtimeLevelIndex = levelIndex;
    showHeroEvent({
      label: t("blinds.eventFinished"),
      tone: "warning",
      levelIndex,
    });
    playLevelChangeAlert();
    return;
  }

  runtimeRemainingSeconds = Math.max(remaining, 0);
  runtimeLevelIndex = levelIndex;
  maybePlayCountdownWarning();
}

function maybePlayCountdownWarning() {
  if (runtimeStatus !== "running" || runtimeLevelIndex < 0) return;

  const warningKey =
    runtimeRemainingSeconds <= 10
      ? `${runtimeLevelIndex}:danger:${runtimeRemainingSeconds}`
      : runtimeRemainingSeconds <= 60
        ? `${runtimeLevelIndex}:warning`
        : `${runtimeLevelIndex}:clear`;
  if (warningKey === lastCountdownAlertKey) return;
  lastCountdownAlertKey = warningKey;

  if (runtimeRemainingSeconds <= 10) {
    playWarningAlert();
    return;
  }

  if (runtimeRemainingSeconds === 60) {
    playWarningAlert();
  }
}

function isSelectedLevelLocked() {
  if (!clockState?.levels?.[selectedLevelIndex]) return true;
  if (runtimeStatus === "idle") return false;
  if (runtimeStatus === "running") return selectedLevelIndex <= runtimeLevelIndex;
  if (runtimeStatus === "paused") return selectedLevelIndex < runtimeLevelIndex;
  return selectedLevelIndex <= runtimeLevelIndex;
}

function cloneLevelInput(level) {
  return {
    small_blind: Number(level.small_blind) || 0,
    big_blind: Number(level.big_blind) || 0,
    duration_minutes: Number(level.duration_minutes) || 0,
  };
}

function clampLevelIndex(value, levelsLength) {
  if (levelsLength <= 0) return 0;
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0) return 0;
  return Math.min(index, levelsLength - 1);
}

function formatDuration(totalSeconds) {
  const seconds = Math.max(Number(totalSeconds) || 0, 0);
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(restSeconds).padStart(2, "0")}`;
}

function handleMutationResult(
  res,
  {
    successMessage = "",
    successMessageFromBody = null,
    eventMessage = "",
    eventMessageFromBody = null,
    eventTone = "success",
    errorMessage = t("error.internal_error"),
    onSuccess = null,
  } = {},
) {
  if (!res || res.target.version !== audienceVersion || res.target.scope !== accountScope()) return;
  if (!res.ok || !validClock(res.body)) {
    if (!res.status || [401, 403].includes(res.status) || res.status >= 500) handleClockUnavailable(res);
    renderBlindsClock();
    showNotice(describeError(res, errorMessage), "error");
    return;
  }

  if (typeof onSuccess === "function") {
    onSuccess(res.body);
  }
  acceptClock(res.body, false);
  renderBlindsClock({ updateEditor: true });

  const eventLabel = typeof eventMessageFromBody === "function"
    ? eventMessageFromBody(res.body)
    : eventMessage;
  if (eventLabel) {
    showHeroEvent({
      label: eventLabel,
      tone: eventTone,
      levelIndex: runtimeLevelIndex,
    });
    return;
  }

  const noticeMessage = typeof successMessageFromBody === "function"
    ? successMessageFromBody(res.body)
    : successMessage;
  if (noticeMessage) {
    showNotice(noticeMessage, "success");
  }
}

function currentToggleAction() {
  if (!clockState || !Array.isArray(clockState.levels) || clockState.levels.length === 0) {
    return null;
  }
  if (runtimeStatus === "running") return "pause";
  if (runtimeStatus === "paused") return "resume";
  if (runtimeStatus === "finished") return null;
  return "start";
}

let swRegistrationPromise = null;
function getSwRegistration() {
  if (!swRegistrationPromise) {
    swRegistrationPromise = navigator.serviceWorker.register("/sw.js");
  }
  return swRegistrationPromise;
}

async function refreshPushState() {
  const version = audienceVersion;
  pushSupported = supportsWebPush();
  pushSettings = loadStoredPushSettings();

  const configRes = await getPushConfig();
  if (version !== audienceVersion) return;
  pushConfig = configRes.ok && configRes.body ? configRes.body : { enabled: false };

  if (!pushSupported || !pushConfig.enabled) {
    pushSubscribed = false;
    renderBlindsClock({ updateEditor: false });
    return;
  }

  try {
    const registration = await getSwRegistration();
    const subscription = await registration.pushManager.getSubscription();
    if (version !== audienceVersion) return;
    pushSubscribed = Boolean(subscription);
    if (subscription) {
      await loadPushSettings(subscription.endpoint);
    }
  } catch {
    pushSubscribed = false;
  }

  renderBlindsClock({ updateEditor: false });
}

async function togglePushSubscription() {
  if (!mutationTarget()) return;
  if (pushBusy) return;

  if (!supportsWebPush()) {
    showNotice(t("notice.pushUnsupported"), "error");
    return;
  }
  if (isIOS() && !isStandaloneDisplayMode()) {
    showNotice(t("notice.pushRequiresHomeScreen"), "error");
    return;
  }

  if (!pushConfig) {
    const configRes = await getPushConfig();
    pushConfig = configRes.ok && configRes.body ? configRes.body : { enabled: false };
  }
  if (!pushConfig?.enabled || !pushConfig?.public_key) {
    showNotice(t("notice.pushUnavailable"), "error");
    return;
  }

  pushBusy = true;
  renderBlindsClock({ updateEditor: false });

  try {
    const registration = await getSwRegistration();
    let subscription = await registration.pushManager.getSubscription();

    if (subscription) {
      await unsubscribeBlindClockPush(subscription.endpoint);
      await subscription.unsubscribe();
      pushSubscribed = false;
      storePushSettings(pushSettings);
      showNotice(t("notice.pushDisabled"), "success");
      return;
    }

    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      showNotice(t("notice.pushPermissionDenied"), "error");
      return;
    }

    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64URLToUint8Array(pushConfig.public_key),
    });

    const subscriptionJSON = subscription.toJSON();
    const res = await subscribeBlindClockPush(
      subscriptionJSON,
      navigator.userAgent || "",
      pushSettings,
    );
    if (!res.ok) {
      showNotice(describeError(res, t("error.internal_error")), "error");
      return;
    }

    pushSubscribed = true;
    await loadPushSettings(subscription.endpoint);
    showNotice(t("notice.pushEnabled"), "success");
  } catch (error) {
    showNotice(String(error || t("error.internal_error")), "error");
  } finally {
    pushBusy = false;
    renderBlindsClock({ updateEditor: false });
  }
}

async function loadPushSettings(endpoint) {
  const version = audienceVersion;
  const res = await getBlindClockPushStatus(endpoint);
  if (version !== audienceVersion) return;
  if (!res.ok || !res.body) {
    pushSettings = loadStoredPushSettings();
    return;
  }

  pushSettings = {
    notifyWarning60: res.body.notify_warning_60 !== false,
    notifyWarning10: res.body.notify_warning_10 !== false,
  };
  storePushSettings(pushSettings);
}

async function updatePushSettings(nextSettings) {
  if (!mutationTarget()) return;
  if (pushBusy) {
    return;
  }

  const previousSettings = { ...pushSettings };
  pushSettings = {
    ...pushSettings,
    ...nextSettings,
  };
  storePushSettings(pushSettings);
  renderBlindsClock({ updateEditor: false });

  if (!pushSubscribed) {
    return;
  }

  try {
    const registration = await getSwRegistration();
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      pushSubscribed = false;
      pushSettings = loadStoredPushSettings();
      showNotice(t("notice.pushSubscriptionMissing"), "error");
      return;
    }

    pushBusy = true;
    renderBlindsClock({ updateEditor: false });

    const res = await subscribeBlindClockPush(
      subscription.toJSON(),
      navigator.userAgent || "",
      pushSettings,
    );
    if (!res.ok) {
      pushSettings = previousSettings;
      storePushSettings(pushSettings);
      showNotice(describeError(res, t("error.internal_error")), "error");
      return;
    }

    showNotice(t("notice.pushSettingsSaved"), "success");
  } catch (error) {
    pushSettings = previousSettings;
    storePushSettings(pushSettings);
    showNotice(String(error || t("error.internal_error")), "error");
  } finally {
    pushBusy = false;
    renderBlindsClock({ updateEditor: false });
  }
}

async function sendPushTest() {
  if (!mutationTarget()) return;
  if (!pushConfig?.enabled || !pushSubscribed || pushBusy) {
    return;
  }

  pushBusy = true;
  renderBlindsClock({ updateEditor: false });

  try {
    const res = await sendBlindClockPushTest();
    if (!res.ok) {
      showNotice(describeError(res, t("error.internal_error")), "error");
      return;
    }

    const delivered = Number(res.body?.delivered) || 0;
    const failed = Number(res.body?.failed) || 0;
    if (failed > 0) {
      const firstError = Array.isArray(res.body?.errors) ? res.body.errors[0] : "";
      showNotice(
        firstError
          ? `${t("blinds.testAlertFailed")} ${firstError}`
          : t("blinds.testAlertFailed"),
        "error",
      );
      return;
    }

    showNotice(t("blinds.testAlertSent", { count: delivered }), "success");
  } finally {
    pushBusy = false;
    renderBlindsClock({ updateEditor: false });
  }
}

function loadStoredPushSettings() {
  try {
    const raw = window.localStorage.getItem(PUSH_SETTINGS_STORAGE_KEY);
    if (!raw) {
      return { notifyWarning60: true, notifyWarning10: true };
    }

    const parsed = JSON.parse(raw);
    return {
      notifyWarning60: parsed?.notifyWarning60 !== false,
      notifyWarning10: parsed?.notifyWarning10 !== false,
    };
  } catch {
    return { notifyWarning60: true, notifyWarning10: true };
  }
}

function storePushSettings(settings) {
  try {
    window.localStorage.setItem(
      PUSH_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        notifyWarning60: settings.notifyWarning60 !== false,
        notifyWarning10: settings.notifyWarning10 !== false,
      }),
    );
  } catch {}
}

function capitalize(value) {
  const str = String(value || "");
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : "";
}

async function unlockAudio() {
  try {
    if (!audioContext) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      audioContext = new Ctx();
    }
    if (audioContext.state === "suspended" || audioContext.state === "interrupted") {
      await audioContext.resume();
    }
    if (!audioWarmupDone && audioContext.state === "running") {
      const osc = audioContext.createOscillator();
      const gain = audioContext.createGain();
      gain.gain.value = 0.00001;
      osc.connect(gain);
      gain.connect(audioContext.destination);
      osc.start();
      osc.stop(audioContext.currentTime + 0.01);
      audioWarmupDone = true;
    }
    return audioContext.state === "running";
  } catch {
    return false;
  }
}

function supportsWebPush() {
  return typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window;
}

function isStandaloneDisplayMode() {
  return window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone === true;
}

function isIOS() {
  const ua = window.navigator.userAgent || "";
  return /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function base64URLToUint8Array(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replaceAll("-", "+").replaceAll("_", "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let idx = 0; idx < raw.length; idx += 1) {
    out[idx] = raw.charCodeAt(idx);
  }
  return out;
}

function playLevelChangeAlert() {
  playTone(880, 0.2, 0.16, "square");
  window.setTimeout(() => playTone(1174, 0.22, 0.18, "square"), 180);
}

function playWarningAlert() {
  playTone(1046, 0.14, 0.22, "square");
}

function playTone(frequency, durationSeconds, gainValue, type = "sine") {
  try {
    if (!audioContext || audioContext.state !== "running") return;
    const osc = audioContext.createOscillator();
    const gain = audioContext.createGain();
    osc.type = type;
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(gainValue, audioContext.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + durationSeconds);
    osc.connect(gain);
    gain.connect(audioContext.destination);
    osc.start();
    osc.stop(audioContext.currentTime + durationSeconds);
  } catch {}
}

function showHeroEvent({ label, tone = "success", levelIndex = runtimeLevelIndex } = {}) {
  const flash = document.getElementById("blinds-level-flash");
  const flashLabel = document.getElementById("blinds-level-flash-label");
  const flashLevel = document.getElementById("blinds-level-flash-level");
  const flashBlinds = document.getElementById("blinds-level-flash-blinds");
  const hero = document.querySelector(".blinds-hero-panel");

  if (!flash || !flashLabel || !flashLevel || !flashBlinds || !hero) {
    return;
  }

  const level = Array.isArray(clockState?.levels) ? clockState.levels[levelIndex] : null;
  flashLabel.textContent = label || "";
  flashLevel.textContent =
    Number.isInteger(levelIndex) && levelIndex >= 0
      ? t("blinds.levelValue", { level: levelIndex + 1 })
      : runtimeStatus === "idle"
        ? t("blinds.statusStopped")
        : t(`blinds.status${capitalize(runtimeStatus || "idle")}`);
  flashBlinds.textContent = level
    ? `${formatNumber(level.small_blind)} / ${formatNumber(level.big_blind)}`
    : runtimeStatus === "finished"
      ? t("blinds.statusFinished")
      : "";

  if (heroEventHideId) window.clearTimeout(heroEventHideId);
  if (heroEventCleanupId) window.clearTimeout(heroEventCleanupId);

  hero.classList.remove("is-event-active", "is-event-warning");
  flash.classList.remove("is-visible", "is-warning");
  flash.hidden = false;

  void flash.offsetWidth;

  hero.classList.add(tone === "warning" ? "is-event-warning" : "is-event-active");
  flash.classList.add("is-visible");
  flash.classList.toggle("is-warning", tone === "warning");

  heroEventHideId = window.setTimeout(() => {
    flash.classList.remove("is-visible");
    hero.classList.remove("is-event-active", "is-event-warning");
    heroEventCleanupId = window.setTimeout(() => {
      flash.hidden = true;
    }, 260);
  }, 2200);
}
