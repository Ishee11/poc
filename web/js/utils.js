import { getLanguage, t } from "./i18n.js";

export function value(id) {
  const el = document.getElementById(id);
  return el ? el.value : "";
}

export function setValue(id, val) {
  const el = document.getElementById(id);
  if (el) el.value = val ?? "";
}

export function formatNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString("ru-RU") : "-";
}

export function formatMoney(value, currency) {
  return `${formatNumber(value)} ${currencySymbol(currency)}`;
}

export function formatChipRate(rate, currency) {
  const language = getLanguage();
  const amount = Number(rate);
  const plural = new Intl.PluralRules(language).select(amount);
  const unit = t(`common.chipCount.${plural}`);
  return t("session.chipRateValue", {
    currencySymbol: currencySymbol(currency),
    chips: formatNumber(rate),
    unit,
  });
}

export function currencySymbol(currency) {
  switch (String(currency || "RUB").toUpperCase()) {
    case "USD":
      return "$";
    case "RUB":
    default:
      return "₽";
  }
}

export function formatDate(v, { seconds = false } = {}) {
  if (!v) return "-";
  const d = new Date(v);
  return isNaN(d.getTime())
    ? String(v)
    : d.toLocaleString(getLanguage() === "ru" ? "ru-RU" : "en-GB", {
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        ...(seconds ? { second: "2-digit" } : {}),
      });
}

export function playerId(player) {
  return player?.player_id || player?.id || "";
}

export function playerName(player) {
  return player?.player_name || player?.name || playerId(player);
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function generateRequestId(prefix = "req") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

let noticeTimer = null;

export function showNotice(message, kind = "info") {
  // A submit failure belongs in the still-open dialog, beside its actions.
  const modal = document.getElementById("modal-root");
  const modalError = modal && !modal.hidden && modal.dataset?.submitting === "true" && kind === "error" ? modal.querySelector?.(".modal-error") : null;
  if (message && modalError) {
    modalError.textContent = message;
    modalError.hidden = false;
    return;
  }
  const el = document.getElementById("page-notice");
  if (!el) return;

  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }

  if (!message) {
    el.hidden = true;
    el.textContent = "";
    el.className = "notice";
    return;
  }

  el.hidden = false;
  el.textContent = message;
  el.className = `notice ${kind}`;

  noticeTimer = setTimeout(() => {
    el.hidden = true;
    el.textContent = "";
    el.className = "notice";
    noticeTimer = null;
  }, 5000);
}

export function describeError(res, fallback = t("error.fallback")) {
  if (!res) return fallback;

  const details = res.body?.details;
  const errorCode = res.body?.error;

  if (
    errorCode === "session_not_balanced" &&
    typeof details?.remaining_chips !== "undefined"
  ) {
    return t("error.sessionNotBalanced", {
      chips: formatNumber(details.remaining_chips),
    });
  }

  if (errorCode) {
    const message = t(`error.${errorCode}`);
    return message === `error.${errorCode}` ? errorCode.replaceAll("_", " ") : message;
  }

  return res.text || fallback;
}

let globalSyncObserver = null;

function observeGlobalSyncHeight() {
  const element = document.getElementById("global-sync-bar");
  if (!element || globalSyncObserver || typeof ResizeObserver !== "function") return;
  globalSyncObserver = new ResizeObserver(() => {
    document.documentElement.style.setProperty("--global-sync-height", Math.ceil(element.getBoundingClientRect().height) + "px");
  });
  globalSyncObserver.observe(element);
}

