import { replayOccurredAt } from "./game-time.js";
import {
  ERROR_KINDS,
  RETRY_ACTIONS,
  retryPolicy,
  serializeBuyInCommand,
  serializeCashOutCommand,
  serializeReverseOperationCommand,
} from "./network-contract.js";

export const SENDING_LEASE_MS = 30_000;
export const RETRY_BASE_DELAY_MS = 1_000;
export const RETRY_MAX_DELAY_MS = 30_000;

export const REPLAY_STATUSES = Object.freeze({
  IDLE: "idle",
  SYNCING: "syncing",
  WAITING: "waiting_for_retry",
  AUTHORIZATION_BLOCKED: "authorization_blocked",
  DOMAIN_BLOCKED: "domain_blocked",
});

function timestampMilliseconds(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date) return value.getTime();
  return Date.parse(value);
}

function timestampISO(value) {
  const milliseconds = timestampMilliseconds(value);
  if (!Number.isFinite(milliseconds)) throw new TypeError("Replay clock is invalid");
  return new Date(milliseconds).toISOString();
}

function canonicalRecord(record) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("Command payload must be an object");
  }
  return JSON.stringify(
    Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]])),
  );
}

export function validatePersistedSessionCommand(command) {
  if (command?.status !== "sending") {
    throw new TypeError("Command is not leased for sending");
  }
  const payload = command.payload;
  if (command.kind === "start_session" || command.kind === "create_player" || command.kind === "finish_session") {
    if (!payload || payload.request_id !== command.request_id) throw new TypeError("Invalid metadata command");
    if (command.kind === "start_session" && (payload.client_id !== command.session_id ||
        !Number.isSafeInteger(payload.chip_rate) || payload.chip_rate <= 0 ||
        !Number.isSafeInteger(payload.big_blind) || payload.big_blind <= 0 ||
        (payload.default_buy_in_chips !== undefined && (!Number.isSafeInteger(payload.default_buy_in_chips) || payload.default_buy_in_chips <= 0)) ||
        !["RUB", "USD"].includes(payload.currency))) throw new TypeError("Invalid session start");
    if (command.kind === "create_player" && (typeof payload.client_id !== "string" ||
        typeof payload.name !== "string" || !payload.name.trim())) throw new TypeError("Invalid player creation");
    if (command.kind === "finish_session" && payload.session_id !== command.session_id) throw new TypeError("Invalid finish");
    return { requestId: command.request_id, payload };
  }
  const input = command.kind === "reverse_operation"
    ? {
        operationId: command.payload?.target_operation_id,
        requestId: command.request_id,
      }
    : {
        sessionId: command.session_id,
        playerId: command.payload?.player_id,
        chips: command.payload?.chips,
        requestId: command.request_id,
      };
  const serialized = command.kind === "buy_in"
    ? serializeBuyInCommand(input)
    : command.kind === "cash_out"
      ? serializeCashOutCommand(input)
      : command.kind === "reverse_operation"
        ? serializeReverseOperationCommand(input)
        : null;
  if (!serialized) throw new TypeError("Unsupported replay command kind");
  if (
    serialized.requestId !== command.request_id ||
    (command.kind !== "reverse_operation" &&
      serialized.payload.session_id !== command.session_id) ||
    canonicalRecord(serialized.payload) !== canonicalRecord(command.payload)
  ) {
    throw new TypeError("Persisted command payload does not match its identity");
  }
  return serialized;
}

// Replay uses only the durable command identity, never values from the current form.
export function sendPersistedCommand(command, expectedAccount, api, { timestampVersion = 0 } = {}) {
  const requestId = command.request_id, sessionId = command.session_id;
  const payload = command.payload;
  const identity = { expectedAccount, requestId, offlineV1: true };
  // Stable UTC capture recorded before any send; never use the retry time.
  // Timestamp metadata is independent from the business fingerprint.
  const occurredAt = timestampVersion === 1 ? replayOccurredAt(command.created_at) : undefined;
  switch (command.kind) {
    case "start_session": return api.startSession({ ...identity, occurredAt, sessionId, chipRate: payload.chip_rate,
      bigBlind: payload.big_blind, ...(payload.default_buy_in_chips !== undefined && { defaultBuyInChips: payload.default_buy_in_chips }), currency: payload.currency });
    case "create_player": return api.createPlayer(payload.name, { ...identity, playerId: payload.client_id });
    case "finish_session": return api.finishSession({ ...identity, occurredAt, sessionId });
    case "buy_in": case "cash_out": {
      const send = command.kind === "buy_in" ? api.buyIn : api.cashOut;
      return send({ ...identity, occurredAt, sessionId, playerId: payload.player_id, chips: payload.chips });
    }
    case "reverse_operation": return api.reverseOperation({ ...identity, occurredAt, sessionId, operationId: payload.target_operation_id });
    default: throw new TypeError("Unsupported replay command");
  }
}

