package http_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/ishee11/poc/internal/usecase"
)

func TestAPIIntegration_OfflineTimestampsOvernight(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveLoginUser(t, pool, "time-owner", "time-owner@example.com", "admin", "fixture-timestamp")
	if _, err := pool.Exec(context.Background(), `
 INSERT INTO players(id,name) VALUES ('time-player','Time Player');
 INSERT INTO user_players(user_id,player_id) VALUES ('time-owner','time-player')
 `); err != nil {
		t.Fatal(err)
	}
	h := ownershipTestHandler(pool)
	cookie := loginCookie(t, h, "time-owner@example.com", "fixture-timestamp")
	request := func(method, path string, body map[string]any, want int) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			if err := json.NewEncoder(&buf).Encode(body); err != nil {
				t.Fatal(err)
			}
		}
		r := httptest.NewRequest(method, path, &buf)
		r.AddCookie(cookie)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Poker-Account", "time-owner")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: status %d want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		return w
	}
	assertTime := func(got *time.Time, want time.Time) {
		t.Helper()
		if got == nil || !got.Equal(want) {
			t.Fatalf("timestamp got %v want %v", got, want)
		}
	}
	now := time.Now().UTC()
	startTime := now.Truncate(24 * time.Hour).Add(-25*time.Hour + 123*time.Millisecond)
	buyTime := startTime.Add(30 * time.Minute)
	reverseTime := startTime.Add(2 * time.Hour)
	nextBuyTime := startTime.Add(90 * time.Minute) // clock skew (or another device); ledger order must stay server-defined.
	finishTime := startTime.Add(3 * time.Hour)
	cashTime := finishTime.Add(-5 * time.Minute)
	sid := uuid.NewString()
	start := map[string]any{"client_id": sid, "chip_rate": 1, "big_blind": 100, "currency": "RUB", "occurred_at": "not a timestamp"}
	request("POST", "/offline/v1/sessions/start", start, 400)
	start["occurred_at"] = startTime
	request("POST", "/offline/v1/sessions/start", start, 200)
	request("POST", "/offline/v1/sessions/start", start, 200)
	start["occurred_at"] = startTime.Add(-time.Hour)
	request("POST", "/offline/v1/sessions/start", start, 409)
	delete(start, "occurred_at")
	request("POST", "/offline/v1/sessions/start", start, 200) // legacy cached retry retains timestamp.
	op := func(path string, stamp time.Time, chips int64) (map[string]any, usecase.OperationAcknowledgement) {
		t.Helper()
		body := map[string]any{"request_id": uuid.NewString(), "session_id": sid, "player_id": "time-player", "chips": chips, "occurred_at": stamp}
		w := request("POST", "/offline/v1/operations/"+path, body, 200)
		var ack usecase.OperationAcknowledgement
		decodeJSON(t, w, &ack)
		assertTime(ack.OccurredAt, stamp)
		recorded, err := time.Parse(time.RFC3339Nano, ack.CreatedAt)
		if err != nil || recorded.Before(now.Add(-time.Second)) {
			t.Fatalf("invalid recorded time: %v %v", recorded, err)
		}
		return body, ack
	}
	buy, ack := op("buy-in", buyTime, 100)
	var duplicate usecase.OperationAcknowledgement
	decodeJSON(t, request("POST", "/offline/v1/operations/buy-in", buy, 200), &duplicate)
	if !duplicate.IdempotentReplay || duplicate.OperationID != ack.OperationID {
		t.Fatal("replayed buy changed")
	}
	buy["occurred_at"] = buyTime.Add(time.Minute)
	request("POST", "/offline/v1/operations/buy-in", buy, 409)
	buy["occurred_at"] = buyTime
	reverse := map[string]any{"request_id": uuid.NewString(), "target_operation_id": ack.OperationID, "occurred_at": reverseTime}
	reversePath := "/offline/v1/operations/reverse?session_id=" + sid
	var rev usecase.OperationAcknowledgement
	decodeJSON(t, request("POST", reversePath, reverse, 200), &rev)
	assertTime(rev.OccurredAt, reverseTime)
	if rev.ReversedOperation == nil {
		t.Fatal("missing reversed operation")
	}
	assertTime(rev.ReversedOperation.OccurredAt, buyTime)
	request("POST", reversePath, reverse, 200)
	reverse["occurred_at"] = reverseTime.Add(time.Minute)
	request("POST", reversePath, reverse, 409)
	_, again := op("buy-in", nextBuyTime, 100)
	_, cash := op("cash-out", cashTime, 100)
	finish := map[string]any{"request_id": uuid.NewString(), "session_id": sid, "occurred_at": finishTime}
	request("POST", "/offline/v1/sessions/finish", finish, 200)
	request("POST", "/offline/v1/sessions/finish", finish, 200)
	finish["occurred_at"] = finishTime.Add(time.Minute)
	request("POST", "/offline/v1/sessions/finish", finish, 409)
	var ledger usecase.SessionLedger
	decodeJSON(t, request("GET", "/sessions/ledger?session_id="+sid, nil, 200), &ledger)
	assertTime(ledger.Session.StartedOccurredAt, startTime)
	assertTime(ledger.Session.FinishedOccurredAt, finishTime)
	if ledger.Session.TotalChips != 0 || ledger.Session.TotalCashOut != 100 || ledger.Session.TotalBuyIn != 100 {
		t.Fatalf("incorrect ledger totals: %+v", ledger.Session)
	}
	if len(ledger.Operations) != 4 {
		t.Fatal("not exactly four operations")
	}
	ordered := []usecase.OperationAcknowledgement{cash, again, rev, ack}
	for i, item := range ledger.Operations {
		if item.ID != ordered[i].OperationID {
			t.Fatalf("ledger was reordered by client timestamp: %+v", item)
		}
		assertTime(item.OccurredAt, *ordered[i].OccurredAt)
	}
	var stats []usecase.SessionStat
	path := "/stats/sessions?from=" + url.QueryEscape(startTime.Add(-time.Minute).Format(time.RFC3339Nano)) + "&to=" + url.QueryEscape(startTime.Add(time.Minute).Format(time.RFC3339Nano))
	decodeJSON(t, request("GET", path, nil, 200), &stats)
	if len(stats) != 1 || string(stats[0].SessionID) != sid {
		t.Fatalf("history filter missed offline game: %+v", stats)
	}
	assertTime(stats[0].StartedOccurredAt, startTime)
	assertTime(stats[0].FinishedOccurredAt, finishTime)
	var playerStats usecase.GetPlayerStatsResponse
	decodeJSON(t, request("GET", "/players/stats?player_id=time-player", nil, 200), &playerStats)
	if len(playerStats.Sessions) != 1 {
		t.Fatal("player history omitted session")
	}
	assertTime(playerStats.Sessions[0].StartedOccurredAt, startTime)
	assertTime(playerStats.Sessions[0].FinishedOccurredAt, finishTime)
	// Core-only/legacy requests omit event time, new retries acknowledge the old timestamp without backdating.
	legacySID := uuid.NewString()
	legacy := map[string]any{"client_id": legacySID, "chip_rate": 1, "big_blind": 100, "currency": "RUB"}
	request("POST", "/offline/v1/sessions/start", legacy, 200)
	legacy["occurred_at"] = startTime
	request("POST", "/offline/v1/sessions/start", legacy, 200)
	var legacySession usecase.GetSessionResponse
	decodeJSON(t, request("GET", "/sessions?session_id="+legacySID, nil, 200), &legacySession)
	if legacySession.StartedOccurredAt != nil {
		t.Fatal("legacy acknowledgement retroactively backdated")
	}
	// Bad device clocks must never prevent an otherwise valid ledger action.
	clockSID := uuid.NewString()
	clockStart := map[string]any{"client_id": clockSID, "chip_rate": 1, "big_blind": 100, "currency": "RUB", "occurred_at": now.Add(time.Hour)}
	request("POST", "/offline/v1/sessions/start", clockStart, 200)
	request("POST", "/offline/v1/sessions/start", clockStart, 200)
	clockBuy := map[string]any{"request_id": uuid.NewString(), "session_id": clockSID, "player_id": "time-player", "chips": 100, "occurred_at": now.Add(-91 * 24 * time.Hour)}
	var clockAck usecase.OperationAcknowledgement
	decodeJSON(t, request("POST", "/offline/v1/operations/buy-in", clockBuy, 200), &clockAck)
	if clockAck.OccurredAt != nil {
		t.Fatalf("bad-clock timestamp persisted: %v", clockAck.OccurredAt)
	}
	var clockReplay usecase.OperationAcknowledgement
	decodeJSON(t, request("POST", "/offline/v1/operations/buy-in", clockBuy, 200), &clockReplay)
	if clockReplay.OccurredAt != nil || clockReplay.OperationID != clockAck.OperationID || !clockReplay.IdempotentReplay {
		t.Fatal("clock fallback changed on replay")
	}
	// Even if the client sends a plausible value later, don't retroactively alter the receipt.
	clockBuy["occurred_at"] = now
	clockReplay = usecase.OperationAcknowledgement{}
	decodeJSON(t, request("POST", "/offline/v1/operations/buy-in", clockBuy, 200), &clockReplay)
	if clockReplay.OccurredAt != nil || clockReplay.OperationID != clockAck.OperationID {
		t.Fatal("retry backdated an ignored timestamp")
	}
	clockCash := map[string]any{"request_id": uuid.NewString(), "session_id": clockSID, "player_id": "time-player", "chips": 100, "occurred_at": now.Add(time.Hour)}
	request("POST", "/offline/v1/operations/cash-out", clockCash, 200)
	clockFinish := map[string]any{"request_id": uuid.NewString(), "session_id": clockSID, "occurred_at": now.Add(time.Hour)}
	request("POST", "/offline/v1/sessions/finish", clockFinish, 200)
	var clockLedger usecase.SessionLedger
	decodeJSON(t, request("GET", "/sessions/ledger?session_id="+clockSID, nil, 200), &clockLedger)
	if clockLedger.Session.StartedOccurredAt != nil || clockLedger.Session.FinishedOccurredAt != nil || clockLedger.Session.TotalBuyIn != 100 || clockLedger.Session.TotalCashOut != 100 || len(clockLedger.Operations) != 2 {
		t.Fatalf("bad-clock valid game lost/corrupted: %+v", clockLedger)
	}
	for _, op := range clockLedger.Operations {
		if op.OccurredAt != nil {
			t.Fatal("invalid timestamp leaked to history")
		}
	}
	skewSID := uuid.NewString()
	request("POST", "/offline/v1/sessions/start", map[string]any{"client_id": skewSID, "chip_rate": 1, "big_blind": 100, "currency": "RUB", "occurred_at": startTime}, 200)
	request("POST", "/offline/v1/sessions/finish", map[string]any{"request_id": uuid.NewString(), "session_id": skewSID, "occurred_at": startTime.Add(-time.Minute)}, 200)
	var skewSession usecase.GetSessionResponse
	decodeJSON(t, request("GET", "/sessions?session_id="+skewSID, nil, 200), &skewSession)
	assertTime(skewSession.StartedOccurredAt, startTime)
	if skewSession.FinishedOccurredAt != nil {
		t.Fatal("negative-duration timestamp leaked into history")
	}
	// Simulate core rollback reopen + close (old SQL ignores our separate metadata columns).
	if _, err := pool.Exec(context.Background(), "UPDATE sessions SET finished_at=finished_at+interval '1 second' WHERE id=$1", sid); err != nil {
		t.Fatal(err)
	}
	var after usecase.GetSessionResponse
	decodeJSON(t, request("GET", "/sessions?session_id="+sid, nil, 200), &after)
	if after.FinishedOccurredAt != nil {
		t.Fatal("stale finish metadata survived a different recorded finish")
	}
	assertTime(after.StartedOccurredAt, startTime)
}
