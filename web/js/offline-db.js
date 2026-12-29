export const LOCAL_DB_NAME = "poker-session-local";
// Version fence: a v2 tab strips the nominal from new session starts during replay.
// Keep the same database, stores, account identity and queue. Older handles close
// on versionchange and must not reopen v3 to claim or acknowledge new commands.
export const LOCAL_DB_VERSION = 3;
export const LOCAL_RUNTIME_CHANGE_EVENT = "poker-local-runtime-change";

// Only an intact snapshot's compare-and-swap revision mismatch is retryable.
// All such exceptions occur before this transaction writes any command.
export const SESSION_REVISION_CONFLICT_CODE = "session_revision_changed";
function revisionConflict(message) {
  return Object.assign(new Error(message), { code: SESSION_REVISION_CONFLICT_CODE });
}

const STORE_SESSION_SNAPSHOTS = "session_snapshots";
const STORE_OUTBOX = "outbox";
const STORE_SYNC_STATE = "sync_state";
const INDEX_OUTBOX_SESSION_SEQUENCE = "by_session_sequence";
const INDEX_OUTBOX_SESSION_STATUS_SEQUENCE = "by_session_status_sequence";

const COMMAND_KINDS = new Set(["buy_in", "cash_out", "reverse_operation", "start_session", "create_player", "finish_session"]);
const COMMAND_STATUSES = new Set(["pending", "sending", "blocked", "conflict"]);

function defaultIndexedDB() {
  return globalThis.indexedDB;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIdentifier(value) {
  return typeof value === "string" && value.trim() !== "";
}

function hasOwn(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isTimestamp(value) {
  return (
    (typeof value === "string" && value.trim() !== "") ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function hasOptionalArray(record, key) {
  return record[key] === undefined || Array.isArray(record[key]);
}

function isQueueTimestamp(value) {
  return isTimestamp(value) && timestampMilliseconds(value) !== null;
}
function isOptionalTimestamp(value) {
  return value === null || isQueueTimestamp(value);
}

function timestampMilliseconds(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// The previous database had no owner binding. Read only the number of records,
// never reveal a player/table or send any of those operations as the current user.
export async function readLegacyOutboxCount(factory) {
  try {
    factory ??= globalThis.indexedDB;
    if (!factory) return null;
    if (typeof factory.databases === "function" && !(await factory.databases()).some(x => x.name === LOCAL_DB_NAME))
      return 0;
    return await new Promise(resolve => {
      const req = factory.open(LOCAL_DB_NAME); // No version upgrade; abort creation when absent.
      req.onupgradeneeded = () => req.transaction.abort();
      req.onerror = req.onblocked = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) { db.close(); resolve(0); return; }
        try {
          const count = db.transaction(STORE_OUTBOX, "readonly").objectStore(STORE_OUTBOX).count();
          count.onsuccess = () => { db.close(); resolve(count.result); };
          count.onerror = () => { db.close(); resolve(null); };
        } catch { db.close(); resolve(null); }
      };
    });
  } catch { return null; }
}

export function isValidSessionSnapshot(snapshot) {
  return (
    isRecord(snapshot) &&
    isIdentifier(snapshot.session_id) &&
    isRecord(snapshot.session) &&
    Array.isArray(snapshot.players) &&
    Array.isArray(snapshot.operations) &&
    hasOptionalArray(snapshot, "expenses") &&
    hasOptionalArray(snapshot, "settlements") &&
    isTimestamp(snapshot.cached_at) &&
    Number.isInteger(snapshot.local_revision) &&
    snapshot.local_revision >= 0 &&
    isIdentifier(snapshot.last_server_refresh_status)
  );
}

export function isValidOutboxCommand(command) {
  return (
    isRecord(command) &&
    isIdentifier(command.request_id) &&
    isIdentifier(command.session_id) &&
    Number.isInteger(command.sequence) &&
    command.sequence > 0 &&
    COMMAND_KINDS.has(command.kind) &&
    isRecord(command.payload) &&
    isQueueTimestamp(command.created_at) &&
    COMMAND_STATUSES.has(command.status) &&
    Number.isInteger(command.attempts) &&
    command.attempts >= 0 &&
    hasOwn(command, "last_attempt_at") &&
    isOptionalTimestamp(command.last_attempt_at) &&
    // Legacy rows need no dispatch_count; an actual sending lease always has
    // a valid clock stamp. Otherwise a permanently stuck lease can spin.
    (command.status !== "sending" || command.last_attempt_at !== null) &&
    (command.dispatch_count === undefined || (Number.isSafeInteger(command.dispatch_count) && command.dispatch_count >= 0)) &&
    hasOwn(command, "next_attempt_at") &&
    isOptionalTimestamp(command.next_attempt_at) &&
    hasOwn(command, "last_error_kind") &&
    (command.last_error_kind === null || typeof command.last_error_kind === "string")
  );
}

// Do not omit unknown/corrupt outbox rows. They can represent accepted
// writes whose acknowledgements were lost or newer commands after downgrade.
// A false empty queue is more dangerous than stopping writes. Preserve the
// original bytes in IDB and expose only a generic diagnostic, not their data.
function assertOutboxIntegrity(records) {
  const invalidCount = Array.isArray(records) ? records.filter(c => !isValidOutboxCommand(c)).length : 1;
  if (invalidCount > 0) {
    const error = new Error("Unrecognized or damaged local outbox records; do not clear site data. Use a compatible app version or recover the original queue.");
    error.code = "outbox_integrity_failed";
    error.invalidCount = invalidCount;
    throw error;
  }
  return records;
}

// Legacy clients classified both HTTP 401 and 403 as authorization. Only an
// expired/unverified account is recoverable by signing in again; a known 403
// is a definitive table conflict and must not be silently requeued.
function isBlockedCommand(command) {
  return command.status === "blocked" || command.status === "conflict";
}
function isAuthenticationBlock(command) {
  return command.status === "blocked" && command.last_error_kind === "authorization" &&
    command.last_error_details?.status !== 403;
}
function blockedKind(command) {
  return isAuthenticationBlock(command) ? "authorization" : "domain";
}
function orderedCommands(commands) {
  return [...assertOutboxIntegrity(commands)].sort((a,b) => a.sequence - b.sequence);
}
function groupCommands(commands) {
  const groups = new Map();
  for (const command of orderedCommands(commands)) {
    if (!groups.has(command.session_id)) groups.set(command.session_id, []);
    groups.get(command.session_id).push(command);
  }
  return groups;
}
function queueStatus(sessionId, commands = []) {
  const head = commands[0] || null;
  const blocked = commands.find(isBlockedCommand);
  return {
    sessionId,
    pendingCount: commands.filter(c => c.status === "pending" || c.status === "sending").length,
    blockedCount: commands.filter(isBlockedCommand).length,
    frozen: Boolean(blocked),
    headStatus: head?.status || "idle",
    headKind: head?.kind || null,
    headRequestId: head?.request_id || null,
    errorKind: blocked ? blockedKind(blocked) : head?.last_error_kind || null,
    errorDetails: (blocked || head)?.last_error_details || null,
    nextAttemptAt: head?.next_attempt_at || null,
  };
}
function requireUnblockedSession(commands, sessionId) {
  if (commands.some(c => c.session_id === sessionId && isBlockedCommand(c))) {
    const error = new Error("This table has blocked local commands; review or restore authentication first");
    error.code = "session_queue_frozen";
    throw error;
  }
}
function ownsReplayLease(command, expectedDispatchCount, expectedLastAttemptAt) {
  return isValidOutboxCommand(command) && command.status === "sending" &&
    Number.isSafeInteger(expectedDispatchCount) && expectedDispatchCount > 0 &&
    command.dispatch_count === expectedDispatchCount &&
    command.last_attempt_at === expectedLastAttemptAt;
}

function isValidSyncStateRecord(record) {
  return isRecord(record) && isIdentifier(record.key);
}

function requireValidSnapshot(snapshot) {
  if (!isValidSessionSnapshot(snapshot)) {
    throw new TypeError("Invalid session snapshot record");
  }
  return snapshot;
}

function requireValidCommand(command) {
  if (!isValidOutboxCommand(command)) {
    throw new TypeError("Invalid outbox command record");
  }
  return command;
}

function normalizeSyncStateUpdates(updates) {
  if (updates === undefined || updates === null) return [];
  const records = Array.isArray(updates) ? updates : [updates];
  if (!records.every(isValidSyncStateRecord)) {
    throw new TypeError("Invalid sync state record");
  }
  return records;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
  });
}

function transactionCompletion(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error || new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => {
      // The abort event carries the final transaction outcome.
    };
  });
}

