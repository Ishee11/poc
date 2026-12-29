import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createRequestClient, ERROR_KINDS, RETRY_ACTIONS, retryPolicy,
} from "../web/js/network-contract.js";

test("the entire body, not merely response headers, shares the request deadline", async () => {
  let timer, entered;
  const bodyStarted = new Promise(resolve => { entered = resolve; });
  let cleared = false;
  const request = createRequestClient({
    AbortControllerImpl: null, // A response which ignores abort must also obey the deadline.
    fetchImpl: async () => ({
      status: 200, ok: true,
      text() { entered(); return new Promise(() => {}); },
    }),
    setTimeoutImpl(cb) { timer = cb; return 42; },
    clearTimeoutImpl(id) { assert.equal(id, 42); cleared = true; },
  });
  const resultPromise = request("/body");
  await bodyStarted;
  timer();
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.equal(result.errorKind, ERROR_KINDS.TIMEOUT);
  assert.ok(cleared);
});

test("real HTTP partial body, malformed JSON, unknown response and permission errors are not ACKs", async () => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/partial") {
      res.setHeader("Content-Length", "200");
      res.writeHead(200);
      res.write("[");
      const socket = res.socket;
      // Ensure the headers and first bytes reach the client before disconnecting.
      setTimeout(() => socket.destroy(), 25);
    } else if (req.url === "/stall") {
      res.setHeader("Content-Length", "200");
      res.writeHead(200);
      res.write("[");
    } else if (req.url === "/forbidden") {
      res.writeHead(403); res.end("Access denied");
    } else if (req.url === "/bad") {
      res.writeHead(200); res.end('{"broken":');
    } else if (req.url === "/empty") {
      res.writeHead(200); res.end();
    } else if (req.url === "/no-content") {
      res.writeHead(204); res.end();
    }
  });
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const request = createRequestClient({baseURL: "http://127.0.0.1:" + server.address().port});
    for (const path of ["/partial", "/bad", "/empty"]) {
      const result = await request(path, {timeoutMs: 2000});
      assert.equal(result.ok, false, path);
      assert.equal(result.body, null, path);
      assert.equal(result.errorKind, ERROR_KINDS.INVALID_RESPONSE, path);
      assert.equal(retryPolicy(result.errorKind, result.status), RETRY_ACTIONS.RETRY);
    }
    const stalled = await request("/stall", {timeoutMs: 100});
    assert.equal(stalled.ok, false);
    assert.equal(stalled.errorKind, ERROR_KINDS.TIMEOUT);
    assert.equal(stalled.status, 0);
    const denied = await request("/forbidden");
    assert.equal(denied.status, 403);
    assert.equal(denied.ok, false);
    assert.equal(denied.errorKind, ERROR_KINDS.DOMAIN);
    assert.equal(retryPolicy(denied.errorKind, denied.status), RETRY_ACTIONS.BLOCK_DOMAIN);
    assert.equal((await request("/empty", {method:"POST", allowEmptyResponse:true})).ok, true);
    assert.equal((await request("/no-content", {method:"POST"})).ok, true);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("API schema checks refuse damaged tables and caches but permit genuine zero/empty data", async () => {
  const windowBefore = globalThis.window, fetchBefore = globalThis.fetch;
  globalThis.window = {location:{origin:"http://poker.test"}};
  let body, capture;
  globalThis.fetch = async (url, options) => {
    capture = {url, options};
    return new Response(body, {headers:{"Content-Type":"application/json"}});
  };
  const game = {
    session_id:"game", status:"active", chip_rate:1, big_blind:2, currency:"RUB",
    created_at:"2026-01-01T10:00:00Z", total_buy_in:10, total_cash_out:10, total_chips:0, can_mutate:true,
  };
  const player = {player_id:"player",name:"Test"};
  const row = {...player, buy_in:10, cash_out:10, profit_chips:0, profit_money:0, in_game:false};
  const op = {id:"test-op", player_id:"player", type:"buy_in", chips:10, created_at:"2026-01-01T10:00:00Z"};
  const validate = async (call, payload, expected = true) => {
    body = JSON.stringify(payload);
    const result = await call();
    assert.equal(result.ok, expected, JSON.stringify(payload));
    if (!expected) {
      assert.equal(result.body, null);
      assert.equal(result.errorKind, ERROR_KINDS.INVALID_RESPONSE);
    }
  };
  try {
    const api = await import("../web/js/api.js?hardening-test");
    // All routes which persist offline data validate array shape and row identity.
    for (const malformed of [null, {}, {sessions:null}, [{}], [{...game, total_cash_out:null}], [game,game]])
      await validate(api.getSessions, malformed, false);
    await validate(api.getSessions,[game]);
    await validate(api.getSessions,[{...game,big_blind:0}]);
    await validate(api.getSessions,[]);
    await validate(api.getSessions,{sessions:[]});
    await validate(api.getPlayers,[player]);
    for(const malformed of [null, {items:[]}, [{}], [{player_id:"p",name:null}]])
      await validate(api.getPlayers, malformed, false);
    await validate(api.getPlayers,[]);
    const stats={player_id:"player",player_name:"Test",sessions_count:7,profit_money:50};
    await validate(api.getPlayersStats,[stats]);
    await validate(api.getPlayersStats,[{player_id:"player",player_name:"Test"}],false);
    await validate(api.getPlayersStats,[]);
    await validate(()=>api.getSession("game"),game);
    await validate(()=>api.getSession("game"),{...game,big_blind:0});
    await validate(()=>api.getSession("game"),{...game,session_id:"different"},false);
    await validate(()=>api.getSession("game"),{...game,total_chips:11},false);
    await validate(()=>api.getSessionLedger("game"),{session:game,players:[row],operations:[op]});
    await validate(()=>api.getSessionLedger("game"),{session:game,players:[],operations:[op]},false);
    await validate(()=>api.getSessionLedger("game"),{session:game,players:[row],operations:[{}]},false);
    await validate(()=>api.getSessionLedger("game"),{session:game,players:[row],operations:[op],base:"wrong"},false);
    await validate(()=>api.getSessionLedger("game"),{session:game,players:[row],operations:[op,op]},false);
    await validate(()=>api.getSessionLedger("game"),{
      session:{...game,total_buy_in:0,total_cash_out:0},players:[],operations:[],
    });
    // 2xx/204 with no representation is not a data-bearing read.
    body = null;
    assert.equal((await api.getSessions()).ok,false);
    // Finish, unlike a data-bearing read, intentionally accepts an empty 200.
    body = null;
    assert.equal((await api.finishSession({sessionId:"game"})).ok,true);
    await validate(()=>api.finishSession({sessionId:"game"}),{error:"surprise"},false);
    // Revision token prevents mixing pages of two histories.
    const history={operations:[op], total:3, has_more:true, revision:"rev"};
    await validate(()=>api.getSessionHistory("game",{guestPlayerId:"guest",limit:1,offset:1,revision:"rev"}),history);
    assert.equal(capture.url,"http://poker.test/sessions/history?session_id=game&guest_player_id=guest&limit=1&offset=1&revision=rev");
    await validate(()=>api.getSessionHistory("game",{offset:1,revision:"old"}),history,false);
    await validate(()=>api.getSessionHistory("game"),{...history,has_more:false},false);
    await validate(()=>api.getSessionHistory("game"),{operations:[],total:0,has_more:false,revision:"empty"});
  } finally {
    globalThis.window=windowBefore;
    globalThis.fetch=fetchBefore;
  }
});
