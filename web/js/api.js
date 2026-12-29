import { expectedAccount } from "./offline-identity.js";
import {
  createRequestClient,
  ERROR_KINDS,
  createRequestId,
  serializeBuyInCommand,
  serializeCashOutCommand,
  serializeReverseOperationCommand,
} from "./network-contract.js";

const API = window.location.origin;

// ===== core =====

const rawRequest = createRequestClient({ baseURL: API });
// A syntactically valid JSON response is not necessarily a successful API
// read. Validate the fields actually consumed by the local game and its cache
// before handing them to view code. A malformed object must never be treated
// as an empty collection or zero money.
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const id = value => typeof value === "string" && value.trim() !== "";
const int = Number.isSafeInteger;
const nonnegative = value => int(value) && value >= 0;
const positive = value => int(value) && value > 0;
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const optionalTime = value => value == null || timestamp(value);
const currency = value => ["RUB", "USD"].includes(value);
const sessionStatus = value => ["active", "finished"].includes(value);
const list = (value, validRow, key) => Array.isArray(value) &&
  value.every(validRow) && (key === undefined || new Set(value.map(key)).size === value.length);
const player = value => record(value) && id(value.player_id) && typeof value.name === "string";
// A historical migration stored 0 for an unknown big blind. Accept that
// existing value on reads without allowing a new zero-blind game.
const sessionBase = value => record(value) && id(value.session_id) && sessionStatus(value.status) &&
  positive(value.chip_rate) && nonnegative(value.big_blind) && currency(value.currency) &&
  (value.default_buy_in_chips == null || positive(value.default_buy_in_chips)) &&
  optionalTime(value.started_occurred_at) && optionalTime(value.finished_occurred_at);
const sessionRow = value => sessionBase(value) && timestamp(value.created_at) &&
  optionalTime(value.finished_at) && nonnegative(value.total_buy_in) && nonnegative(value.total_cash_out);
const session = value => sessionRow(value) && typeof value.can_mutate === "boolean" &&
  int(value.total_chips) && value.total_chips === value.total_buy_in - value.total_cash_out;
const sessionPlayer = value => player(value) && nonnegative(value.buy_in) && nonnegative(value.cash_out) &&
  int(value.profit_chips) && value.profit_chips === value.cash_out - value.buy_in &&
  int(value.profit_money) && typeof value.in_game === "boolean";
const playerStats = value => record(value) && id(value.player_id) &&
  typeof (value.player_name ?? value.name) === "string" && nonnegative(value.sessions_count) &&
  int(value.profit_money);
const operation = value => record(value) && id(value.id) && id(value.player_id) &&
  ["buy_in", "cash_out", "reversal"].includes(value.type) && positive(value.chips) &&
  timestamp(value.created_at) && optionalTime(value.occurred_at) &&
  (value.type !== "reversal" || id(value.reference_id));
const operations = value => list(value, operation, row => row.id);
const players = value => list(value, player, row => row.player_id);
const sessionPlayers = value => list(value, sessionPlayer, row => row.player_id);
const user = value => record(value) && id(value.id) && ["admin", "user"].includes(value.role);
const configVersion = value => value === undefined || nonnegative(value);
const blindClock = value => record(value) && ["idle", "running", "paused", "finished"].includes(value.status) &&
  list(value.levels, level => record(level) &&
    [level.small_blind, level.big_blind, level.duration_minutes].every(positive)) &&
  int(value.current_level_index) && nonnegative(value.remaining_seconds) &&
  (value.levels.length ? value.current_level_index >= 0 && value.current_level_index < value.levels.length
    : value.current_level_index === -1 && value.status === "idle");
const settlementTransfer = value => record(value) && id(value.id) && id(value.from) &&
  id(value.to) && value.from !== value.to && positive(value.amount);
const expense = value => record(value) && id(value.id) && typeof value.title === "string" &&
  positive(value.amount) && list(value.participants, id) &&
  list(value.payments, row => record(row) && id(row.player_id) && nonnegative(row.amount));