function createStoreIfMissing(database, name, options) {
  if (!database.objectStoreNames.contains(name)) {
    return database.createObjectStore(name, options);
  }
  return null;
}

function applyMigrations(database, transaction, oldVersion, newVersion) {
  if (oldVersion < 1 && newVersion >= 1) {
    createStoreIfMissing(database, STORE_SESSION_SNAPSHOTS, { keyPath: "session_id" });
    createStoreIfMissing(database, STORE_OUTBOX, { keyPath: "request_id" });
    createStoreIfMissing(database, STORE_SYNC_STATE, { keyPath: "key" });
  }

  if (oldVersion < 2 && newVersion >= 2) {
    const outbox = transaction.objectStore(STORE_OUTBOX);
    if (!outbox.indexNames.contains(INDEX_OUTBOX_SESSION_SEQUENCE)) {
      outbox.createIndex(INDEX_OUTBOX_SESSION_SEQUENCE, ["session_id", "sequence"], {
        unique: true,
      });
    }
    if (!outbox.indexNames.contains(INDEX_OUTBOX_SESSION_STATUS_SEQUENCE)) {
      outbox.createIndex(
        INDEX_OUTBOX_SESSION_STATUS_SEQUENCE,
        ["session_id", "status", "sequence"],
        { unique: false },
      );
    }
  }

  const meta = transaction.objectStore(STORE_SYNC_STATE);
  const writeVersion = createdByHardening => meta.put({
    key: "schema_version", version: newVersion, migrated_at: new Date().toISOString(),
    created_by_hardening: createdByHardening,
  });
  if (oldVersion < 2) {
    writeVersion(oldVersion === 0);
  } else {
    // Preserve eviction/identity evidence, including an independently re-created
    // v2 database without a mirror. This migration never touches outbox records.
    const prior = meta.get("schema_version");
    prior.onsuccess = () => writeVersion(prior.result?.created_by_hardening === true);
  }
}

function openDatabase(indexedDBFactory, name, version) {
  if (!indexedDBFactory || typeof indexedDBFactory.open !== "function") {
    return Promise.reject(new Error("IndexedDB is unavailable"));
  }

  return new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDBFactory.open(name, version);
    } catch (error) {
      reject(error);
      return;
    }

    request.onupgradeneeded = (event) => {
      try {
        applyMigrations(
          request.result,
          request.transaction,
          event.oldVersion || 0,
          event.newVersion || version,
        );
      } catch (error) {
        try {
          request.transaction?.abort();
        } catch {
          // The upgrade transaction may already be aborting.
        }
        reject(error);
      }
    };
    let abandoned = false;
    request.onsuccess = () => {
      if (abandoned) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => reject(request.error || new Error("Unable to open IndexedDB"));
    request.onblocked = () => {
      abandoned = true;
      reject(new Error("IndexedDB upgrade is blocked; close older tabs and retry without clearing site data"));
    };
  });
}

function createChangeEvent(detail) {
  if (typeof CustomEvent === "function") {
    return new CustomEvent(LOCAL_RUNTIME_CHANGE_EVENT, { detail });
  }
  const event = new Event(LOCAL_RUNTIME_CHANGE_EVENT);
  Object.defineProperty(event, "detail", { value: detail });
  return event;
}

