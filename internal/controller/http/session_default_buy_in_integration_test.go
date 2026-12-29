package http_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
	"github.com/ishee11/poc/internal/usecase"
)

func TestAPIIntegration_DefaultBuyInAtCreation(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	ctx := context.Background()
	const owner = "nominal-owner"
	saveLoginUser(t, pool, owner, owner+"@example.com", "admin", "nominal-fixture")
	if _, err := pool.Exec(ctx, `INSERT INTO players (id,name) VALUES ('nominal-player','Default Test');
INSERT INTO user_players (user_id,player_id) VALUES ('nominal-owner','nominal-player')`); err != nil {
		t.Fatal(err)
	}
	h := ownershipTestHandler(pool)
	cookie := loginCookie(t, h, owner+"@example.com", "nominal-fixture")
	call := func(t *testing.T, method, path string, body any, want int) *httptest.ResponseRecorder {
		t.Helper()
		w := requestJSONWithCookie(t, h, method, path, body, cookie)
		if w.Code != want {
			t.Fatalf("%s %s: got %d want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		return w
	}
	const field = "default_buy_in_chips"
	const maxSafe int64 = 1<<53 - 1
	zero := int64(0)
	units := func(n int64) *int64 { return &n }
	// Tolerant of legacy clients, exact for every manual amount; chip_rate
	// describes the monetary conversion, so it must not affect these chips.
	for _, tc := range []struct {
		name           string
		bb             int64
		explicit, want *int64
	}{
		{"typical", 50, nil, units(5000)},
		{"override", 50, units(7500), units(7500)},
		{"smallest", 1, units(1), units(1)},
		{"largest", 1, units(maxSafe), units(maxSafe)},
		{"largest auto", maxSafe / 100, nil, units(maxSafe / 100 * 100)},
		{"legacy overflow", maxSafe/100 + 1, nil, nil},
		{"manual when auto would overflow", maxSafe/100 + 1, units(1000), units(1000)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := uuid.NewString()
			cmd := map[string]any{"client_id": id, "chip_rate": 3, "big_blind": tc.bb, "currency": "RUB"}
			if tc.explicit != nil {
				cmd[field] = *tc.explicit
			}
			path := "/sessions/start"
			if tc.explicit != nil {
				path += "-with-buy-in"
			}
			ack := map[string]json.RawMessage{}
			decodeJSON(t, call(t, http.MethodPost, path, cmd, 200), &ack)
			if tc.explicit != nil {
				var value int64
				if err := json.Unmarshal(ack[field], &value); err != nil || value != *tc.explicit {
					t.Fatalf("invalid nominal acknowledgement: %v", ack)
				}
			}
			call(t, http.MethodPost, path, cmd, 200) // lost ACK replay
			if tc.explicit != nil {
				delete(cmd, field)
			} else {
				cmd[field] = 100
			}
			call(t, http.MethodPost, "/sessions/start", cmd, 409)
			var ledger usecase.SessionLedger
			decodeJSON(t, call(t, http.MethodGet, "/sessions/ledger?session_id="+id, nil, 200), &ledger)
			if ledger.Session == nil {
				t.Fatal("missing session")
			}
			got := ledger.Session.DefaultBuyInChips
			if (got == nil) != (tc.want == nil) || got != nil && *got != *tc.want {
				t.Fatalf("incorrect ledger default: %v, want %v", got, tc.want)
			}
			if len(ledger.Operations) != 0 || ledger.Session.TotalBuyIn != 0 || ledger.Session.TotalCashOut != 0 {
				t.Fatal("creating a session wrote a financial operation")
			}
		})
	}
	call(t, http.MethodPost, "/sessions/start-with-buy-in", map[string]any{"chip_rate": 1, "big_blind": 50, "currency": "RUB"}, 400)
	for _, v := range []any{zero, int64(-1), maxSafe + 1, 2.5, "100"} {
		call(t, http.MethodPost, "/sessions/start", map[string]any{"chip_rate": 1, "big_blind": 50, "currency": "RUB", field: v}, 400)
	}

	// Model an already committed v26 start: old program SQL, null new
	// column, and the original creation fingerprint in the actual DB.
	id := uuid.NewString()
	if _, err := pool.Exec(ctx, `INSERT INTO sessions(id,chip_rate,big_blind,currency,status)
VALUES ($1,1,50,'RUB','finished')`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO offline_creation_receipts(kind,client_id,owner_id,request_id,payload)
VALUES('session',$1::uuid,$2,$3,'{"ChipRate":1,"BigBlind":50,"Currency":"RUB"}')`, id, owner, id); err != nil {
		t.Fatal(err)
	}
	call(t, http.MethodPost, "/sessions/start", map[string]any{"client_id": id, "chip_rate": 1, "big_blind": 50, "currency": "RUB"}, 200)
	legacy := map[string]json.RawMessage{}
	decodeJSON(t, call(t, http.MethodGet, "/sessions?session_id="+id, nil, 200), &legacy)
	if _, exists := legacy[field]; exists || string(legacy["status"]) != `"finished"` {
		t.Fatal("replaying a legacy start mutated archived session")
	}
}