let tableConnectionInitialized=false,tableConnectionKey="";
export function renderTableConnectionPresentation(state) {
  const app=document.querySelector(".app"),layout=document.querySelector(".layout"),
    screen=document.getElementById("screen-session"),summary=screen?.querySelector(".session-summary-panel"),
    toolbar=summary?.querySelector(".session-toolbar"),anchor=document.getElementById("session-conflict-local-label"),
    global=document.getElementById("global-sync-bar"),indicator=document.getElementById("session-sync-status"),
    detail=document.getElementById("session-sync-status-detail"),timeNote=document.getElementById("workspace-game-time-note"),
    statusRow=document.getElementById("workspace-status")?.closest(".session-status-row"),
    trigger=document.getElementById("session-sync-summary-btn"),dialog=document.getElementById("session-connection-dialog"),
    content=document.getElementById("session-connection-content"),restored=document.getElementById("session-connection-restored"),
    announcement=document.getElementById("session-connection-announcement");
  if(![app,layout,screen,summary,toolbar,anchor,global,indicator,detail,timeNote,statusRow,trigger,dialog,content,restored,announcement].every(Boolean))return;
  const key=JSON.stringify([state.authUser?.id||"",state.activeSessionId||""]);
  if(tableConnectionKey!==key){tableConnectionKey=key;if(dialog.open)dialog.close();}
  if(!tableConnectionInitialized){
    tableConnectionInitialized=true;
    trigger.addEventListener("click",()=>{
      if(trigger.hidden||dialog.open)return;
      dialog.showModal();
      document.getElementById("session-connection-close")?.focus({preventScroll:true});
    });
    document.getElementById("session-connection-close")?.addEventListener("click",event=>{
      if(event.isTrusted&&event.detail!==0)window.dispatchEvent(new CustomEvent("poker-dialog-closed",{detail:{pointer:true}}));
    });
    dialog.addEventListener("close",()=>{
      if(document.body.dataset.screen!=="session")return;
      const target=!trigger.hidden?trigger:document.querySelector("#session-actions-more:not([hidden]) > summary");
      target?.focus({preventScroll:true});
    });
  }
  const compact=document.body.dataset.screen==="session"&&screen.dataset.sessionMutable==="true"&&
    state.session?.id===state.activeSessionId&&state.session?.status==="active"&&screen.dataset.conflict!=="true";
  screen.dataset.connectionCompact=String(compact);
  if(compact){
    // Full warning/control nodes are kept in a native modal, never in the
    // normal layout of a mutable roster. Moving only on presentation
    // transitions preserves focus, button listeners, queue data and routes.
    for(const node of [global,indicator,detail,timeNote,statusRow])if(node.parentElement!==content)content.append(node);
    const warning=!global.hidden||!indicator.hidden||!detail.hidden||!timeNote.hidden||statusRow.querySelector(".session-status")?.dataset.pending==="true";
    const rows=state.outboxSessionStatuses||[];
    const pending=rows.reduce((sum,row)=>sum+(Number(row.pendingCount)||0),0)||Number(state.sessionPendingCount)||0;
    const retry=(!indicator.hidden&&indicator.dataset.syncStatus==="retry_wait")||rows.some(row=>row.nextAttemptAt||row.frozen||row.blockedCount);
    const auth=(!indicator.hidden&&indicator.dataset.syncStatus==="authorization_blocked")||rows.some(row=>row.frozen&&row.errorKind==="authorization");
    const storage=state.localRuntimeStatus!=="available"||state.localStorageLossDetected;
    const offline=navigator.onLine===false||state.apiReachable===false||!indicator.hidden&&["offline_pending","offline_clean"].includes(indicator.dataset.syncStatus);
    const label=auth?t("sync.tableConnectionAuth"):storage?t("sync.tableConnectionStorage"):
      !state.outboxQueueKnown?t("sync.tableConnectionUnknown"):offline?
      (pending?t("sync.tableConnectionOfflinePending",{count:pending}):t("sync.tableConnectionOffline")):
      retry?t("sync.tableConnectionRetry"):pending?t("sync.tableConnectionPending",{count:pending}):t("sync.tableConnectionReview");
    if(!warning&&document.activeElement===trigger)document.querySelector("#session-actions-more:not([hidden]) > summary")?.focus({preventScroll:true});
    trigger.hidden=!warning;
    if(trigger.textContent!==label)trigger.textContent=label;
    trigger.setAttribute("aria-label",t("sync.tableConnectionDetails",{status:label}));
    trigger.dataset.connectionSeverity=retry||auth||storage?"retry":offline?"offline":"warning";
    const announcementText=warning?label:"";
    if(announcement.textContent!==announcementText)announcement.textContent=announcementText;
    restored.hidden=warning;
  }else{
    if(document.activeElement===trigger)document.getElementById("session-back-home-btn")?.focus({preventScroll:true});
    trigger.hidden=true;restored.hidden=true;
    if(announcement.textContent)announcement.textContent="";
    if(dialog.open)dialog.close();
    if(global.parentElement!==app)app.insertBefore(global,layout);
    if(indicator.parentElement!==summary)summary.insertBefore(indicator,anchor);
    if(detail.parentElement!==summary)summary.insertBefore(detail,anchor);
    if(timeNote.parentElement!==toolbar)toolbar.append(timeNote);
    if(statusRow.parentElement!==toolbar)toolbar.append(statusRow);
  }
}