function validReadResponse(path, body) {
  const url = new URL(path, "https://api.invalid");
  const sessionId = url.searchParams.get("session_id");
  switch (url.pathname) {
    case "/auth/config":
      return record(body) && typeof body.enabled === "boolean" &&
        configVersion(body.offline_first_version) && configVersion(body.offline_timestamp_version);
    case "/auth/me": return record(body) && user(body.user);
    case "/sessions": return session(body) && body.session_id === sessionId;
    case "/sessions/ledger": {
      if (!(record(body) && session(body.session) && body.session.session_id === sessionId &&
            sessionPlayers(body.players) && operations(body.operations) &&
            (body.base == null || body.base === "" ||
              (id(body.base) && body.base === url.searchParams.get("base"))))) return false;
      const sum = key => body.players.reduce((total, row) => total + row[key], 0);
      return sum("buy_in") === body.session.total_buy_in && sum("cash_out") === body.session.total_cash_out;
    }
    case "/sessions/players": return sessionPlayers(body);
    case "/sessions/operations": return operations(body);
    case "/sessions/history": {
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 50);
      const requestedRevision = url.searchParams.get("revision");
      return record(body) && operations(body.operations) && nonnegative(body.total) &&
        id(body.revision) && (!requestedRevision || body.revision === requestedRevision) &&
        body.operations.length <= limit && offset + body.operations.length <= body.total &&
        typeof body.has_more === "boolean" && body.has_more === (offset + body.operations.length < body.total) &&
        (!body.has_more || body.operations.length > 0);
    }
    case "/stats/sessions": {
      const rows = Array.isArray(body) ? body : body?.sessions ?? body?.items;
      return list(rows, sessionRow, row => row.session_id);
    }
    case "/players": return players(body);
    case "/stats/players": return list(body, playerStats, row => row.player_id);
    case "/stats/player":
      return record(body) && playerStats(body.player) && body.player.player_id === url.searchParams.get("player_id") &&
        nonnegative(body.total_sessions_count) && nonnegative(body.visible_sessions_count) &&
        body.visible_sessions_count <= body.total_sessions_count &&
        list(body.sessions, row => sessionBase(row) && timestamp(row.session_created_at) &&
          nonnegative(row.buy_in_chips) && nonnegative(row.cash_out_chips) && int(row.profit_money), row => row.session_id);
    case "/account":
      return record(body) && Object.hasOwn(body, "player") &&
        (body.player === null || player(body.player)) && typeof body.onboarding_required === "boolean" &&
        (body.user === undefined || user(body.user));
    case "/players/unlinked":
    case "/account/players/available":
      return record(body) && players(body.players);
    case "/admin/accounts":
      return record(body) && list(body.accounts, row => record(row) && id(row.id), row => row.id) && nonnegative(body.total);
    case "/blinds-clock": return blindClock(body);
    case "/settlement-transfers": return list(body, settlementTransfer, row => row.id);
    case "/expenses": return list(body, expense, row => row.id);
    case "/push/config":
      return record(body) && typeof body.enabled === "boolean" && (!body.enabled || id(body.public_key));
    case "/push/status": return record(body) && typeof body.subscribed === "boolean";
    default:
      if (/^\/auth\/telegram\/challenge\/[^/]+\/status$/.test(url.pathname))
        return record(body) && id(body.status) && timestamp(body.expires_at);
      return body != null;
  }
}

function validWriteResponse(path, result, options) {
  const url = new URL(path, "https://api.invalid");
  const method = options.method || "GET";
  if (method === "POST") {
    switch (url.pathname) {
      case "/sessions/finish":
      case "/expenses/close":
        // These endpoints intentionally acknowledge with HTTP 200 and no body.
        return result.text === "" && result.body === null;
      case "/sessions/start-with-buy-in": {
        const requested = JSON.parse(options.body);
        return record(result.body) && id(result.body.session_id) &&
          positive(result.body.default_buy_in_chips) && result.body.default_buy_in_chips === requested.default_buy_in_chips;
      }
      case "/sessions/start": return record(result.body) && id(result.body.session_id);
      case "/players": return record(result.body) && id(result.body.player_id);
      case "/operations/buy-in":
      case "/operations/cash-out":
      case "/operations/reverse": return record(result.body) && id(result.body.operation_id) &&
        id(result.body.request_id) && id(result.body.session_id) && id(result.body.player_id) &&
        positive(result.body.chips) && timestamp(result.body.created_at);
    }
  }
  return true;
}

