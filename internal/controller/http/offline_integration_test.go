package http_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
)

func TestAPIIntegration_OfflineLifecycleAndExpectedAccount(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveLoginUser(t, pool, "owner-a", "owner-a@example.com", "admin", "fixture-password-a")
	saveLoginUser(t, pool, "owner-b", "owner-b@example.com", "admin", "fixture-password-b")
	if _, err := pool.Exec(context.Background(), `
 INSERT INTO players (id,name) VALUES ('starter-a','Starter A'), ('starter-b','Starter B');
 INSERT INTO user_players (user_id,player_id) VALUES ('owner-a','starter-a'), ('owner-b','starter-b');
 `); err != nil {
		t.Fatal(err)
	}
	h := ownershipTestHandler(pool)
	a := loginCookie(t, h, "owner-a@example.com", "fixture-password-a")
	b := loginCookie(t, h, "owner-b@example.com", "fixture-password-b")
	req := func(method, path string, body map[string]any, cookie *http.Cookie, expected string, status int) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			if err := json.NewEncoder(&buf).Encode(body); err != nil {
				t.Fatal(err)
			}
		}
		r := httptest.NewRequest(method, path, &buf)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Poker-Account", expected)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != status {
			t.Fatalf("%s %s: got %d want %d: %s", method, path, rec.Code, status, rec.Body.String())
		}
		return rec
	}
	// Explicit nominal writes require their own rollback-safe URL, exact
	// account, durable identity, valid amount, and an exact acknowledgement.
	route := "/offline/v1/sessions/start-with-buy-in"
	nominal := map[string]any{"chip_rate": 2, "big_blind": 50, "currency": "RUB", "default_buy_in_chips": 7500}
	req("POST", route, nominal, a, "owner-a", 400)
	nid := uuid.NewString()
	nominal["client_id"] = nid
	req("POST", route, nominal, b, "owner-a", 401)
	for i := 0; i < 2; i++ {
		ack := struct {
			SessionID string `json:"session_id"`
			Nominal   int64  `json:"default_buy_in_chips"`
		}{}
		decodeJSON(t, req("POST", route, nominal, a, "owner-a", 200), &ack)
		if ack.SessionID != nid || ack.Nominal != 7500 {
			t.Fatalf("wrong explicit start receipt: %+v", ack)
		}
	}
	nominal["default_buy_in_chips"] = 8000
	req("POST", route, nominal, a, "owner-a", 409)
	delete(nominal, "default_buy_in_chips")
	req("POST", route, nominal, a, "owner-a", 400)
	sid := uuid.NewString()
	pid := uuid.NewString()
	start := map[string]any{"client_id": sid, "chip_rate": 1, "big_blind": 100, "currency": "RUB"}
	create := map[string]any{"client_id": pid, "name": "Offline fixture", "request_id": "offline-create-fixture-" + uuid.NewString()}
	for _, path := range []string{"sessions/start", "sessions/start-with-buy-in", "players", "operations/buy-in", "operations/cash-out", "operations/reverse", "sessions/finish"} {
		req("POST", "/offline/v1/"+path, map[string]any{}, a, "", 401)
		req("POST", "/offline/v1/"+path, map[string]any{}, nil, "guest", 401)
	}
	req("POST", "/offline/v1/sessions/start", map[string]any{"chip_rate": 1, "big_blind": 100, "currency": "RUB"}, a, "owner-a", 400)
	req("POST", "/offline/v1/players", map[string]any{"name": "unidentified", "request_id": uuid.NewString()}, a, "owner-a", 400)
	req("POST", "/offline/v1/sessions/start", start, b, "owner-a", 401)
	req("POST", "/offline/v1/sessions/start", start, nil, "owner-a", 401)
	req("GET", "/sessions?session_id="+sid, nil, b, "guest", 401)
	rec := req("POST", "/offline/v1/sessions/start", start, a, "owner-a", 200)
	var sessionResponse struct {
		SessionID string `json:"session_id"`
	}
	decodeJSON(t, rec, &sessionResponse)
	if sessionResponse.SessionID != sid {
		t.Fatalf("incorrect session identity: %s", sessionResponse.SessionID)
	}
	req("POST", "/offline/v1/sessions/start", start, a, "owner-a", 200)
	req("POST", "/offline/v1/sessions/start", start, b, "owner-b", 409)
	req("POST", "/offline/v1/sessions/start", map[string]any{"client_id": sid, "chip_rate": 1, "big_blind": 200, "currency": "RUB"}, a, "owner-a", 409)
	rec = req("POST", "/offline/v1/players", create, a, "owner-a", 200)
	var playerResponse struct {
		PlayerID string `json:"player_id"`
	}
	decodeJSON(t, rec, &playerResponse)
	if playerResponse.PlayerID != pid {
		t.Fatalf("incorrect player identity: %s", playerResponse.PlayerID)
	}
	req("POST", "/offline/v1/players", create, a, "owner-a", 200)
	req("POST", "/offline/v1/players", create, b, "owner-b", 409)
	// Do not accept another ID with the same request, or a new request with the old ID.
	req("POST", "/offline/v1/players", map[string]any{"client_id": uuid.NewString(), "request_id": create["request_id"], "name": create["name"]}, a, "owner-a", 409)
	req("POST", "/offline/v1/players", map[string]any{"client_id": pid, "request_id": uuid.NewString(), "name": create["name"]}, a, "owner-a", 409)
	req("POST", "/offline/v1/players", map[string]any{"client_id": pid, "request_id": create["request_id"], "name": "changed"}, a, "owner-a", 409)
	// An administrative rename must not invalidate an original creation acknowledgement.
	if _, err := pool.Exec(context.Background(), "UPDATE players SET name='Renamed' WHERE id=$1", pid); err != nil {
		t.Fatal(err)
	}
	req("POST", "/offline/v1/players", create, a, "owner-a", 200)
	buy := map[string]any{"session_id": sid, "player_id": pid, "chips": 1000, "request_id": "offline-buy-fixture-" + uuid.NewString()}
	req("POST", "/offline/v1/operations/buy-in", buy, b, "owner-a", 401)
	req("POST", "/offline/v1/operations/buy-in", buy, a, "owner-a", 200)
	req("POST", "/offline/v1/operations/buy-in", buy, a, "owner-a", 200)
	cash := map[string]any{"session_id": sid, "player_id": pid, "chips": 1000, "request_id": "offline-cash-fixture-" + uuid.NewString()}
	req("POST", "/offline/v1/operations/cash-out", cash, a, "owner-a", 200)
	req("POST", "/offline/v1/operations/cash-out", cash, a, "owner-a", 200)
	finish := map[string]any{"session_id": sid, "request_id": "offline-finish-fixture-" + uuid.NewString()}
	req("POST", "/offline/v1/sessions/finish", map[string]any{"session_id": sid, "request_id": buy["request_id"]}, a, "owner-a", 409)
	req("POST", "/offline/v1/sessions/finish", finish, a, "owner-a", 200)
	req("POST", "/offline/v1/sessions/finish", finish, a, "owner-a", 200)
	req("POST", "/offline/v1/sessions/start", start, a, "owner-a", 200)
	// Even another admin cannot read a different account's cached request with a changed cookie.
	req("GET", "/sessions?session_id="+sid, nil, b, "owner-a", 401)
	var status string
	var n int
	var buyTotal, cashTotal int64
	if err := pool.QueryRow(context.Background(), "SELECT status,total_buy_in,total_cash_out FROM sessions WHERE id=$1", sid).Scan(&status, &buyTotal, &cashTotal); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(context.Background(), "SELECT count(*) FROM operations WHERE session_id=$1", sid).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if status != "finished" || n != 2 || buyTotal != 1000 || cashTotal != 1000 {
		t.Fatalf("expected exactly one of each operation; %s %d %d %d", status, n, buyTotal, cashTotal)
	}
	// Request keys do not cross sessions, even when both were finished.
	second := uuid.NewString()
	req("POST", "/offline/v1/sessions/start", map[string]any{"client_id": second, "chip_rate": 1, "big_blind": 100, "currency": "RUB"}, a, "owner-a", 200)
	req("POST", "/offline/v1/sessions/finish", map[string]any{"session_id": second, "request_id": uuid.NewString()}, a, "owner-a", 200)
	req("POST", "/offline/v1/sessions/finish", map[string]any{"session_id": second, "request_id": finish["request_id"]}, a, "owner-a", 409)
	req("DELETE", "/admin/session/finish?session_id="+sid, nil, a, "owner-a", 204)
	req("POST", "/offline/v1/sessions/finish", finish, a, "owner-a", 409)
	if err := pool.QueryRow(context.Background(), "SELECT status FROM sessions WHERE id=$1", sid).Scan(&status); err != nil || status != "active" {
		t.Fatalf("stale replay reopened/closed an edited session: %s %v", status, err)
	}

}