export function createLocalDatabaseClient({
  indexedDBFactory = defaultIndexedDB(),
  name = LOCAL_DB_NAME,
  version = LOCAL_DB_VERSION,
  eventTarget = new EventTarget(),
  broadcastChannelFactory = globalThis.BroadcastChannel,
} = {}) {
  let databasePromise = null;
  let database = null;
  let broadcastChannel = null;
  let suspended = false;
  let connectionGeneration = 0;
  const activeTransactions = new Set();
  const interruptedTransactions = new WeakSet();

  function suspendedError() {
    const error = new Error("Local database paused for page suspension; retry after returning to the page");
    error.code = "storage_suspended";
    return error;
  }
  function assertResumed() {
    if (suspended) throw suspendedError();
  }

  function getBroadcastChannel() {
    if (suspended) return null;
    if (broadcastChannel || typeof broadcastChannelFactory !== "function") {
      return broadcastChannel;
    }
    try {
      broadcastChannel = new broadcastChannelFactory(`${name}-changes`);
      broadcastChannel.addEventListener?.("message", (event) => {
        eventTarget.dispatchEvent(createChangeEvent({ ...event.data, remote: true }));
      });
    } catch {
      broadcastChannel = null;
    }
    return broadcastChannel;
  }

  async function openConnection() {
    assertResumed();
    if (!databasePromise) {
      const generation = connectionGeneration;
      const opening = openDatabase(indexedDBFactory, name, version)
        .then((openedDatabase) => {
          // A pending IDB open can resolve after close/freeze. Never retain
          // a late handle or allow an old generation to evict a new handle.
          if (suspended || generation !== connectionGeneration) {
            openedDatabase.close();
            throw suspendedError();
          }
          database = openedDatabase;
          openedDatabase.onversionchange = () => {
            openedDatabase.close();
            if (database === openedDatabase) {
              connectionGeneration += 1;
              database = null;
              databasePromise = null;
            }
          };
          getBroadcastChannel();
          return openedDatabase;
        })
        .catch((error) => {
          if (databasePromise === opening) databasePromise = null;
          throw error;
        });
      databasePromise = opening;
    }
    return databasePromise;
  }

  async function open() {
    const openedDatabase = await openConnection();
    // Public initialization must fail closed even when a cached connection
    // is already open and this is the first integrity check after an upgrade.
    await runTransaction([STORE_OUTBOX], "readonly", () => true);
    return openedDatabase;
  }

  async function runTransaction(storeNames, mode, operation) {
    assertResumed();
    const generation = connectionGeneration;
    const openedDatabase = await openConnection();
    if (suspended || generation !== connectionGeneration) throw suspendedError();
    // Use the entire raw object store, not an index: unknown rows may lack
    // indexable session/sequence fields. Validate in the *same* transaction
    // as all reads and writes, including snapshot and identity access.
    const stores = [...new Set([...storeNames, STORE_OUTBOX])];
    const transaction = openedDatabase.transaction(stores, mode);
    activeTransactions.add(transaction);
    const completion = transactionCompletion(transaction);
    try {
      const work = (async () => {
        const records = assertOutboxIntegrity(await requestResult(transaction.objectStore(STORE_OUTBOX).getAll()));
        return operation(transaction, records);
      })();
      // Some engines/frozen contexts may delay a pending request's callback
      // after abort. Observe the transaction's abort immediately, without
      // leaving an abandoned promise or a false durable-success signal.
      const result = await Promise.race([work, completion.then(() => work)]);
      await completion;
      return result;
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // The transaction may already be complete or aborted.
      }
      try {
        await completion;
      } catch {
        // Preserve the request or validation error that caused the abort.
      }
      if (interruptedTransactions.has(transaction)) throw suspendedError();
      throw error;
    } finally {
      activeTransactions.delete(transaction);
    }
  }

  function emitChange(detail) {
    eventTarget.dispatchEvent(createChangeEvent(detail));
    try {
      getBroadcastChannel()?.postMessage(detail);
    } catch {
      // Same-tab notification already succeeded; cross-tab delivery is best effort.
    }
  }

  async function readSessionSnapshot(sessionId) {
    if (!isIdentifier(sessionId)) return null;
    const record = await runTransaction([STORE_SESSION_SNAPSHOTS], "readonly", (transaction) =>
      requestResult(transaction.objectStore(STORE_SESSION_SNAPSHOTS).get(sessionId)),
    );
    return isValidSessionSnapshot(record) ? record : null;
  }

  async function writeServerSnapshot(snapshot, syncStateUpdates) {
    requireValidSnapshot(snapshot);
    const updates = normalizeSyncStateUpdates(syncStateUpdates);
    const stores = [STORE_SESSION_SNAPSHOTS];
    if (updates.length > 0) stores.push(STORE_SYNC_STATE);

    await runTransaction(stores, "readwrite", async (transaction) => {
      await requestResult(transaction.objectStore(STORE_SESSION_SNAPSHOTS).put(snapshot));
      if (updates.length > 0) {
        const syncStateStore = transaction.objectStore(STORE_SYNC_STATE);
        for (const update of updates) {
          await requestResult(syncStateStore.put(update));
        }
      }
    });
    emitChange({ type: "server_snapshot_written", sessionId: snapshot.session_id });
    return snapshot;
  }

  async function writeServerSnapshotIfRevision(
    snapshot,
    expectedLocalRevision,
    syncStateUpdates,
  ) {
    requireValidSnapshot(snapshot);
    if (!Number.isInteger(expectedLocalRevision) || expectedLocalRevision < 0) {
      throw new TypeError("Expected local revision must be a non-negative integer");
    }
    const updates = normalizeSyncStateUpdates(syncStateUpdates);
    const stores = [STORE_SESSION_SNAPSHOTS];
    if (updates.length > 0) stores.push(STORE_SYNC_STATE);

    const written = await runTransaction(stores, "readwrite", async (transaction) => {
      const snapshotStore = transaction.objectStore(STORE_SESSION_SNAPSHOTS);
      const current = await requestResult(snapshotStore.get(snapshot.session_id));
      const currentRevision = isValidSessionSnapshot(current)
        ? current.local_revision
        : 0;
      if (currentRevision !== expectedLocalRevision) return false;

      await requestResult(snapshotStore.put(snapshot));
      if (updates.length > 0) {
        const syncStateStore = transaction.objectStore(STORE_SYNC_STATE);
        for (const update of updates) {
          await requestResult(syncStateStore.put(update));
        }
      }
      return true;
    });
    if (written) {
      emitChange({ type: "server_snapshot_written", sessionId: snapshot.session_id });
    }
    return written;
  }

  async function writeProjectedSnapshotWithCommand(snapshot, command, syncStateUpdates, expectedRevision) {
    requireValidSnapshot(snapshot);
    requireValidCommand(command);
    if (snapshot.session_id !== command.session_id) {
      throw new TypeError("Snapshot and command must belong to the same session");
    }
    const updates = normalizeSyncStateUpdates(syncStateUpdates);

    await runTransaction(
      [STORE_SESSION_SNAPSHOTS, STORE_OUTBOX, STORE_SYNC_STATE],
      "readwrite",
      async (transaction, records) => {
        const snapshots = transaction.objectStore(STORE_SESSION_SNAPSHOTS);
        const outbox = transaction.objectStore(STORE_OUTBOX);
        if (expectedRevision !== undefined) {
          requireUnblockedSession(records, snapshot.session_id);
          const existing = await requestResult(outbox.get(command.request_id));
          if (existing) throw new Error("Command already exists; reload current snapshot");
          const current = await requestResult(snapshots.get(snapshot.session_id));
          if (!isValidSessionSnapshot(current))
            throw new Error("Session changed; retry with latest snapshot");
          if (current.local_revision !== expectedRevision)
            throw revisionConflict("Session changed; retry with latest snapshot");
        }
        await requestResult(snapshots.put(snapshot));
        await requestResult(outbox.put(command));
        const syncStateStore = transaction.objectStore(STORE_SYNC_STATE);
        for (const update of updates) {
          await requestResult(syncStateStore.put(update));
        }
      },
    );
    emitChange({
      type: "local_projection_committed",
      sessionId: snapshot.session_id,
      requestId: command.request_id,
    });
    return { snapshot, command };
  }

  async function writeLocalSessionBatch(snapshot, commands, expectedRevision) {
    requireValidSnapshot(snapshot);
    if (!Array.isArray(commands) || !commands.length) throw new TypeError("Commands required");
    for (const command of commands) {
      requireValidCommand(command);
      if (command.session_id !== snapshot.session_id) throw new Error("Session mismatch");
    }
    await runTransaction([STORE_SESSION_SNAPSHOTS, STORE_OUTBOX], "readwrite", async (transaction, records) => {
      const snapshots = transaction.objectStore(STORE_SESSION_SNAPSHOTS);
      const outbox = transaction.objectStore(STORE_OUTBOX);
      requireUnblockedSession(records, snapshot.session_id);
      const current = await requestResult(snapshots.get(snapshot.session_id));
      const ids = new Set();
      for (const command of commands) {
        if (ids.has(command.request_id) || await requestResult(outbox.get(command.request_id)))
          throw new Error("Duplicate local command");
        ids.add(command.request_id);
      }
      // An existing snapshot's revision disagreement is the only rebase
      // signal. Missing/corrupt state or a duplicate/blocked batch is not.
      if (expectedRevision === null ? Boolean(current) : !isValidSessionSnapshot(current) || current.local_revision !== expectedRevision) {
        if (expectedRevision !== null && isValidSessionSnapshot(current))
          throw revisionConflict("Session revision changed");
        throw new Error("Session revision changed");
      }
      for (const command of commands) await requestResult(outbox.put(command));
      await requestResult(snapshots.put(snapshot));
    });
    emitChange({ type: "local_projection_committed", sessionId: snapshot.session_id });
    return snapshot;
  }

  async function listSessionSnapshots() {
    return (await runTransaction([STORE_SESSION_SNAPSHOTS], "readonly", tx =>
      requestResult(tx.objectStore(STORE_SESSION_SNAPSHOTS).getAll()))).filter(isValidSessionSnapshot);
  }

  async function listPendingLifecycleSnapshots() {
    return runTransaction([STORE_OUTBOX, STORE_SESSION_SNAPSHOTS], "readonly", async (tx, queued) => {
      const ids = [...new Set(queued.filter(c => c.kind === "start_session" || c.kind === "finish_session").map(c => c.session_id))];
      const store = tx.objectStore(STORE_SESSION_SNAPSHOTS);
      return (await Promise.all(ids.map(id => requestResult(store.get(id))))).filter(isValidSessionSnapshot);
    });
  }

  // Read the current projected snapshots and their outbox in one transaction.
  // Includes clean-looking existing games with pending buy-ins, not only
  // provisional start/finish games. Never enumerate another account's DB.
  async function readOutboxSessionJournal() {
    return runTransaction([STORE_OUTBOX, STORE_SESSION_SNAPSHOTS], "readonly", async (tx, records) => {
      const groups = groupCommands(records);
      const snapshots = tx.objectStore(STORE_SESSION_SNAPSHOTS);
      return Promise.all([...groups].map(async ([sessionId, commands]) => {
        const snapshot = await requestResult(snapshots.get(sessionId));
        return { sessionId, snapshot: isValidSessionSnapshot(snapshot) ? snapshot : null, commands };
      }));
    });
  }

  async function listPendingSessionSnapshots() {
    return (await readOutboxSessionJournal()).map(item => item.snapshot).filter(Boolean);
  }

  async function listOutboxSessionStatuses() {
    const commands = await runTransaction([STORE_OUTBOX], "readonly", (_tx, records) => records);
    return [...groupCommands(commands)].map(([sessionId, pending]) => queueStatus(sessionId, pending));
  }

  async function readSessionQueueStatus(sessionId) {
    return queueStatus(sessionId, await listSessionCommands(sessionId));
  }

  async function deleteSessionSnapshot(sessionId) {
    if (!isIdentifier(sessionId)) {
      throw new TypeError("A session id is required");
    }
    await runTransaction([STORE_SESSION_SNAPSHOTS], "readwrite", (transaction) =>
      requestResult(transaction.objectStore(STORE_SESSION_SNAPSHOTS).delete(sessionId)),
    );
    emitChange({ type: "session_snapshot_deleted", sessionId });
  }

  async function deleteCleanSessionSnapshot(sessionId) {
    if (!isIdentifier(sessionId)) throw new TypeError("A session id is required");
    const deleted = await runTransaction([STORE_SESSION_SNAPSHOTS, STORE_OUTBOX], "readwrite", async (tx, commands) => {
      if (commands.some(c => c.session_id === sessionId)) return false;
      await requestResult(tx.objectStore(STORE_SESSION_SNAPSHOTS).delete(sessionId));
      return true;
    });
    if (deleted) emitChange({ type: "session_snapshot_deleted", sessionId });
    return deleted;
  }

  async function listSessionCommands(sessionId) {
    if (!isIdentifier(sessionId)) return [];
    const records = await runTransaction([STORE_OUTBOX], "readonly", (_transaction, commands) => commands);
    return records
      .filter((record) => record.session_id === sessionId)
      .sort((left, right) => left.sequence - right.sequence);
  }

  async function listPendingCommands(sessionId) {
    const commands = await listSessionCommands(sessionId);
    return commands.filter((command) => command.status === "pending");
  }

  async function listSessionProjectionCommands(sessionId, { excludeRequestId = "" } = {}) {
    const commands = await listSessionCommands(sessionId);
    return commands.filter(command => command.request_id !== excludeRequestId);
  }

  async function readReverseTargetContext(sessionId) {
    if (!isIdentifier(sessionId)) return { snapshot: null, commands: [] };
    return runTransaction(
      [STORE_SESSION_SNAPSHOTS, STORE_OUTBOX],
      "readonly",
      async (transaction, commands) => {
        const snapshot = await requestResult(transaction.objectStore(STORE_SESSION_SNAPSHOTS).get(sessionId));
        return {
          snapshot: isValidSessionSnapshot(snapshot) ? snapshot : null,
          commands: commands
            .filter(
              (command) =>
                isValidOutboxCommand(command) && command.session_id === sessionId,
            )
            .sort((left, right) => left.sequence - right.sequence),
        };
      },
    );
  }

  async function cancelPendingOutboxCommand({
    requestId,
    sessionId,
    snapshot,
    expectedLocalRevision,
    cancelledAt = new Date().toISOString(),
  }) {
    requireValidSnapshot(snapshot);
    if (!isIdentifier(requestId) || snapshot.session_id !== sessionId) {
      throw new TypeError("Cancellation identity does not match the snapshot");
    }
    const cancelled = await runTransaction(
      [STORE_SESSION_SNAPSHOTS, STORE_OUTBOX, STORE_SYNC_STATE],
      "readwrite",
      async (transaction, commands) => {
        const snapshots = transaction.objectStore(STORE_SESSION_SNAPSHOTS);
        const outbox = transaction.objectStore(STORE_OUTBOX);
        const syncState = transaction.objectStore(STORE_SYNC_STATE);
        const [currentSnapshot, command] = await Promise.all([
          requestResult(snapshots.get(sessionId)),
          requestResult(outbox.get(requestId)),
        ]);
        if (
          !isValidSessionSnapshot(currentSnapshot) ||
          currentSnapshot.local_revision !== expectedLocalRevision ||
          !isValidOutboxCommand(command) ||
          command.session_id !== sessionId ||
          command.status !== "pending" ||
          command.attempts !== 0 ||
          command.last_attempt_at !== null ||
          (command.dispatch_count !== undefined && command.dispatch_count !== 0) ||
          // Removing an earlier buy-in can invalidate a later cash-out even
          // when aggregate chips remain nonnegative. Preserve every dependent
          // command; undo the later commands first.
          commands.some(item => item.session_id === sessionId && item.sequence > command.sequence) ||
          snapshot.local_revision !== expectedLocalRevision + 1 ||
          !currentSnapshot.operations.some(
            (operation) => operation.id === command.provisional_operation_id,
          ) ||
          snapshot.operations.some(
            (operation) => operation.id === command.provisional_operation_id,
          )
        ) {
          return false;
        }
        const pendingCount = commands.filter(
          (item) =>
            isValidOutboxCommand(item) &&
            item.request_id !== requestId &&
            (item.status === "pending" || item.status === "sending"),
        ).length;
        await Promise.all([
          requestResult(snapshots.put(snapshot)),
          requestResult(outbox.delete(requestId)),
          requestResult(syncState.put({ key: "pending_count", value: pendingCount })),
          requestResult(syncState.put({
            key: "last_local_cancellation",
            request_id: requestId,
            session_id: sessionId,
            cancelled_at: cancelledAt,
          })),
        ]);
        return true;
      },
    );
    if (cancelled) {
      emitChange({ type: "outbox_command_cancelled", sessionId, requestId });
    }
    return cancelled;
  }

  async function writeProjectedSnapshotWithReverseCommand(
    snapshot,
    command,
    expectedLocalRevision,
  ) {
    requireValidSnapshot(snapshot);
    requireValidCommand(command);
    if (
      command.kind !== "reverse_operation" ||
      snapshot.session_id !== command.session_id ||
      !isIdentifier(command.payload?.target_operation_id)
    ) {
      throw new TypeError("Invalid reverse command projection");
    }
    const targetOperationId = command.payload.target_operation_id;
    const written = await runTransaction(
      [STORE_SESSION_SNAPSHOTS, STORE_OUTBOX, STORE_SYNC_STATE],
      "readwrite",
      async (transaction, commands) => {
        const snapshots = transaction.objectStore(STORE_SESSION_SNAPSHOTS);
        const outbox = transaction.objectStore(STORE_OUTBOX);
        const currentSnapshot = await requestResult(snapshots.get(command.session_id));
        requireUnblockedSession(commands, command.session_id);
        if (
          !isValidSessionSnapshot(currentSnapshot) ||
          currentSnapshot.local_revision !== expectedLocalRevision ||
          snapshot.local_revision !== expectedLocalRevision + 1 ||
          !currentSnapshot.operations.some(
            (operation) =>
              operation.id === targetOperationId && operation.sync_status !== "pending",
          ) ||
          currentSnapshot.operations.some(
            (operation) =>
              operation.type === "reversal" &&
              operation.reference_id === targetOperationId,
          ) ||
          commands.some(
            (item) =>
              isValidOutboxCommand(item) &&
              item.kind === "reverse_operation" &&
              item.payload.target_operation_id === targetOperationId,
          ) ||
          !snapshot.operations.some(
            (operation) =>
              operation.id === command.provisional_operation_id &&
              operation.type === "reversal" &&
              operation.reference_id === targetOperationId,
          )
        ) {
          return false;
        }
        const pendingCount = commands.filter(
          (item) =>
            isValidOutboxCommand(item) &&
            (item.status === "pending" || item.status === "sending"),
        ).length + 1;
        await Promise.all([
          requestResult(snapshots.put(snapshot)),
          requestResult(outbox.put(command)),
          requestResult(transaction.objectStore(STORE_SYNC_STATE).put({
            key: "pending_count",
            value: pendingCount,
          })),
        ]);
        return true;
      },
    );
    if (written) {
      emitChange({
        type: "local_reverse_committed",
        sessionId: command.session_id,
        requestId: command.request_id,
      });
    }
    return written;
  }

  async function claimNextReplayCommand({
    now = new Date().toISOString(),
    leaseTimeoutMs,
    allowEarlyRetry = false,
    excludedRequestIds = [],
  }) {
    const excluded = new Set(excludedRequestIds);
    const nowMs = timestampMilliseconds(now);
    if (nowMs === null) throw new TypeError("A valid replay timestamp is required");
    if (!Number.isFinite(leaseTimeoutMs) || leaseTimeoutMs <= 0) {
      throw new TypeError("leaseTimeoutMs must be a positive finite number");
    }

    const result = await runTransaction([STORE_OUTBOX], "readwrite", async (transaction, records) => {
      const store = transaction.objectStore(STORE_OUTBOX);
      const sessions = new Map();

      for (const record of records) {
        let command = record;
        const lastAttemptMs = timestampMilliseconds(command.last_attempt_at);
        if (
          command.status === "sending" &&
          lastAttemptMs !== null &&
          lastAttemptMs <= nowMs - leaseTimeoutMs
        ) {
          command = { ...command, status: "pending" };
          await requestResult(store.put(command));
        }
        const sessionCommands = sessions.get(command.session_id) || [];
        sessionCommands.push(command);
        sessions.set(command.session_id, sessionCommands);
      }

      const candidates = [];
      let nextAttemptAt = null;
      let blockedErrorKind = null;
      const considerWake = at => {
        if (Number.isFinite(at)) nextAttemptAt = nextAttemptAt === null ? at : Math.min(nextAttemptAt, at);
      };
      // A real account-authentication failure pauses this account's sends
      // until the UI verifies the identity and releases those commands.
      // Known 403s only affect their own session.
      if (records.some(isAuthenticationBlock)) {
        return { command: null, nextAttemptAt: null, blockedErrorKind: "authorization" };
      }
      for (const sessionCommands of sessions.values()) {
        sessionCommands.sort((left, right) => left.sequence - right.sequence);
        const command = sessionCommands[0];
        if (isBlockedCommand(command)) {
          blockedErrorKind ||= blockedKind(command);
          continue;
        }
        if (command.status === "sending") {
          // A tab may have crashed after claiming this command. A new tab
          // must wake when the lease expires even if the network never changes.
          const until = timestampMilliseconds(command.last_attempt_at) + leaseTimeoutMs;
          considerWake(until);
        }
        if (command.status !== "pending") continue;

        const commandNextAttemptMs = timestampMilliseconds(command.next_attempt_at);
        if (excluded.has(command.request_id)) {
          // A send just failed in this replay pass. Do not retry immediately
          // merely because the pass was requested with allowEarlyRetry.
          considerWake(commandNextAttemptMs ?? nowMs);
          continue;
        }
        if (!allowEarlyRetry && commandNextAttemptMs !== null && commandNextAttemptMs > nowMs) {
          considerWake(commandNextAttemptMs);
          continue;
        }
        candidates.push(command);
      }

      candidates.sort((left, right) => {
        const createdDifference =
          (timestampMilliseconds(left.created_at) || 0) -
          (timestampMilliseconds(right.created_at) || 0);
        if (createdDifference !== 0) return createdDifference;
        const sessionDifference = left.session_id.localeCompare(right.session_id);
        return sessionDifference || left.sequence - right.sequence;
      });

      const selected = candidates[0];
      if (!selected) {
        return { command: null, nextAttemptAt, blockedErrorKind };
      }
      const claimed = {
        ...selected,
        dispatch_count: Number.isSafeInteger(selected.dispatch_count) ? selected.dispatch_count + 1
          : (selected.last_attempt_at == null ? 1 : 2),
        status: "sending",
        last_attempt_at: now,
      };
      await requestResult(store.put(claimed));
      return { command: claimed, nextAttemptAt: null, blockedErrorKind: null };
    });

    if (result.command) {
      emitChange({
        type: "outbox_command_sending",
        sessionId: result.command.session_id,
        requestId: result.command.request_id,
      });
    }
    return result;
  }

  async function retryOutboxCommand({
    requestId,
    expectedDispatchCount,
    expectedLastAttemptAt,
    attempts,
    lastAttemptAt,
    nextAttemptAt,
    errorKind,
    errorDetails = null,
  }) {
    if (!isIdentifier(requestId) || !Number.isInteger(attempts) || attempts <= 0) {
      throw new TypeError("A request id and positive attempts count are required");
    }
    const updated = await runTransaction([STORE_OUTBOX], "readwrite", async (transaction) => {
      const store = transaction.objectStore(STORE_OUTBOX);
      const command = await requestResult(store.get(requestId));
      if (!ownsReplayLease(command, expectedDispatchCount, expectedLastAttemptAt)) return null;
      const next = {
        ...command,
        status: "pending",
        attempts,
        last_attempt_at: lastAttemptAt,
        next_attempt_at: nextAttemptAt,
        last_error_kind: errorKind,
        last_error_details: errorDetails,
      };
      requireValidCommand(next);
      await requestResult(store.put(next));
      return next;
    });
    if (updated) {
      emitChange({
        type: "outbox_command_retry_scheduled",
        sessionId: updated.session_id,
        requestId: updated.request_id,
      });
    }
    return updated;
  }

  async function blockOutboxCommand({
    requestId,
    expectedDispatchCount,
    expectedLastAttemptAt,
    attempts,
    lastAttemptAt,
    errorKind,
    errorDetails = null,
    conflict = false,
  }) {
    if (!isIdentifier(requestId) || !Number.isInteger(attempts) || attempts <= 0) {
      throw new TypeError("A request id and positive attempts count are required");
    }
    const updated = await runTransaction([STORE_OUTBOX], "readwrite", async (transaction) => {
      const store = transaction.objectStore(STORE_OUTBOX);
      const command = await requestResult(store.get(requestId));
      if (!ownsReplayLease(command, expectedDispatchCount, expectedLastAttemptAt)) return null;
      const next = {
        ...command,
        status: conflict ? "conflict" : "blocked",
        attempts,
        last_attempt_at: lastAttemptAt,
        next_attempt_at: null,
        last_error_kind: errorKind,
        last_error_details: errorDetails,
      };
      requireValidCommand(next);
      await requestResult(store.put(next));
      return next;
    });
    if (updated) {
      emitChange({
        type: "outbox_command_blocked",
        sessionId: updated.session_id,
        requestId: updated.request_id,
      });
    }
    return updated;
  }

  async function reconcileOutboxCommand({
    requestId,
    sessionId,
    snapshot,
    expectedLocalRevision,
    acknowledgement = null,
    completedAt = new Date().toISOString(),
  }) {
    requireValidSnapshot(snapshot);
    if (!isIdentifier(requestId) || snapshot.session_id !== sessionId) {
      throw new TypeError("Reconciliation identity does not match the snapshot");
    }
    if (!Number.isInteger(expectedLocalRevision) || expectedLocalRevision < 0) {
      throw new TypeError("Expected local revision must be a non-negative integer");
    }

    const reconciled = await runTransaction(
      [STORE_SESSION_SNAPSHOTS, STORE_OUTBOX, STORE_SYNC_STATE],
      "readwrite",
      async (transaction, commands) => {
        const snapshots = transaction.objectStore(STORE_SESSION_SNAPSHOTS);
        const outbox = transaction.objectStore(STORE_OUTBOX);
        const syncState = transaction.objectStore(STORE_SYNC_STATE);
        const [currentSnapshot, command] = await Promise.all([
          requestResult(snapshots.get(sessionId)),
          requestResult(outbox.get(requestId)),
        ]);
        if (
          !isValidSessionSnapshot(currentSnapshot) ||
          currentSnapshot.local_revision !== expectedLocalRevision ||
          !isValidOutboxCommand(command) ||
          command.session_id !== sessionId
        ) {
          return false;
        }

        const pendingCount = commands.filter(
          (item) =>
            isValidOutboxCommand(item) &&
            item.request_id !== requestId &&
            (item.status === "pending" || item.status === "sending"),
        ).length;
        await Promise.all([
          requestResult(snapshots.put(snapshot)),
          requestResult(outbox.delete(requestId)),
          requestResult(syncState.put({
            key: "last_successful_replay",
            request_id: requestId,
            session_id: sessionId,
            acknowledgement,
            completed_at: completedAt,
          })),
          requestResult(syncState.put({ key: "pending_count", value: pendingCount })),
        ]);
        return true;
      },
    );
    if (reconciled) {
      emitChange({ type: "outbox_command_reconciled", sessionId, requestId });
    }
    return reconciled;
  }

  async function nextSessionCommandSequence(sessionId) {
    if (!isIdentifier(sessionId)) {
      throw new TypeError("A session id is required");
    }
    const commands = await listSessionCommands(sessionId);
    return commands.reduce(
      (maximum, command) => Math.max(maximum, command.sequence),
      0,
    ) + 1;
  }

  async function countPendingAndBlockedCommands(sessionId) {
    const records = isIdentifier(sessionId)
      ? await listSessionCommands(sessionId)
      : await runTransaction([STORE_OUTBOX], "readonly", (_transaction, records) => records);
    return records.reduce(
      (counts, command) => {
        if (command.status === "pending" || command.status === "sending") {
          counts.pending += 1;
        }
        if (command.status === "blocked" || command.status === "conflict") {
          counts.blocked += 1;
        }
        return counts;
      },
      { pending: 0, blocked: 0 },
    );
  }

  async function readReplayDiagnostics(sessionId) {
    const records = await runTransaction([STORE_OUTBOX], "readonly", (_transaction, commands) => commands);
    const blocked = records
      .filter(
        (command) =>
          isValidOutboxCommand(command) && isBlockedCommand(command) &&
          (!isIdentifier(sessionId) || command.session_id === sessionId),
      )
      // Report an actual login blocker first; otherwise return per-table
      // conflict details without mixing the scopes.
      .sort((left, right) => Number(isAuthenticationBlock(right)) - Number(isAuthenticationBlock(left)) ||
        left.sequence - right.sequence)[0];
    return blocked
      ? {
          requestId: blocked.request_id,
          sessionId: blocked.session_id,
          errorKind: blockedKind(blocked),
          errorDetails: blocked.last_error_details || null,
        }
      : null;
  }

  async function releaseAuthorizationBlockedCommands() {
    const released = await runTransaction([STORE_OUTBOX], "readwrite", async (transaction, commands) => {
      const store = transaction.objectStore(STORE_OUTBOX);
      const blocked = commands.filter(
        (command) =>
          isValidOutboxCommand(command) && isAuthenticationBlock(command),
      );
      await Promise.all(
        blocked.map((command) =>
          requestResult(store.put({
            ...command,
            status: "pending",
            next_attempt_at: null,
            last_error_kind: null,
            last_error_details: null,
          })),
        ),
      );
      return blocked.length;
    });
    if (released > 0) emitChange({ type: "authorization_commands_released" });
    return released;
  }

  // The account-scoped DB instance identity is immutable. The app mirrors
  // it outside IDB, so independent eviction cannot masquerade as an empty
  // previously initialized queue. Never replace an existing identity.
  function instanceIdentity(record) {
    if (record === undefined || record === null) return null;
    if (!isIdentifier(record.value)) {
      const error = new Error("Stored local database identity is invalid");
      error.code = "storage_instance_corrupt";
      throw error;
    }
    return record.value;
  }
  async function wasCreatedOnOpen() {
    // True for a newly-created DB of this release, even if a second tab
    // opened it after the first tab's upgrade. Call before initializing the
    // instance ID; existing mirrored DBs need no first-install inference.
    return runTransaction([STORE_SYNC_STATE], "readonly", async tx =>
      (await requestResult(tx.objectStore(STORE_SYNC_STATE).get("schema_version")))?.created_by_hardening === true);
  }
  async function readStorageInstanceId() {
    return runTransaction([STORE_SYNC_STATE], "readonly", async tx =>
      instanceIdentity(await requestResult(tx.objectStore(STORE_SYNC_STATE).get("storage_instance_id"))));
  }
  async function ensureStorageInstanceId(proposedId) {
    if (!isIdentifier(proposedId)) throw new TypeError("Storage instance identity is required");
    return runTransaction([STORE_SYNC_STATE], "readwrite", async tx => {
      const store = tx.objectStore(STORE_SYNC_STATE);
      const key = "storage_instance_id";
      const existing = instanceIdentity(await requestResult(store.get(key)));
      if (existing !== null) return existing;
      await requestResult(store.put({key, value:proposedId}));
      return proposedId;
    });
  }

  // A read-only reopen does not prove that the browser permits writes after
  // a quota/IDB failure. Probe a small atomic round-trip without touching the
  // ledger or outbox; successful probing is not a storage-capacity guarantee.
  async function probeStorageWritable() {
    return runTransaction([STORE_SYNC_STATE], "readwrite", async tx => {
      const store = tx.objectStore(STORE_SYNC_STATE);
      const key = "storage_write_probe";
      await requestResult(store.put({key, at:new Date().toISOString(), value:"poker".repeat(1024)}));
      await requestResult(store.delete(key));
      return true;
    });
  }

  function subscribeLocalRuntimeChanges(listener) {
    eventTarget.addEventListener(LOCAL_RUNTIME_CHANGE_EVENT, listener);
    return () => eventTarget.removeEventListener(LOCAL_RUNTIME_CHANGE_EVENT, listener);
  }

  function closeConnection() {
    connectionGeneration += 1;
    database?.close();
    database = null;
    databasePromise = null;
    broadcastChannel?.close?.();
    broadcastChannel = null;
  }

  function abortActiveTransactions() {
    for (const transaction of activeTransactions) {
      try {
        transaction.abort();
        // Abort succeeds only before commit. A completed transaction whose
        // success event is still queued remains committed and must not be
        // reported as failed on resume.
        interruptedTransactions.add(transaction);
      } catch { /* an already committed/aborted transaction has no lock */ }
    }
  }

  // IndexedDB holds store locks until callbacks complete. A browser can
  // indefinitely freeze the JS context after receiving a network ACK; a
  // durable queue on another tab would then be unable to reconcile. Abort
  // in-flight transactions and close the handle synchronously before that
  // suspension. EventTarget subscriptions survive reopening the channel.
  function suspend() {
    if (suspended) return;
    suspended = true;
    abortActiveTransactions();
    closeConnection();
  }
  function resume() { suspended = false; }
  function close() {
    abortActiveTransactions();
    closeConnection();
  }

  return Object.freeze({
    resolveReviewedConflict: async (operation, sessionId) => {
      const result = await runTransaction([STORE_SESSION_SNAPSHOTS,STORE_OUTBOX,STORE_SYNC_STATE], "readwrite", operation);
      if (result) emitChange({ type: "reviewed_conflict_resolved", sessionId });
      return result;
    },
    open,
    close,
    suspend,
    resume,
    readSessionSnapshot,
    writeServerSnapshot,
    writeServerSnapshotIfRevision,
    writeProjectedSnapshotWithCommand,
    writeLocalSessionBatch, listSessionSnapshots, listPendingLifecycleSnapshots,
    listPendingSessionSnapshots, readOutboxSessionJournal, listOutboxSessionStatuses, readSessionQueueStatus,
    deleteSessionSnapshot, deleteCleanSessionSnapshot,
    listPendingCommands,
    listSessionProjectionCommands,
    readReverseTargetContext,
    cancelPendingOutboxCommand,
    writeProjectedSnapshotWithReverseCommand,
    claimNextReplayCommand,
    retryOutboxCommand,
    blockOutboxCommand,
    reconcileOutboxCommand,
    nextSessionCommandSequence,
    countPendingAndBlockedCommands,
    readReplayDiagnostics,
    releaseAuthorizationBlockedCommands,
    probeStorageWritable, readStorageInstanceId, ensureStorageInstanceId, wasCreatedOnOpen,
    subscribeLocalRuntimeChanges,
  });
}