async function request(path, options = {}) {
  const account = options.expectedAccount ?? expectedAccount();
  const { expectedAccount: _expected, offlineV1 = false, ...rest } = options;
  const result = await rawRequest(offlineV1 ? "/offline/v1" + path : path, {
    ...rest,
    headers: {
      "Content-Type": "application/json", Accept: "application/json",
      ...rest.headers,
      ...(account && !path.startsWith("/auth/") ? { "X-Poker-Account": account } : {}),
    },
  });
  const read = String(rest.method || "GET").toUpperCase() === "GET";
  if (result.ok && !(read ? validReadResponse(path, result.body) : validWriteResponse(path, result, rest))) {
    return { ...result, ok: false, body: null, errorKind: ERROR_KINDS.INVALID_RESPONSE,
      text: "Unexpected API response shape" };
  }
  return result;
}

function withRequestId(resultPromise, requestId) {
  return resultPromise.then((result) => ({ ...result, requestId }));
}

export function apiGet(path, { timeoutMs } = {}) {
  return request(path, { timeoutMs });
}

export function apiPost(path, body, { requestId = rid(), timeoutMs } = {}) {
  return withRequestId(
    request(path, {
      method: "POST",
      timeoutMs,
      body: body == null ? undefined : JSON.stringify({ ...body, request_id: requestId }),
    }),
    requestId,
  );
}

export function apiPut(path, body, { requestId = rid(), timeoutMs } = {}) {
  return withRequestId(
    request(path, {
      method: "PUT",
      timeoutMs,
      body: JSON.stringify({ ...(body || {}), request_id: requestId }),
    }),
    requestId,
  );
}

export function apiDelete(path, body, { requestId = rid(), timeoutMs } = {}) {
  return withRequestId(
    request(path, {
      method: "DELETE",
      timeoutMs,
      body: body == null ? undefined : JSON.stringify({ ...body, request_id: requestId }),
    }),
    requestId,
  );
}

// ===== auth =====

export function getAuthConfig() {
  return request("/auth/config");
}

export function login({ email, password }) {
  return request("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password, request_id: rid() }),
  });
}

export function register({ email, password, player }) {
	return request("/auth/register", {
		method: "POST",
		body: JSON.stringify({ email, password, player, request_id: rid() }),
  });
}

export function logout() {
  return request("/auth/logout", {
    method: "POST",
    body: JSON.stringify({ request_id: rid() }),
  });
}

export function getCurrentUser() {
  return request("/auth/me");
}

export function createTelegramChallenge() {
  return request("/auth/telegram/challenge", { method: "POST" });
}

export function getTelegramChallengeStatus(challenge) {
  return request(`/auth/telegram/challenge/${encodeURIComponent(challenge)}/status`);
}

export function completeTelegramChallenge(challenge) {
  return request(`/auth/telegram/challenge/${encodeURIComponent(challenge)}/complete`, { method: "POST" });
}

export function cancelTelegramChallenge(challenge) {
  return request(`/auth/telegram/challenge/${encodeURIComponent(challenge)}/cancel`, { method: "POST" });
}

// ===== account =====

export function getAccount() {
  return request("/account");
}

export function unlinkTelegram() {
  return request("/account/identities/telegram", { method: "DELETE" });
}

export function getAccountAvailablePlayers({ limit, offset } = {}) {
  const params = new URLSearchParams();
  if (Number.isFinite(limit)) params.set("limit", String(limit));
  if (Number.isFinite(offset)) params.set("offset", String(offset));

  const suffix = params.toString() ? `?${params.toString()}` : "";
  return request(`/account/players/available${suffix}`);
}