export function setScreen(name) {
  observeGlobalSyncHeight();
  showNotice("");
  if (name !== "session") {
    const appTitle = document.querySelector(".app-brand h1");
    if (appTitle && name !== "results") appTitle.textContent = t("app.title");
  }

  document
    .getElementById("screen-lobby")
    ?.classList.toggle("active", name === "lobby");

  document
    .getElementById("screen-session")
    ?.classList.toggle("active", name === "session");

  document
    .getElementById("screen-results")
    ?.classList.toggle("active", name === "results");

  document
    .getElementById("screen-player")
    ?.classList.toggle("active", name === "player");

  document
    .getElementById("screen-players-stats")
    ?.classList.toggle("active", name === "players-stats");

  document
    .getElementById("screen-account")
    ?.classList.toggle("active", name === "account");

  document
    .getElementById("screen-blinds")
    ?.classList.toggle("active", name === "blinds");

  if (name !== "blinds") {
    document.body.dataset.blindsMode = "default";
  } else if (!document.body.dataset.blindsMode) {
    document.body.dataset.blindsMode = "default";
  }

  const previous = document.body.dataset.screen;
  document.body.dataset.screen = name;
  if (previous !== name) window.dispatchEvent(new CustomEvent("poker-screen-change", { detail: name }));
  window.scrollTo({ top: 0, left: 0 });
}

export function setBlindsMode(mode = "default") {
  document.body.dataset.blindsMode = mode === "presentation" ? "presentation" : "default";
}

export function routeToSession(sessionId) {
  return `/session/${encodeURIComponent(sessionId)}`;
}

export function routeToSessionResults(sessionId) {
  return `/session/${encodeURIComponent(sessionId)}/results`;
}

export function routeToPlayer(playerId) {
  return `/player/${encodeURIComponent(playerId)}`;
}

export function routeToPlayersStats() {
  return "/players/stats";
}

export function routeToAccount() {
  return "/profile";
}

export function routeToBlinds(mode = "default") {
  return mode === "presentation" ? "/blinds/presentation" : "/blinds";
}

export function pushRoute(path) {
  if (currentPath() !== path) {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new Event("poker-route-change"));
  }
}

export function replaceRoute(path) {
  if (currentPath() !== path) {
    window.history.replaceState({}, "", path);
    window.dispatchEvent(new Event("poker-route-change"));
  }
}

export function routeToHome() {
  return "/";
}

export async function withLoading(selector, fn) {
  const el = typeof selector === "string" ? document.querySelector(selector) : selector;
  if (el) el.classList.add("is-loading");
  try {
    return await fn();
  } finally {
    if (el) el.classList.remove("is-loading");
  }
}

function currentPath() {
  return `${window.location.pathname}${window.location.search}`;
}

