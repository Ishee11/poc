package http_test

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/ishee11/poc/internal/usecase"
)

func TestAPIIntegration_HistoryPaginationAndAdminConfig(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveLoginUser(t, pool, "history-owner", "history-owner@example.com", "admin", "history-pass")
	saveLoginUser(t, pool, "history-other", "history-other@example.com", "user", "history-pass-2")
	if _, err := pool.Exec(context.Background(), `
   INSERT INTO players(id,name) VALUES ('history-player','History Player');
   INSERT INTO user_players(user_id,player_id) VALUES ('history-owner','history-player')
 `); err != nil {
		t.Fatal(err)
	}
	h := ownershipTestHandler(pool)
	a := loginCookie(t, h, "history-owner@example.com", "history-pass")
	other := loginCookie(t, h, "history-other@example.com", "history-pass-2")
	sid := uuid.NewString()
	req := func(method, path string, body any, cookie *http.Cookie, want int) *httptest.ResponseRecorder {
		t.Helper()
		w := requestJSONWithCookie(t, h, method, path, body, cookie)
		if w.Code != want {
			t.Fatalf("%s %s: got %d want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		return w
	}
	req("POST", "/sessions/start", map[string]any{"client_id": sid, "chip_rate": 2, "big_blind": 100, "currency": "USD"}, a, 200)
	// Seed >2 old windows, including equal server timestamps. The ID tiebreaker
	// must remain unchanged on all history pages (never order by client time).
	if _, err := pool.Exec(context.Background(), `
    INSERT INTO operations(id,request_id,session_id,player_id,type,chips,created_at,occurred_at)
    SELECT 'history-op-'||lpad(n::text,3,'0'), 'history-req-'||n::text,$1,'history-player','buy_in',100,
           TIMESTAMP '2026-12-27 01:00:00', TIMESTAMP '2026-12-26 01:00:00' + n * interval '1 second'
    FROM generate_series(1,123) n
 `, sid); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(context.Background(), "UPDATE sessions SET total_buy_in=12300 WHERE id=$1", sid); err != nil {
		t.Fatal(err)
	}

	base := "/sessions/history?session_id=" + sid
	req("GET", base, nil, other, 403)
	req("GET", base, nil, nil, 403)
	req("GET", base+"&offset=50", nil, a, 400)
	req("GET", base+"&limit=101", nil, a, 400)
	req("GET", base+"&limit=-1", nil, a, 400)
	req("GET", base+"&limit=infinity", nil, a, 400)
	req("GET", base+"&offset=-1", nil, a, 400)
	firstRec := req("GET", base+"&limit=50", nil, a, 200)
	if firstRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("history must not be cached by HTTP intermediaries")
	}
	var first usecase.SessionHistoryPage
	decodeJSON(t, firstRec, &first)
	if first.Total != 123 || !first.HasMore || first.Revision == "" || len(first.Operations) != 50 {
		t.Fatalf("invalid first page: total=%d more=%v count=%d revision=%q", first.Total, first.HasMore, len(first.Operations), first.Revision)
	}
	rev := url.QueryEscape(first.Revision)
	var second, third, last usecase.SessionHistoryPage
	decodeJSON(t, req("GET", base+"&limit=50&offset=50&revision="+rev, nil, a, 200), &second)
	decodeJSON(t, req("GET", base+"&limit=50&offset=100&revision="+rev, nil, a, 200), &third)
	decodeJSON(t, req("GET", base+"&limit=50&offset=123&revision="+rev, nil, a, 200), &last)
	if second.Total != 123 || !second.HasMore || len(second.Operations) != 50 || third.Total != 123 || third.HasMore || len(third.Operations) != 23 || last.HasMore || last.Total != 123 || last.Operations == nil || len(last.Operations) != 0 {
		t.Fatal("incoherent history pages")
	}
	all := append(append(first.Operations, second.Operations...), third.Operations...)
	for i, op := range all {
		if string(op.ID) != fmt.Sprintf("history-op-%03d", 123-i) {
			t.Fatalf("unstable order/duplicate at %d: %s", i, op.ID)
		}
		if op.OccurredAt == nil {
			t.Fatal("history omitted event metadata")
		}
	}
	// Old endpoint still returns just an operations array with same order.
	var legacy []usecase.OperationDTO
	decodeJSON(t, req("GET", "/sessions/operations?session_id="+sid+"&limit=50", nil, a, 200), &legacy)
	if len(legacy) != 50 || legacy[0].ID != first.Operations[0].ID {
		t.Fatal("legacy operations array contract regressed")
	}
	// Change an operation without changing count. A later page must reject
	// the old revision even though the offset remains in range.
	if _, err := pool.Exec(context.Background(), "UPDATE operations SET occurred_at=occurred_at+interval '1 hour' WHERE id='history-op-001'"); err != nil {
		t.Fatal(err)
	}
	var failure struct {
		Error string `json:"error"`
	}
	decodeJSON(t, req("GET", base+"&limit=50&offset=50&revision="+rev, nil, a, 409), &failure)
	if failure.Error != "history_changed" {
		t.Fatalf("wrong revision conflict: %s", failure.Error)
	}
	var refreshed usecase.SessionHistoryPage
	decodeJSON(t, req("GET", base+"&limit=50", nil, a, 200), &refreshed)
	if refreshed.Total != first.Total || refreshed.Revision == first.Revision {
		t.Fatal("same-count edit not detected")
	}
	// Insert and delete also invalidate the entire history pagination epoch.
	if _, err := pool.Exec(context.Background(), "DELETE FROM operations WHERE id='history-op-001'"); err != nil {
		t.Fatal(err)
	}
	req("GET", base+"&offset=50&revision="+url.QueryEscape(refreshed.Revision), nil, a, 409)
	if _, err := pool.Exec(context.Background(), `INSERT INTO operations(id,request_id,session_id,player_id,type,chips) VALUES ('history-op-new','history-req-new',$1,'history-player','buy_in',100)`, sid); err != nil {
		t.Fatal(err)
	}
	req("GET", base+"&offset=50&revision="+url.QueryEscape(refreshed.Revision), nil, a, 409)
	// Updating an old admin form without currency must preserve original USD.
	patch := "/admin/session/config?session_id=" + sid
	req("PATCH", patch, map[string]any{"chip_rate": 3, "big_blind": 200}, a, 204)
	var got usecase.GetSessionResponse
	decodeJSON(t, req("GET", "/sessions?session_id="+sid, nil, a, 200), &got)
	if got.Currency != "USD" || got.ChipRate != 3 || got.BigBlind != 200 || got.TotalBuyIn != 12300 {
		t.Fatalf("admin config damaged existing record: %+v", got)
	}
	req("PATCH", patch, map[string]any{"chip_rate": 1, "big_blind": 10, "currency": "INVALID"}, a, 400)
	req("PATCH", patch, map[string]any{"chip_rate": 1, "big_blind": 10, "currency": ""}, a, 400)
	req("PATCH", patch, map[string]any{"chip_rate": 0, "big_blind": 10, "currency": "RUB"}, a, 400)
	req("PATCH", patch, map[string]any{"chip_rate": 1, "big_blind": 10, "currency": "RUB"}, other, 403)
	decodeJSON(t, req("GET", "/sessions?session_id="+sid, nil, a, 200), &got)
	if got.Currency != "USD" || got.ChipRate != 3 || got.BigBlind != 200 || got.TotalBuyIn != 12300 {
		t.Fatal("invalid or unauthorized edits changed the record")
	}
	req("PATCH", patch, map[string]any{"chip_rate": 3, "big_blind": 200, "currency": "RUB"}, a, 204)
	decodeJSON(t, req("GET", "/sessions?session_id="+sid, nil, a, 200), &got)
	if got.Currency != "RUB" || got.TotalBuyIn != 12300 {
		t.Fatal("explicit valid currency change did not preserve ledger")
	}
}

func TestAPIIntegration_SSEReadyAndHeartbeat(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveLoginUser(t, pool, "stream-owner", "stream-owner@example.com", "admin", "fixture-stream")
	if _, err := pool.Exec(context.Background(), `
  INSERT INTO players(id,name) VALUES ('stream-player','Stream Player');
  INSERT INTO user_players(user_id,player_id) VALUES ('stream-owner','stream-player')
 `); err != nil {
		t.Fatal(err)
	}
	h := ownershipTestHandler(pool)
	a := loginCookie(t, h, "stream-owner@example.com", "fixture-stream")
	sid := uuid.NewString()
	w := requestJSONWithCookie(t, h, "POST", "/sessions/start", map[string]any{"client_id": sid, "chip_rate": 1, "big_blind": 100, "currency": "RUB"}, a)
	if w.Code != 200 {
		t.Fatalf("fixture start failed: %s", w.Body.String())
	}
	server := httptest.NewServer(h)
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 9*time.Second)
	defer cancel()
	r, err := http.NewRequestWithContext(ctx, "GET", server.URL+"/sessions/events?session_id="+sid, nil)
	if err != nil {
		t.Fatal(err)
	}
	r.AddCookie(a)
	res, err := server.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/event-stream" || res.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("unexpected SSE status/headers: %d", res.StatusCode)
	}
	scanner := bufio.NewScanner(res.Body)
	var event, data string
	var events []string
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "event: ") {
			event = strings.TrimPrefix(line, "event: ")
		}
		if strings.HasPrefix(line, "data: ") {
			data = strings.TrimPrefix(line, "data: ")
		}
		if line == "" && event != "" {
			events = append(events, event+":"+data)
			if event == "heartbeat" {
				break
			}
			event = ""
			data = ""
		}
	}
	want := []string{"ready:{}", "table:{\"kind\":\"ready\"}", "heartbeat:{}"}
	if len(events) != len(want) {
		t.Fatalf("missing SSE readiness/heartbeat: %v %v", events, scanner.Err())
	}
	for i := range want {
		if events[i] != want[i] {
			t.Fatalf("event mismatch: got %v want %v", events, want)
		}
	}
}