export function selectAccountPlayer(player) {
	return request("/account/player", {
		method: "PUT",
		body: JSON.stringify({ ...player, request_id: rid() }),
	});
}

export function getAdminAccounts({ query = "", limit = 50, offset = 0 } = {}) {
	const params = new URLSearchParams({ query, limit: String(limit), offset: String(offset) });
	return request(`/admin/accounts?${params.toString()}`);
}

export function replaceAdminAccountPlayer(userId, playerId) {
	return request(`/admin/accounts/${encodeURIComponent(userId)}/player`, {
		method: "PUT",
		body: JSON.stringify({ player_id: playerId, request_id: rid() }),
	});
}

export function clearAdminAccountPlayer(userId) {
	return request(`/admin/accounts/${encodeURIComponent(userId)}/player`, {
		method: "DELETE",
		body: JSON.stringify({ request_id: rid() }),
	});
}

// ===== utils =====

function rid() {
  return createRequestId();
}

// ===== sessions =====

export async function startSession({ sessionId, chipRate, bigBlind, defaultBuyInChips, currency, requestId, expectedAccount, offlineV1, occurredAt }) {
  // A pre-upgrade backend silently ignores extra JSON fields on /sessions/start.
  // Never send a chosen nominal there, even during a downgrade or partial rollout.
  const explicit = defaultBuyInChips !== undefined;
  const result = await request(explicit ? "/sessions/start-with-buy-in" : "/sessions/start", {
    method: "POST", expectedAccount, offlineV1,
    body: JSON.stringify({
      client_id: sessionId || undefined,
      chip_rate: chipRate,
      big_blind: bigBlind,
      default_buy_in_chips: defaultBuyInChips,
      currency,
      request_id: requestId || rid(),
      occurred_at: offlineV1 ? occurredAt : undefined,
    }),
  });
  if (explicit && (result.status === 404 || result.status === 405)) {
    return { ...result, ok: false, errorKind: ERROR_KINDS.RETRYABLE_HTTP };
  }
  return result;
}

export function finishSession({ sessionId, requestId, expectedAccount, offlineV1, occurredAt }) {
  return request("/sessions/finish", {
    method: "POST", expectedAccount, offlineV1, allowEmptyResponse: true,
    body: JSON.stringify({
      session_id: sessionId,
      request_id: requestId || rid(),
      occurred_at: offlineV1 ? occurredAt : undefined,
    }),
  });
}

function sessionAccessParams(sessionId, guestPlayerId) {
  const params = new URLSearchParams({ session_id: sessionId });
  if (guestPlayerId) params.set("guest_player_id", guestPlayerId);
  return params.toString();
}

export function getSession(sessionId, { guestPlayerId } = {}) {
  return request(`/sessions?${sessionAccessParams(sessionId, guestPlayerId)}`);
}

export function getSessions({ guestPlayerId, limit, offset, status } = {}) {
  const params = new URLSearchParams();
  if (guestPlayerId) params.set("guest_player_id", guestPlayerId);
  if (Number.isFinite(limit)) params.set("limit", String(limit));
  if (Number.isFinite(offset)) params.set("offset", String(offset));
  if (status && status !== "all") params.set("status", status);

  const suffix = params.toString() ? `?${params.toString()}` : "";
  return request(`/stats/sessions${suffix}`);
}

export function getPlayersStats({ limit = 200, from, to } = {}) {
  const params = new URLSearchParams();
  if (Number.isFinite(limit)) params.set("limit", String(limit));
  if (from) params.set("from", from);
  if (to) params.set("to", to);

  const suffix = params.toString() ? `?${params.toString()}` : "";
  return request(`/stats/players${suffix}`);
}

export function getPlayers({ limit, offset } = {}) {
  const params = new URLSearchParams();
  if (Number.isFinite(limit)) params.set("limit", String(limit));
  if (Number.isFinite(offset)) params.set("offset", String(offset));

  const suffix = params.toString() ? `?${params.toString()}` : "";
  return request(`/players${suffix}`);
}

