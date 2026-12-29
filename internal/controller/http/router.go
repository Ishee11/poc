package http

import (
	"io/fs"
	"net/http"
	"strings"
	"time"

	"github.com/ishee11/poc/web"
	httpSwagger "github.com/swaggo/http-swagger/v2"

	_ "github.com/ishee11/poc/docs"
)

func NewRouter(h *Handler) http.Handler {
	mux := http.NewServeMux()

	// ===== STATIC =====
	sub, err := fs.Sub(web.FS, ".")
	if err != nil {
		panic(err)
	}

	mux.Handle("/static/", http.StripPrefix("/static/", http.FileServer(http.FS(sub))))
	mux.HandleFunc("/sw.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeFileFS(w, r, sub, "sw.js")
	})
	mux.HandleFunc("/manifest.webmanifest", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeFileFS(w, r, sub, "manifest.webmanifest")
	})

	// ===== INDEX =====
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" && !isClientRoute(r.URL.Path) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeFileFS(w, r, sub, "index.html")
	})

	// ===== HEALTH =====
	mux.HandleFunc("/health", h.Health)
	mux.Handle("/metrics", MetricsHandler())

	// ===== AUTH =====
	mux.HandleFunc("/auth/config", h.Auth.Config)
	mux.HandleFunc("/auth/register", h.Auth.Register)
	mux.HandleFunc("/auth/login", h.Auth.Login)
	mux.HandleFunc("/auth/logout", h.Auth.Logout)
	mux.HandleFunc("/auth/me", h.Auth.Me)
	mux.HandleFunc("/auth/telegram/start", h.Auth.TelegramStart)
	mux.HandleFunc("/auth/telegram/callback", h.Auth.TelegramCallback)
	mux.HandleFunc("/auth/telegram/challenge", h.Auth.TelegramChallengeCreate)
	mux.HandleFunc("/auth/telegram/challenge/", h.Auth.TelegramChallenge)
	mux.HandleFunc("/telegram/login-bot/webhook", h.TelegramBot.Webhook)

	// ===== ACCOUNT =====
	mux.HandleFunc("/account", h.Account.Account)
	mux.HandleFunc("/account/player", h.Account.Player)
	mux.HandleFunc("/account/players", h.Account.Players)
	mux.HandleFunc("/account/players/available", h.Account.AvailablePlayers)
	mux.HandleFunc("/account/identities/telegram", h.Account.TelegramIdentity)

	// ===== SWAGGER =====
	mux.HandleFunc("/swagger/", httpSwagger.Handler())

	// ===== SESSIONS =====
	mux.HandleFunc("/sessions/start", h.Session.StartSession)
	mux.HandleFunc("POST /sessions/start-with-buy-in", h.Session.StartSessionWithBuyIn)
	mux.HandleFunc("/sessions/finish", h.Session.FinishSession)
	mux.HandleFunc("/sessions", h.Session.GetSession)
	mux.HandleFunc("/sessions/operations", h.Session.GetSessionOperations)
	mux.HandleFunc("GET /sessions/history", h.Session.GetSessionHistory)
	mux.HandleFunc("/sessions/players", h.Session.GetSessionPlayers)
	mux.HandleFunc("GET /sessions/ledger", h.Session.GetLedger)
	mux.HandleFunc("GET /sessions/events", h.Session.WatchTable)

	// ===== OPERATIONS =====
	mux.HandleFunc("/operations/buy-in", h.Operation.BuyIn)
	mux.HandleFunc("/operations/cash-out", h.Operation.CashOut)
	mux.HandleFunc("/operations/reverse", h.Operation.ReverseOperation)
	mux.HandleFunc("/expenses", h.Operation.Expenses)
	mux.HandleFunc("/expenses/close", h.Operation.CloseExpenses)
	mux.HandleFunc("/settlement-transfers", h.Operation.SettlementTransfers)

	// A cached client must never replay against legacy endpoints: an older
	// binary would ignore client_id/X-Poker-Account and apply the write anew.
	// These explicit paths are absent on older releases (404, no mutation).
	mux.HandleFunc("POST /offline/v1/sessions/start", boundReplay(h.Session.offlineStartSession))
	mux.HandleFunc("POST /offline/v1/sessions/start-with-buy-in", boundReplay(h.Session.offlineStartSessionWithBuyIn))
	mux.HandleFunc("POST /offline/v1/players", boundReplay(h.Player.offlineCreatePlayer))
	mux.HandleFunc("POST /offline/v1/operations/buy-in", boundReplay(h.Operation.BuyIn))
	mux.HandleFunc("POST /offline/v1/operations/cash-out", boundReplay(h.Operation.CashOut))
	mux.HandleFunc("POST /offline/v1/operations/reverse", boundReplay(h.Operation.ReverseOperation))
	mux.HandleFunc("POST /offline/v1/sessions/finish", boundReplay(h.Session.FinishSession))

	// ===== BLINDS CLOCK =====
	mux.HandleFunc("/blinds-clock", h.Blinds.GetActive)
	mux.HandleFunc("/blinds-clock/start", h.Blinds.Start)
	mux.HandleFunc("/blinds-clock/pause", h.Blinds.Pause)
	mux.HandleFunc("/blinds-clock/resume", h.Blinds.Resume)
	mux.HandleFunc("/blinds-clock/reset", h.Blinds.Reset)
	mux.HandleFunc("/blinds-clock/reset-default", h.Blinds.ResetToDefault)
	mux.HandleFunc("/blinds-clock/previous", h.Blinds.PreviousLevel)
	mux.HandleFunc("/blinds-clock/next", h.Blinds.NextLevel)
	mux.HandleFunc("/blinds-clock/levels", h.Blinds.UpdateLevels)

	// ===== PUSH =====
	mux.HandleFunc("/push/config", h.Push.Config)
	mux.HandleFunc("/push/status", h.Push.Status)
	mux.HandleFunc("/push/test", h.Push.Test)
	mux.HandleFunc("/push/subscriptions", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			h.Push.Subscribe(w, r)
		case http.MethodDelete:
			h.Push.Unsubscribe(w, r)
		default:
			writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		}
	})

	// ===== PLAYERS =====
	mux.HandleFunc("/players", h.Player.Players)
	mux.HandleFunc("/players/unlinked", h.Account.PublicAvailablePlayers)
	mux.HandleFunc("/players/stats", h.Player.GetPlayerStats)
	mux.HandleFunc("/stats/player", h.Player.GetPlayerStats)

	// ===== STATS =====
	mux.HandleFunc("/stats/sessions", h.Stats.GetStatsSessions)
	mux.HandleFunc("/stats/players", h.Stats.GetStatsPlayers)

	// ===== ADMIN =====
	mux.HandleFunc("/admin/player", h.Admin.DeletePlayer)
	mux.HandleFunc("/admin/player/rename", h.Admin.RenamePlayer)
	mux.HandleFunc("/admin/session", h.Admin.DeleteSession)
	mux.HandleFunc("/admin/session/config", h.Admin.UpdateSessionConfig)
	mux.HandleFunc("/admin/session/finish", h.Admin.DeleteSessionFinish)
	mux.HandleFunc("/admin/accounts", h.Admin.Accounts)
	mux.HandleFunc("/admin/accounts/", h.Admin.AccountPlayer)

	// ===== MIDDLEWARE =====
	var handler http.Handler = mux
	handler = h.Auth.expectedAccountMiddleware(handler)
	handler = HandlerSpanMiddleware(handler)
	handler = CORSMiddleware(handler)
	handler = RecoveryMiddleware(handler)
	handler = MetricsMiddleware(handler)
	handler = LoggingMiddleware(handler)
	handler = TracingMiddleware(handler)
	handler = RequestIDMiddleware(handler)

	return handler
}

func isClientRoute(path string) bool {
	return path == "/profile" ||
		path == "/blinds" ||
		path == "/blinds/presentation" ||
		len(path) > len("/session/") && path[:len("/session/")] == "/session/" ||
		len(path) > len("/player/") && path[:len("/player/")] == "/player/"
}

// Called after expectedAccountMiddleware. For replay, the expected identity is required,
// not just an optional consistency check as in normal online requests.
func boundReplay(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		verified, ok := r.Context().Value(replayIdentityKey{}).(verifiedReplayIdentity)
		expected := r.Header.Get("X-Poker-Account")
		if expected == "" || expected == "guest" || !ok || verified.principal == nil || string(verified.principal.UserID) != expected {
			writeErr(w, r, http.StatusUnauthorized, "unauthorized", nil)
			return
		}
		next(w, r)
	}
}

// Never consume client-observed timestamps outside the explicitly versioned replay route.
func replayOccurredAt(r *http.Request, value *time.Time) *time.Time {
	if !strings.HasPrefix(r.URL.Path, "/offline/v1/") {
		return nil
	}
	return value
}