export function computeReplayBackoffMs(
  attempts,
  {
    baseDelayMs = RETRY_BASE_DELAY_MS,
    maxDelayMs = RETRY_MAX_DELAY_MS,
    random = Math.random,
  } = {},
) {
  if (!Number.isInteger(attempts) || attempts <= 0) {
    throw new TypeError("attempts must be a positive integer");
  }
  const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempts - 1)));
  const jitter = 0.75 + Math.max(0, Math.min(1, Number(random()) || 0)) * 0.5;
  return Math.min(maxDelayMs, Math.max(1, Math.round(exponential * jitter)));
}

function serverErrorDetails(result) {
  const body = result?.body;
  return {
    status: Number(result?.status) || 0,
    code: typeof body?.code === "string"
      ? body.code
      : typeof body?.error === "string"
        ? body.error
        : null,
    message: typeof body?.message === "string" ? body.message : null,
    details: body?.details ?? null,
  };
}

export function createOutboxReplay({
  store,
  send,
  reconcile,
  onStatus = () => {},
  now = () => Date.now(),
  random = Math.random,
  setTimeoutImpl = globalThis.setTimeout.bind(globalThis),
  clearTimeoutImpl = globalThis.clearTimeout.bind(globalThis),
  isActive = () => true,
  leaseTimeoutMs = SENDING_LEASE_MS,
  baseDelayMs = RETRY_BASE_DELAY_MS,
  maxDelayMs = RETRY_MAX_DELAY_MS,
}) {
  let activeReplay = null;
  let replayRequested = false;
  let earlyRetryRequested = false;
  let retryTimer = null;
  let disposed = false;
  let lastSuccessfulReplayAt = null;

  function clearRetryTimer() {
    if (retryTimer !== null) clearTimeoutImpl(retryTimer);
    retryTimer = null;
  }

  async function publishStatus(status) {
    const [counts, diagnostics, sessionStatuses] = await Promise.all([
      store.countPendingAndBlockedCommands(),
      store.readReplayDiagnostics?.() || null,
      store.listOutboxSessionStatuses?.() || [],
    ]);
    onStatus({
      status,
      pendingCount: counts.pending,
      blockedCount: counts.blocked,
      lastSuccessfulReplayAt,
      errorDetails: diagnostics?.errorDetails || null,
      sessionStatuses,
    });
  }

  function scheduleRetry(nextAttemptAt) {
    clearRetryTimer();
    if (disposed || !isActive() || !Number.isFinite(nextAttemptAt)) return;
    const delay = Math.max(1, nextAttemptAt - timestampMilliseconds(now()));
    retryTimer = setTimeoutImpl(() => {
      retryTimer = null;
      void requestReplay();
    }, delay);
  }

  async function retryCommand(command, result, errorKind = result?.errorKind) {
    const attempts = command.attempts + 1;
    const attemptedAt = timestampISO(now());
    const delay = computeReplayBackoffMs(attempts, {
      baseDelayMs,
      maxDelayMs,
      random,
    });
    const nextAttemptAt = timestampMilliseconds(attemptedAt) + delay;
    const updated = await store.retryOutboxCommand({
      requestId: command.request_id,
      expectedDispatchCount: command.dispatch_count,
      expectedLastAttemptAt: command.last_attempt_at,
      attempts,
      lastAttemptAt: attemptedAt,
      nextAttemptAt: new Date(nextAttemptAt).toISOString(),
      errorKind,
      errorDetails: serverErrorDetails(result),
    });
    // A newer tab may have claimed or even reconciled the request. An old
    // failure must not change its lease or publish an invented block.
    if (updated !== null && updated !== false) await publishStatus(REPLAY_STATUSES.WAITING);
  }

  async function blockCommand(command, result, action, errorKind = result?.errorKind) {
    const updated = await store.blockOutboxCommand({
      requestId: command.request_id,
      expectedDispatchCount: command.dispatch_count,
      expectedLastAttemptAt: command.last_attempt_at,
      attempts: command.attempts + 1,
      lastAttemptAt: timestampISO(now()),
      errorKind,
      errorDetails: serverErrorDetails(result),
      conflict: action === RETRY_ACTIONS.BLOCK_DOMAIN,
    });
    if (updated === null || updated === false) return false;
    await publishStatus(
      action === RETRY_ACTIONS.BLOCK_AUTHORIZATION
        ? REPLAY_STATUSES.AUTHORIZATION_BLOCKED
        : REPLAY_STATUSES.DOMAIN_BLOCKED,
    );
    return true;
  }

  async function runReplayLoop(allowEarlyRetry) {
    clearRetryTimer();
    // One bad session must not stall independent games. Retry failures also
    // yield to other sessions; the store computes the nearest wake across all
    // eligible heads. Exclusions prevent tight looping with allowEarlyRetry.
    const excluded = new Set();
    while (!disposed) {
      if (!isActive()) return;
      const claim = await store.claimNextReplayCommand({
        now: timestampISO(now()),
        leaseTimeoutMs,
        allowEarlyRetry,
        excludedRequestIds: [...excluded],
      });
      if (!claim.command) {
        if (claim.blockedErrorKind === ERROR_KINDS.AUTHORIZATION) {
          await publishStatus(REPLAY_STATUSES.AUTHORIZATION_BLOCKED);
        } else if (claim.blockedErrorKind) {
          await publishStatus(REPLAY_STATUSES.DOMAIN_BLOCKED);
        } else if (Number.isFinite(claim.nextAttemptAt)) {
          await publishStatus(REPLAY_STATUSES.WAITING);
        } else {
          await publishStatus(REPLAY_STATUSES.IDLE);
        }
        if (Number.isFinite(claim.nextAttemptAt)) scheduleRetry(claim.nextAttemptAt);
        return;
      }

      const command = claim.command;
      await publishStatus(REPLAY_STATUSES.SYNCING);
      let serialized;
      try {
        serialized = validatePersistedSessionCommand(command);
      } catch (error) {
        await blockCommand(
          command,
          { status: 0, body: { code: "invalid_local_command", message: error.message } },
          RETRY_ACTIONS.BLOCK_DOMAIN,
          ERROR_KINDS.DOMAIN,
        );
        excluded.add(command.request_id);
        continue;
      }

      let result;
      try {
        result = await send(command, serialized);
      } catch (error) {
        result = {
          ok: false,
          status: 0,
          body: null,
          errorKind: ERROR_KINDS.NETWORK,
          text: String(error),
        };
      }
      // HTTP 403 is an authenticated but forbidden table action, unlike
      // account-wide 401. Keep older/custom transports safe too.
      const action = result.status === 403 ? RETRY_ACTIONS.BLOCK_DOMAIN : retryPolicy(result.errorKind, result.status);
      if (action === RETRY_ACTIONS.RETRY) {
        await retryCommand(command, result);
        excluded.add(command.request_id);
        continue;
      }
      if (action !== RETRY_ACTIONS.ACCEPTED) {
        const blocked = await blockCommand(command, result, action,
          action === RETRY_ACTIONS.BLOCK_DOMAIN ? ERROR_KINDS.DOMAIN : ERROR_KINDS.AUTHORIZATION);
        if (blocked && action === RETRY_ACTIONS.BLOCK_AUTHORIZATION) return;
        excluded.add(command.request_id);
        continue;
      }

      try {
        const reconciled = await reconcile(command, result);
        if (reconciled === false) throw new Error("Reconciliation revision changed");
      } catch (error) {
        await retryCommand(
          command,
          { status: 0, body: { code: "reconciliation_failed", message: error.message } },
          ERROR_KINDS.INVALID_RESPONSE,
        );
        excluded.add(command.request_id);
        continue;
      }
      lastSuccessfulReplayAt = timestampISO(now());
    }
  }

  function requestReplay({ allowEarlyRetry = false } = {}) {
    if (disposed) return Promise.resolve();
    replayRequested = true;
    earlyRetryRequested ||= allowEarlyRetry;
    if (allowEarlyRetry) clearRetryTimer();
    if (activeReplay) return activeReplay;

    activeReplay = Promise.resolve()
      .then(async () => {
        while (replayRequested && !disposed) {
          replayRequested = false;
          const allowEarly = earlyRetryRequested;
          earlyRetryRequested = false;
          await runReplayLoop(allowEarly);
        }
      })
      .finally(() => {
        activeReplay = null;
        if (replayRequested && !disposed) void requestReplay();
      });
    return activeReplay;
  }

  function dispose() {
    disposed = true;
    clearRetryTimer();
  }

  return Object.freeze({ requestReplay, dispose });
}