export function getUnlinkedPlayers({ limit, offset } = {}) {
  const params = new URLSearchParams();
  if (Number.isFinite(limit)) params.set("limit", String(limit));
  if (Number.isFinite(offset)) params.set("offset", String(offset));

  const suffix = params.toString() ? `?${params.toString()}` : "";
  return request(`/players/unlinked${suffix}`);
}

export function getSessionPlayers(sessionId, { guestPlayerId } = {}) {
  return request(`/sessions/players?${sessionAccessParams(sessionId, guestPlayerId)}`);
}

export function getSessionLedger(sessionId, { guestPlayerId, base, count } = {}) {
  const params = new URLSearchParams(sessionAccessParams(sessionId, guestPlayerId));
  if (base) {
    params.set("base", base);
    params.set("count", String(count));
  }
  return request(`/sessions/ledger?${params}`);
}

export function tableEventsURL(sessionId, guestPlayerId) {
  return `/sessions/events?${sessionAccessParams(sessionId, guestPlayerId)}`;
}

export function getSessionOperations(sessionId, { guestPlayerId } = {}) {
  return request(`/sessions/operations?${sessionAccessParams(sessionId, guestPlayerId)}`);
}

// First page omits revision. Include its returned revision on all subsequent
// pages. A 409 history_changed must cause a fresh first-page read.
export function getSessionHistory(sessionId, { guestPlayerId, limit = 50, offset = 0, revision } = {}) {
  const params = new URLSearchParams(sessionAccessParams(sessionId, guestPlayerId));
  params.set("limit", String(limit));
  params.set("offset", String(offset));
  if (revision) params.set("revision", revision);
  return request(`/sessions/history?${params}`);
}

export function getExpenses(sessionId, { guestPlayerId } = {}) {
  return request(`/expenses?${sessionAccessParams(sessionId, guestPlayerId)}`);
}

export function createExpense({ sessionId, title, amount, participants, payments }) {
  return request("/expenses", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      title,
      amount,
      participants,
      payments,
      request_id: rid(),
    }),
  });
}

export function closeExpenses(sessionId) {
  return request("/expenses/close", {
    method: "POST", allowEmptyResponse: true,
    body: JSON.stringify({ session_id: sessionId, request_id: rid() }),
  });
}

export function deleteExpense(expenseId, sessionId) {
  const params = new URLSearchParams({ expense_id: expenseId, session_id: sessionId });
  return request(`/expenses?${params.toString()}`, {
    method: "DELETE",
    body: JSON.stringify({ request_id: rid() }),
  });
}

export function getSettlementTransfers(sessionId, { guestPlayerId } = {}) {
  return request(`/settlement-transfers?${sessionAccessParams(sessionId, guestPlayerId)}`);
}

export function saveSettlementTransfers(sessionId, transfers) {
  return request("/settlement-transfers", {
    method: "PUT",
    body: JSON.stringify({
      session_id: sessionId,
      transfers,
      request_id: rid(),
    }),
  });
}

// ===== operations =====

export function buyIn({ sessionId, playerId, chips, requestId, expectedAccount, offlineV1, occurredAt }) {
  const command = serializeBuyInCommand({ sessionId, playerId, chips, requestId });
  return withRequestId(
    request("/operations/buy-in", {
      method: "POST", expectedAccount, offlineV1,
      body: JSON.stringify({ ...command.payload, occurred_at: offlineV1 ? occurredAt : undefined }),
    }),
    command.requestId,
  );
}

export function cashOut({ sessionId, playerId, chips, requestId, expectedAccount, offlineV1, occurredAt }) {
  const command = serializeCashOutCommand({ sessionId, playerId, chips, requestId });
  return withRequestId(
    request("/operations/cash-out", {
      method: "POST", expectedAccount, offlineV1,
      body: JSON.stringify({ ...command.payload, occurred_at: offlineV1 ? occurredAt : undefined }),
    }),
    command.requestId,
  );
}

