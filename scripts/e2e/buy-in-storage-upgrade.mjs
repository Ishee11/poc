import assert from "node:assert/strict";

// An old tab serializes only the old start payload. It must not be able to
// lease any v3 commands, while its own already-persisted starts must survive.
export async function testBuyInStorageUpgrade(ev) {
  const result = await ev(`(async () => {
    const {createLocalDatabaseClient, LOCAL_DB_VERSION} = await import("/static/js/offline-db.js");
    const {lifecycleCommand} = await import("/static/js/local-session-lifecycle.js");
    const name = "fixture-buy-in-fence-" + crypto.randomUUID();
    const old = createLocalDatabaseClient({name, version:2, broadcastChannelFactory:null});
    const current = createLocalDatabaseClient({name, broadcastChannelFactory:null});
    try {
      const now = new Date().toISOString();
      const sessionId = crypto.randomUUID();
      const command = lifecycleCommand("start_session", sessionId, 1, {
        client_id:sessionId, chip_rate:1, big_blind:50, currency:"RUB",
      }, crypto.randomUUID(), now);
      const snapshot = {session_id:sessionId, session:{id:sessionId, status:"active"},
        players:[], operations:[], local_revision:1,cached_at:now,last_server_refresh_status:"local"};
      const instance = await old.ensureStorageInstanceId(crypto.randomUUID());
      await old.writeLocalSessionBatch(snapshot, [command], null);
      await current.open(); // Real IndexedDB dispatches versionchange to the v2 connection.
      const legacy = await current.listPendingCommands(sessionId);
      const observed = await current.readSessionSnapshot(sessionId);
      const newId = crypto.randomUUID();
      const newCmd = lifecycleCommand("start_session", newId, 1, {
        client_id:newId, chip_rate:1, big_blind:50, default_buy_in_chips:375, currency:"RUB",
      }, crypto.randomUUID(), now);
      await current.writeLocalSessionBatch({...snapshot, session_id:newId, session:{id:newId,status:"active",defaultBuyInChips:375}}, [newCmd], null);
      let staleError = "";
      try { await old.claimNextReplayCommand({now, leaseTimeoutMs:30000}); }
      catch (err) { staleError = err.name; }
      const pending = await current.listPendingCommands(newId);
      return {version:LOCAL_DB_VERSION, legacyPreserved:JSON.stringify(legacy)===JSON.stringify([command]),
        snapshotPreserved:JSON.stringify(observed)===JSON.stringify(snapshot), instancePreserved:(await current.readStorageInstanceId())===instance,
        createdMarker:await current.wasCreatedOnOpen(), staleError, newPending:JSON.stringify(pending)===JSON.stringify([newCmd])};
    } finally { old.close(); current.close(); }
  })()`);
  assert.equal(result.version, 3);
  assert.deepEqual(result, {version:3,legacyPreserved:true,snapshotPreserved:true,instancePreserved:true,
    createdMarker:true,staleError:"VersionError",newPending:true});
}
