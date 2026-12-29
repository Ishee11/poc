package http

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAuthConfigReportsOpenRegistration(t *testing.T) {
	handler := &AuthHandler{cookie: AuthCookieConfig{Enabled: true}}
	request := httptest.NewRequest(http.MethodGet, "/auth/config", nil)
	response := httptest.NewRecorder()

	handler.Config(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusOK)
	}
	var body AuthConfigResponse
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if body.OfflineFirstVersion != 1 || body.OfflineTimestampVersion != 1 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing fresh offline protocol capability")
	}
	if !body.Enabled {
		t.Fatal("enabled = false, want true")
	}
	if !body.OpenRegistration {
		t.Fatal("open_registration = false, want true")
	}
}

func TestAuthConfigRejectsUnsafeMethod(t *testing.T) {
	handler := &AuthHandler{cookie: AuthCookieConfig{Enabled: true}}
	request := httptest.NewRequest(http.MethodPost, "/auth/config", nil)
	response := httptest.NewRecorder()

	handler.Config(response, request)

	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusMethodNotAllowed)
	}
}

func TestExpectedAccountFailsClosedWithoutAuthentication(t *testing.T) {
	handler := (&AuthHandler{cookie: AuthCookieConfig{Enabled: false}}).expectedAccountMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	for _, test := range []struct {
		account string
		want    int
	}{{"", 204}, {"guest", 401}, {"owner-a", 401}} {
		r := httptest.NewRequest(http.MethodGet, "/sessions", nil)
		if test.account != "" {
			r.Header.Set("X-Poker-Account", test.account)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != test.want {
			t.Errorf("%q: got %d want %d", test.account, w.Code, test.want)
		}
	}
}

func TestAuthConfigDoesNotAdvertiseGuardedReplayWhenAuthenticationDisabled(t *testing.T) {
	handler := &AuthHandler{}
	response := httptest.NewRecorder()
	handler.Config(response, httptest.NewRequest(http.MethodGet, "/auth/config", nil))
	var body AuthConfigResponse
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil || body.OfflineFirstVersion != 0 || body.OfflineTimestampVersion != 0 {
		t.Fatalf("unexpected offline protocol capability: %#v %v", body, err)
	}
}