const defaultClient = createLocalDatabaseClient();

export const initializeLocalDatabase = defaultClient.open;
export const closeLocalDatabase = defaultClient.close;
export const readSessionSnapshot = defaultClient.readSessionSnapshot;
export const writeServerSnapshot = defaultClient.writeServerSnapshot;
export const writeServerSnapshotIfRevision = defaultClient.writeServerSnapshotIfRevision;
export const writeProjectedSnapshotWithCommand =
  defaultClient.writeProjectedSnapshotWithCommand;
export const deleteSessionSnapshot = defaultClient.deleteSessionSnapshot;
export const listPendingCommands = defaultClient.listPendingCommands;
export const listSessionProjectionCommands = defaultClient.listSessionProjectionCommands;
export const readReverseTargetContext = defaultClient.readReverseTargetContext;
export const cancelPendingOutboxCommand = defaultClient.cancelPendingOutboxCommand;
export const writeProjectedSnapshotWithReverseCommand =
  defaultClient.writeProjectedSnapshotWithReverseCommand;
export const claimNextReplayCommand = defaultClient.claimNextReplayCommand;
export const retryOutboxCommand = defaultClient.retryOutboxCommand;
export const blockOutboxCommand = defaultClient.blockOutboxCommand;
export const reconcileOutboxCommand = defaultClient.reconcileOutboxCommand;
export const nextSessionCommandSequence = defaultClient.nextSessionCommandSequence;
export const countPendingAndBlockedCommands = defaultClient.countPendingAndBlockedCommands;
export const readReplayDiagnostics = defaultClient.readReplayDiagnostics;
export const releaseAuthorizationBlockedCommands =
  defaultClient.releaseAuthorizationBlockedCommands;
export const subscribeLocalRuntimeChanges = defaultClient.subscribeLocalRuntimeChanges;