let dialogInstanceSequence=0;
export function openModal({
  title,
  description = "",
  descriptionFromValues = null,
  confirmTextFromValues = null,
  initialFocus = null,
  fields = [],
  confirmText = t("common.confirm"),
  cancelText = t("common.cancel"),
  showCancel = true,
  showConfirm = true,
  confirmClass = "",
  modalClass = "",
  choices = [],
  onConfirm = null,
}) {
  const root = document.getElementById("modal-root");
  if (!root || !root.hidden) {
    return Promise.resolve(null);
  }

  const priorFocus = document.activeElement;
  root.dataset.dialogInstance=String(++dialogInstanceSequence);
  root.hidden = false;

  const fieldMarkup = fields
    .map((field) => {
      const showWhen = field.showWhen;
      const conditionalAttrs = showWhen
        ? ` data-modal-show-when-name="${escapeHtml(showWhen.name)}" data-modal-show-when-value="${escapeHtml(showWhen.value)}"`
        : "";
      if (field.type === "select") {
        const options = (field.options || [])
          .map(
            (option) =>
              `<option value="${escapeHtml(option.value)}"${option.value === field.value ? " selected" : ""}>${escapeHtml(option.label)}</option>`,
          )
          .join("");

        return `
          <div class="modal-select-field" data-modal-field-wrap="${escapeHtml(field.name)}"${conditionalAttrs}>
            ${field.searchable ? `<label class="modal-select-search">${escapeHtml(field.searchPlaceholder || t("modal.searchPlayers"))}
              <input type="search" autocomplete="off" data-modal-search-target="${escapeHtml(field.name)}" placeholder="${escapeHtml(field.searchPlaceholder || t("modal.searchPlayers"))}">
            </label>` : ""}
            <label>
              ${escapeHtml(field.label)}
              <select name="${escapeHtml(field.name)}">${options}</select>
            </label>
          </div>
        `;
      }

      return `
        <label data-modal-field-wrap="${escapeHtml(field.name)}"${conditionalAttrs}>
          ${escapeHtml(field.label)}
          <span class="${field.step ? "modal-number-stepper" : ""}">
            ${
              field.step
                ? `<button type="button" class="secondary" data-modal-step="${escapeHtml(String(-Math.abs(Number(field.step))))}" data-modal-step-target="${escapeHtml(field.name)}" aria-label="${escapeHtml(t("modal.decreaseValue", { amount: formatNumber(Math.abs(Number(field.step))) }))}">-${escapeHtml(String(Math.abs(Number(field.step))))}</button>`
                : ""
            }
            <input
              name="${escapeHtml(field.name)}"
              type="${escapeHtml(field.type || "text")}"
              ${field.type === "number" ? 'inputmode="numeric"' : ""}
              value="${escapeHtml(field.value ?? "")}"
              ${field.min != null ? `min="${escapeHtml(field.min)}"` : ""}
              ${field.max != null ? `max="${escapeHtml(field.max)}"` : ""}
              ${field.required?"required":""}
              ${field.placeholder ? `placeholder="${escapeHtml(field.placeholder)}"` : ""}
            />
            ${
              field.step
                ? `<button type="button" class="secondary" data-modal-step="${escapeHtml(String(Math.abs(Number(field.step))))}" data-modal-step-target="${escapeHtml(field.name)}" aria-label="${escapeHtml(t("modal.increaseValue", { amount: formatNumber(Math.abs(Number(field.step))) }))}">+${escapeHtml(String(Math.abs(Number(field.step))))}</button>`
                : ""
            }
          </span>
          ${Array.isArray(field.presets) && field.presets.length ? `<span class="modal-presets">
            ${field.presets.map(preset => `<button type="button" class="secondary" data-modal-preset-target="${escapeHtml(field.name)}" data-modal-preset-value="${escapeHtml(preset.value)}">${escapeHtml(preset.label)}</button>`).join("")}
          </span>` : ""}
        </label>
      `;
    })
    .join("");

  root.innerHTML = `
    <div class="modal ${escapeHtml(modalClass)}" role="dialog" aria-modal="true" aria-labelledby="modal-title"
      ${description || descriptionFromValues ? 'aria-describedby="modal-description"' : ""} tabindex="-1">
      <h3 id="modal-title">${escapeHtml(title)}</h3>
      <form id="modal-form">
        <div class="modal-fields">
          ${description || descriptionFromValues ? `<p id="modal-description">${escapeHtml(description)}</p>` : ""}
          ${fieldMarkup}
          ${choices.length ? `<div class="session-sheet-actions">${choices.map(choice=>`<button type="button" class="${escapeHtml(choice.className||"secondary")}" data-session-sheet-action="${escapeHtml(choice.value)}" ${choice.disabled?"disabled":""}>${escapeHtml(choice.label)}${choice.detail?`<small>${escapeHtml(choice.detail)}</small>`:""}</button>`).join("")}</div>` : ""}
          <p class="modal-error" role="alert" hidden></p>
        </div>
        <div class="modal-actions">
          ${showCancel ? `<button type="button" class="secondary" id="modal-cancel-btn">${escapeHtml(cancelText)}</button>` : ""}
          ${showConfirm && !choices.length?`<button type="submit" id="modal-confirm-btn" class="${escapeHtml(confirmClass)}">${escapeHtml(confirmText)}</button>`:""}
        </div>
      </form>
    </div>
  `;

  const app = document.querySelector(".app");
  const priorInert = app?.inert;
  if (app) app.inert = true;

  // iOS/Android keyboards can shrink or offset the visual viewport without
  // changing layout viewport height. Keep the dialog inside the visible area.
  const viewport = window.visualViewport;
  const fitViewport = () => {
    if (!viewport) return;
    root.style.setProperty("--modal-viewport-height", viewport.height + "px");
    root.style.setProperty("--modal-viewport-width", viewport.width + "px");
    root.style.setProperty("--modal-viewport-top", viewport.offsetTop + "px");
    root.style.setProperty("--modal-viewport-left", viewport.offsetLeft + "px");
  };
  fitViewport();
  viewport?.addEventListener("resize", fitViewport);
  viewport?.addEventListener("scroll", fitViewport);

  return new Promise((resolve) => {
    let submitting = false;
    let closed = false;
    let closedByPointer=false;
    const trackActivation=event=>{
      const button=event.target.closest?.("button");
      if(button?.matches("#modal-confirm-btn,#modal-cancel-btn,[data-session-sheet-action]")||event.target===root)
        closedByPointer=event.isTrusted&&event.detail>0;
    };
    root.addEventListener("click",trackActivation,true);
    const close = (result) => {
      if (closed) return;
      closed = true;
      window.removeEventListener("poker-audience-change", closeOnAudienceChange);
      root.removeEventListener("click", closeOnBackdrop);
      root.removeEventListener("click", trackActivation,true);
      root.removeEventListener("keydown", handleKeydown);
      viewport?.removeEventListener("resize", fitViewport);
      viewport?.removeEventListener("scroll", fitViewport);
      root.hidden = true;
      delete root.dataset.submitting;
      delete root.dataset.dialogInstance;
      root.innerHTML = "";
      if (app) app.inert = priorInert;
      if (priorFocus?.isConnected && !priorFocus.disabled) priorFocus.focus?.({ preventScroll: true });
      window.dispatchEvent(new CustomEvent("poker-dialog-closed",{detail:{pointer:closedByPointer}}));
      resolve(result);
    };

    const closeOnAudienceChange = () => close(null);
    window.addEventListener("poker-audience-change", closeOnAudienceChange);
    const closeOnBackdrop = (event) => {
      if (event.target === root && !submitting) close(null);
    };
    root.addEventListener("click", closeOnBackdrop);

    const focusableSelector =
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

    const visibleFocusable = () => Array.from(root.querySelectorAll(focusableSelector)).filter(
      (el) => !el.closest("[hidden]") && el.getClientRects().length > 0);
    const trapFocus = (event) => {
      if (event.key !== "Tab") return;
      const focusable = visibleFocusable();
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === root.querySelector(".modal"))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const handleKeydown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        if (!submitting) close(null);
        return;
      }
      trapFocus(event);
    };

    root.addEventListener("keydown", handleKeydown);

    const syncConditionalFields = () => {
      root.querySelectorAll("[data-modal-show-when-name]").forEach((wrap) => {
        const controlName = wrap.getAttribute("data-modal-show-when-name");
        const expectedValue = wrap.getAttribute("data-modal-show-when-value");
        const control = controlName
          ? Array.from(root.querySelectorAll("input, select, textarea")).find((item) => item.name === controlName)
          : null;
        const visible = control && control.value === expectedValue;
        wrap.hidden = !visible;
        wrap.querySelectorAll("input, select, textarea").forEach((input) => {
          input.disabled = !visible;
        });
      });
    };

    const form = root.querySelector("#modal-form");
    const errorEl = root.querySelector(".modal-error");
    const refreshPrompt = () => {
      const current = Object.fromEntries(new FormData(form).entries());
      if (typeof descriptionFromValues === "function") {
        root.querySelector("#modal-description").textContent = String(descriptionFromValues(current) ?? "");
      }
      if (typeof confirmTextFromValues === "function") {
        root.querySelector("#modal-confirm-btn").textContent = String(confirmTextFromValues(current) || confirmText);
      }
    };
    const syncForm = () => {
      syncConditionalFields();
      if (!submitting) {
        errorEl.hidden = true;
        errorEl.textContent = "";
      }
      refreshPrompt();
    };

    root.querySelectorAll("[data-modal-search-target]").forEach(search => {
      const target = Array.from(form.querySelectorAll("select")).find(el => el.name === search.dataset.modalSearchTarget);
      if (!target) return;
      let originalOptions = Array.from(target.options, option => option.cloneNode(true));
      const filterOptions = () => {
        const selected = target.value;
        const query = search.value.trim().toLocaleLowerCase();
        const choices = originalOptions.filter(option => !query || option.value === "__new__" ||
          option.textContent.toLocaleLowerCase().includes(query));
        const retained = choices.some(option => option.value === selected);
        target.replaceChildren(...choices.map(option => option.cloneNode(true)));
        if (!retained) {
          const placeholder = new Option(t(choices.length ? "modal.chooseOption" : "modal.noMatchingOptions"), "");
          target.prepend(placeholder);
          target.value = "";
        } else {
          target.value = selected;
        }
        syncForm();
      };
      search.addEventListener("input", filterOptions);
      target.addEventListener("modal-options-changed", () => {
        originalOptions = Array.from(target.options, option => option.cloneNode(true));
        filterOptions();
      });
    });
    // Let a field follow a suggested value until the user enters their own.
    // Clearing it opts back into suggestions on the next change of its source.
    for (const field of fields.filter(field => field.suggestFrom)) {
      const target = form.elements.namedItem(field.name);
      const source = form.elements.namedItem(field.suggestFrom.name);
      let overridden = false;
      const suggest = () => {
        if (!overridden) target.value = field.suggestFrom.calculate(source.value) ?? "";
      };
      for (const event of ["input", "change"]) {
        target.addEventListener(event, () => { overridden = target.value !== ""; });
        source.addEventListener(event, suggest);
      }
    }
    form.addEventListener("input", syncForm);
    form.addEventListener("change", syncForm);
    syncForm();

    window.setTimeout(() => {
      if (closed) return;
      const requested = initialFocus === "cancel" ? root.querySelector("#modal-cancel-btn")
        : initialFocus === "confirm" ? root.querySelector("#modal-confirm-btn")
          : Array.from(form.querySelectorAll("input,select,textarea")).find(el => el.name === initialFocus);
      // Do not open the keyboard automatically, nor focus a +/- button as the default action.
      const touchInput = window.matchMedia?.("(pointer: coarse)").matches &&
        requested?.matches("input,textarea,select");
      const focus = requested && !touchInput && !requested.disabled && !requested.closest("[hidden]")
        ? requested : root.querySelector(".modal");
      focus?.focus({ preventScroll: true });
    }, 0);

    root.querySelectorAll("[data-session-sheet-action]").forEach(button=>{
      button.addEventListener("click",()=>{if(!button.disabled)close({action:button.dataset.sessionSheetAction});});
    });

    root.querySelectorAll("[data-modal-preset-target]").forEach(button => {
      button.addEventListener("click", () => {
        const input = Array.from(form.querySelectorAll("input")).find(el => el.name === button.dataset.modalPresetTarget);
        if (!input || input.disabled) return;
        input.value = button.dataset.modalPresetValue;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    });

    root.querySelector("#modal-cancel-btn")?.addEventListener("click", () => {
      if (!submitting) close(null);
    });

    root.querySelectorAll("[data-modal-step]").forEach((button) => {
      button.addEventListener("click", () => {
        const targetName = button.getAttribute("data-modal-step-target");
        const delta = Number(button.getAttribute("data-modal-step"));
        const input = targetName
          ? Array.from(root.querySelectorAll("input")).find((item) => item.name === targetName)
          : null;
        if (!input || !Number.isFinite(delta)) return;

        const current = Number(input.value) || 0;
        const min = input.getAttribute("min") === null ? 0 : Number(input.getAttribute("min"));
        const max = input.getAttribute("max") === null ? Infinity : Number(input.getAttribute("max"));
        const next = Math.max(min, Math.min(max, current + delta));
        input.value = String(next);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    });

    root.querySelector("#modal-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (closed || submitting || !showConfirm || choices.length) return;
      const form = new FormData(event.currentTarget);
      const values = Object.fromEntries(form.entries());
      if (typeof onConfirm !== "function") {
        close(values);
        return;
      }

      submitting = true;
      root.dataset.submitting = "true";
      const confirmButton = root.querySelector("#modal-confirm-btn");
      const cancelButton = root.querySelector("#modal-cancel-btn");
      if (confirmButton) {
        confirmButton.disabled = true;
        confirmButton.dataset.loading = "true";
        confirmButton.setAttribute("aria-busy", "true");
      }
      if (cancelButton) cancelButton.disabled = true;
      try {
        const accepted = await onConfirm(values);
        if (accepted !== false) {
          close(values);
          return;
        }
      } catch (error) {
        console.error("Modal confirmation failed:", error);
      }
      if (closed) return;
      if (errorEl.hidden) {
        errorEl.textContent = t("modal.confirmError");
        errorEl.hidden = false;
      }
      errorEl.scrollIntoView({ block: "nearest" });
      submitting = false;
      delete root.dataset.submitting;
      if (confirmButton) {
        confirmButton.disabled = false;
        delete confirmButton.dataset.loading;
        confirmButton.removeAttribute("aria-busy");
      }
      if (cancelButton) cancelButton.disabled = false;
    });
  });
}
