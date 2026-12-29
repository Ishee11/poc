import assert from "node:assert/strict";
import test from "node:test";
import { FakeIndexedDBFactory } from "./test-support/fake-indexeddb.mjs";
import { createLocalDatabaseClient } from "../web/js/offline-db.js";
import { lifecycleCommand, newLocalSession, finishLocalSnapshot, acknowledgeLifecycle } from "../web/js/local-session-lifecycle.js";
import { accountScope, canReplay, canQueueOffline, gameWritesSupported, hasOfflineGrant, restoreOfflineIdentity, saveOfflineGrant, readOfflineGrant, GRANT_TTL_MS, OFFLINE_GRANT_KEY } from "../web/js/offline-identity.js";
import { sendPersistedCommand, validatePersistedSessionCommand } from "../web/js/offline-sync.js";
import { state } from "../web/js/state.js";
import { readViewCache, writeViewCache } from "../web/js/scoped-local-db.js";
globalThis.window = { location: { origin: "https://example.test" } };
const { rememberLocalGame } = await import("../web/js/ui/lobby.js");

const mockStorage = () => {
  const values = new Map();
  return { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) };
};
const makeDB = (name, factory = new FakeIndexedDBFactory()) => createLocalDatabaseClient({ name,
  indexedDBFactory: factory, broadcastChannelFactory: null });
const id = "1330ca69-a27a-4f48-984e-09cfea725d2b", playerId = "8bb7e35e-0e61-47d9-95cc-22d65b268609";
const initial = () => newLocalSession({ sessionId: id, chipRate: 1, bigBlind: 5, currency: "RUB" });
const commands = () => [
  lifecycleCommand("start_session", id, 1, { client_id: id, chip_rate: 1, big_blind: 5, currency: "RUB" }, "r1"),
  lifecycleCommand("create_player", id, 2, { client_id: playerId, name: "Synthetic player" }, "r2"),
  lifecycleCommand("buy_in", id, 3, { session_id: id, player_id: playerId, chips: 50 }, "r3"),
  lifecycleCommand("cash_out", id, 4, { session_id: id, player_id: playerId, chips: 50 }, "r4"),
  lifecycleCommand("finish_session", id, 5, { session_id: id }, "r5"),
];

test("all replay requests use the persisted account, request and entity IDs on the wire, including retries", async () => {
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    sent.push({ path: new URL(url).pathname, account: new Headers(opts.headers).get("X-Poker-Account"), body: JSON.parse(opts.body) });
    return new Response("{}", { status: 200 });
  };
  const api = await import("../web/js/api.js");
  for (const command of commands()) {
    validatePersistedSessionCommand({ ...command, status: "sending" });
    await sendPersistedCommand(command, "account-A", api);
    await sendPersistedCommand(command, "account-A", api);
  }
  for (let i = 0; i < sent.length; i += 2) {
    assert.equal(sent[i].account, "account-A"); assert.deepEqual(sent[i + 1], sent[i]);
    assert.deepEqual(sent[i].body, commands()[i / 2].payload);
  }
  assert.deepEqual(sent.filter((_,i) => i%2 === 0).map(x => x.path),
    ["/sessions/start", "/players", "/operations/buy-in", "/operations/cash-out", "/sessions/finish"].map(p=>"/offline/v1"+p));
  const reverse = lifecycleCommand("reverse_operation", id, 6, { target_operation_id: "r3-op" }, "r6");
  await sendPersistedCommand(reverse,"account-A",api);
  assert.equal(sent.at(-1).path,"/offline/v1/operations/reverse");
  assert.equal(sent.at(-1).body.target_operation_id,"r3-op");
  assert.throws(() => acknowledgeLifecycle(initial(), commands()[1], { ok: true, body: { player_id: "different-id" } }), /mismatch/);
});

test("restored identity is never admin and cannot replay before online confirmation; expiry, logout and corrupt grants fail closed", () => {
  globalThis.localStorage = mockStorage();
  state.authUiEnabled = true; state.authUser = null;
  saveOfflineGrant({ id: "A", role: "admin" });
  assert.equal(restoreOfflineIdentity(), true);
  assert.deepEqual(state.authUser, { id: "A", role: "user" }); assert.equal(canReplay(), false);
  state.authChecked = true; state.replayIdentityVerified = true; state.serverOfflineVersion = 1; saveOfflineGrant(state.authUser);
  assert.equal(hasOfflineGrant(), true); assert.equal(canReplay(), true);
  assert.equal(readOfflineGrant(localStorage, Date.now() + GRANT_TTL_MS), null);
  const scope = accountScope();
  writeViewCache("list", ["visible-to-A"], scope);
  state.authUser = { id: "B" }; saveOfflineGrant(state.authUser);
  assert.equal(readViewCache("list"), null); writeViewCache("list", ["old inflight result"], scope);
  assert.equal(readViewCache("list"), null);
  saveOfflineGrant(null); assert.equal(canReplay(), false);
  localStorage.setItem(OFFLINE_GRANT_KEY, "{"); assert.equal(readOfflineGrant(), null);
  const noStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  assert.equal(readOfflineGrant(noStorage), null); saveOfflineGrant({ id: "x" }, noStorage);
});