export function reverseOperation({ operationId, sessionId, requestId, expectedAccount, offlineV1, occurredAt }) {
  const command = serializeReverseOperationCommand({ operationId, requestId });
  return withRequestId(
    request(`/operations/reverse?session_id=${encodeURIComponent(sessionId)}`, {
      method: "POST", expectedAccount, offlineV1,
      body: JSON.stringify({ ...command.payload, occurred_at: offlineV1 ? occurredAt : undefined }),
    }),
    command.requestId,
  );
}

// ===== players =====

export function createPlayer(name, { playerId, requestId, expectedAccount, offlineV1 } = {}) {
  return request("/players", {
    method: "POST", expectedAccount, offlineV1,
    body: JSON.stringify({
      name,
      client_id: playerId || undefined,
      request_id: requestId || rid(),
    }),
  });
}

export function getPlayerStats(playerId, { from, to, guestPlayerId } = {}) {
  const params = new URLSearchParams({ player_id: playerId });
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (guestPlayerId) params.set("guest_player_id", guestPlayerId);
  return request(`/stats/player?${params.toString()}`);
}

export function adminDeletePlayer(playerId) {
  const params = new URLSearchParams({ player_id: playerId });
  return request(`/admin/player?${params.toString()}`, {
    method: "DELETE",
    body: JSON.stringify({ request_id: rid() }),
  });
}

export function adminUpdateSessionConfig(sessionId, { chipRate, bigBlind, currency }) {
  const params = new URLSearchParams({ session_id: sessionId });
  return request(`/admin/session/config?${params.toString()}`, {
    method: "PATCH",
    body: JSON.stringify({
      chip_rate: chipRate,
      big_blind: bigBlind,
      currency,
      request_id: rid(),
    }),
  });
}

export function adminRenamePlayer(playerId, name) {
  const params = new URLSearchParams({ player_id: playerId });
  return request(`/admin/player/rename?${params.toString()}`, {
    method: "PATCH",
    body: JSON.stringify({ name, request_id: rid() }),
  });
}

export function adminDeleteSession(sessionId) {
  const params = new URLSearchParams({ session_id: sessionId });
  return request(`/admin/session?${params.toString()}`, {
    method: "DELETE",
    body: JSON.stringify({ request_id: rid() }),
  });
}

export function adminDeleteSessionFinish(sessionId) {
  const params = new URLSearchParams({ session_id: sessionId });
  return request(`/admin/session/finish?${params.toString()}`, {
    method: "DELETE",
    body: JSON.stringify({ request_id: rid() }),
  });
}

// ===== blinds clock =====

export function getBlindClock() {
  return request("/blinds-clock");
}

export function startBlindClock() {
  return apiPost("/blinds-clock/start");
}

export function pauseBlindClock() {
  return apiPost("/blinds-clock/pause");
}

export function resumeBlindClock() {
  return apiPost("/blinds-clock/resume");
}

export function resetBlindClock() {
  return apiPost("/blinds-clock/reset");
}

export function resetBlindClockToDefault() {
  return apiPost("/blinds-clock/reset-default");
}

export function previousBlindClockLevel() {
  return apiPost("/blinds-clock/previous");
}

export function nextBlindClockLevel() {
  return apiPost("/blinds-clock/next");
}

export function updateBlindClockLevels(levels) {
  return apiPut("/blinds-clock/levels", { levels });
}

export function getPushConfig() {
  return apiGet("/push/config");
}

export function getBlindClockPushStatus(endpoint) {
  return apiGet(`/push/status?endpoint=${encodeURIComponent(endpoint)}`);
}

export function subscribeBlindClockPush(subscription, userAgent = "", settings = {}) {
  return apiPost("/push/subscriptions", {
    endpoint: subscription.endpoint,
    keys: {
      auth: subscription.keys?.auth || "",
      p256dh: subscription.keys?.p256dh || "",
    },
    user_agent: userAgent,
    notify_warning_60: settings.notifyWarning60 ?? true,
    notify_warning_10: settings.notifyWarning10 ?? true,
  });
}

export function unsubscribeBlindClockPush(endpoint) {
  return apiDelete("/push/subscriptions", { endpoint });
}

export function sendBlindClockPushTest() {
  return apiPost("/push/test");
}