test("compatible prior grant permits offline changes but an older live server must not drain or bypass the queue", () => {
  globalThis.localStorage=mockStorage();
  state.authUiEnabled=true; state.authUser={id:"A"}; state.authChecked=true; state.replayIdentityVerified=true;
  state.serverOfflineVersion=1; state.localFirstSessionWritesEnabled=true;
  saveOfflineGrant(state.authUser);
  assert.equal(canReplay(),true);
  restoreOfflineIdentity();
  assert.equal(state.serverOfflineVersion,null); assert.equal(canQueueOffline(),true); assert.equal(canReplay(),false);
  state.serverOfflineVersion=0; state.authChecked=true;
  assert.equal(canQueueOffline(),false); assert.equal(gameWritesSupported(),false); assert.equal(canReplay(),false);
  state.serverOfflineVersion=1; state.replayIdentityVerified=true; saveOfflineGrant(state.authUser);
  assert.equal(canReplay(),true);
});

test("new table and its acknowledged finish remain discoverable in the correct cached lobby", () => {
  globalThis.localStorage = mockStorage();
  state.authUiEnabled = true; state.authChecked = true; state.authUser = { id: "A" }; saveOfflineGrant(state.authUser);
  const scope = accountScope(), s = initial();
  const read = filter => readViewCache("sessions:" + JSON.stringify([0, state.overviewSessionsPageSize, filter]));
  rememberLocalGame(s, scope);
  assert.equal(read("active")[0].session_id,id); assert.equal(read("all")[0].local_pending,true);
  const active = acknowledgeLifecycle(s, commands()[0], { body: { session_id: id } });
  const finished = finishLocalSnapshot(active);
  assert.throws(() => finishLocalSnapshot({ ...active, session: { ...active.session, totalChips: 1 } }));
  rememberLocalGame(acknowledgeLifecycle(finished, commands()[4], { ok: true }), scope);
  assert.equal(read("active").length,0); assert.equal(read("finished")[0].local_pending,false);
  assert.equal(read("all")[0].status,"finished");
});

test("a failed batch cannot strand a new player or replace a competing projection; pending data survives access failure", async () => {
  const factory = new FakeIndexedDBFactory(), db = makeDB("transactions", factory);
  const [start, create, buy] = commands(), s = initial();
  await db.writeLocalSessionBatch(s, [start], null);
  const next = { ...s, local_revision: 2, players: [{ player_id: playerId }] };
  factory.failNextPut("session_snapshots");
  await assert.rejects(db.writeLocalSessionBatch(next, [create,buy], 1));
  assert.deepEqual(await db.readSessionSnapshot(id),s);
  assert.deepEqual((await db.listSessionProjectionCommands(id)).map(c=>c.request_id),["r1"]);
  await db.writeLocalSessionBatch(next,[create,buy],1);
  await assert.rejects(db.writeLocalSessionBatch(next,[commands()[3]],1), /revision/i);
  assert.equal(await db.writeServerSnapshotIfRevision(s,1),false);
  assert.equal(await db.deleteCleanSessionSnapshot(id),false);
  assert.equal((await db.listPendingLifecycleSnapshots())[0].local_revision,2);
  assert.deepEqual((await db.listSessionProjectionCommands(id)).map(c=>c.request_id),["r1","r2","r3"]);
});

test("another tab wakes on a dead sender's lease and replays the same ID before later commands", async () => {
  const factory = new FakeIndexedDBFactory(), a = makeDB("same-account",factory), b = makeDB("same-account",factory);
  const now = "2026-12-29T00:00:00Z", at = Date.parse(now), leaseTimeoutMs = 30_000;
  const [start, create] = commands();
  await a.writeLocalSessionBatch(initial(), [start,create], null);
  const claim = await a.claimNextReplayCommand({now,leaseTimeoutMs});
  assert.equal(claim.command.request_id, start.request_id);
  const other = await b.claimNextReplayCommand({now: at+1,leaseTimeoutMs});
  assert.equal(other.command,null); assert.equal(other.nextAttemptAt, at+leaseTimeoutMs);
  const retry = await b.claimNextReplayCommand({now: at+leaseTimeoutMs,leaseTimeoutMs});
  assert.equal(retry.command.request_id, start.request_id);
  assert.equal((await makeDB("different-account",factory).listSessionProjectionCommands(id)).length,0);
});
