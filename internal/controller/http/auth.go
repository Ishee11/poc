package http

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase"
)

// Config godoc
// @Summary Public authentication configuration
// @Description Reports whether login/account UI and open registration are enabled.
// @Tags auth
// @Produce json
// @Success 200 {object} AuthConfigResponse
// @Router /auth/config [get]
func (h *AuthHandler) Config(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}

	version := 0
	if h.cookie.Enabled {
		version = 1
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, AuthConfigResponse{
		OfflineFirstVersion:     version,
		OfflineTimestampVersion: version,
		Enabled:                 h.cookie.Enabled,
		OpenRegistration:        true,
		TelegramEnabled:         h.telegramAuthUC != nil && h.telegramAuthUC.Enabled(),
		TelegramBotEnabled:      h.telegramChallengeUC != nil && h.telegramChallengeUC.Enabled(),
		TelegramBotUsername: func() string {
			if h.telegramChallengeUC == nil {
				return ""
			}
			return h.telegramChallengeUC.BotUsername()
		}(),
	})
}

type telegramChallengeResponse struct {
	Challenge        string `json:"challenge"`
	VerificationCode string `json:"verification_code"`
	BotUsername      string `json:"bot_username"`
	ExpiresAt        string `json:"expires_at"`
}

type telegramChallengeStatusResponse struct {
	Status           entity.TelegramLoginChallengeStatus `json:"status"`
	VerificationCode string                              `json:"verification_code"`
	ExpiresAt        string                              `json:"expires_at"`
}

func (h *AuthHandler) TelegramChallengeCreate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}
	if h.telegramChallengeUC == nil {
		writeErr(w, r, http.StatusNotImplemented, "telegram_auth_disabled", nil)
		return
	}
	if !sameOriginRequest(r) {
		writeErr(w, r, http.StatusForbidden, "forbidden_origin", nil)
		return
	}
	result, err := h.telegramChallengeUC.Create(r.Context(), clientIP(r))
	if err != nil {
		writeError(w, r, err)
		return
	}
	h.setTelegramBindingCookie(w, result.BrowserBinding, result.ExpiresAt)
	writeJSON(w, http.StatusCreated, telegramChallengeResponse{Challenge: result.Challenge,
		VerificationCode: result.VerificationCode, BotUsername: result.BotUsername,
		ExpiresAt: result.ExpiresAt.Format(time.RFC3339)})
}

func (h *AuthHandler) TelegramChallenge(w http.ResponseWriter, r *http.Request) {
	if h.telegramChallengeUC == nil {
		writeErr(w, r, http.StatusNotImplemented, "telegram_auth_disabled", nil)
		return
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/auth/telegram/challenge/"), "/")
	if len(parts) != 2 || parts[0] == "" {
		writeErr(w, r, http.StatusNotFound, "telegram_challenge_invalid", nil)
		return
	}
	raw, action, binding := parts[0], parts[1], h.telegramBindingToken(r)
	if action != "status" && !sameOriginRequest(r) {
		writeErr(w, r, http.StatusForbidden, "forbidden_origin", nil)
		return
	}
	switch action {
	case "status":
		if r.Method != http.MethodGet {
			writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
			return
		}
		result, err := h.telegramChallengeUC.Status(r.Context(), raw, binding, clientIP(r))
		if err != nil {
			writeTelegramChallengeError(w, r, err)
			return
		}
		writeJSON(w, http.StatusOK, telegramChallengeStatusResponse{Status: result.Status,
			VerificationCode: result.VerificationCode, ExpiresAt: result.ExpiresAt.Format(time.RFC3339)})
	case "complete":
		if r.Method != http.MethodPost {
			writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
			return
		}
		result, err := h.telegramChallengeUC.Complete(r.Context(), raw, binding, r.UserAgent(), clientIP(r))
		if err != nil {
			writeTelegramChallengeError(w, r, err)
			return
		}
		h.setSessionCookie(w, r, result.Token, result.ExpiresAt)
		h.clearTelegramBindingCookie(w)
		writeJSON(w, http.StatusOK, LoginResponse{User: authUserResponse(result.User), ExpiresAt: result.ExpiresAt.Format(time.RFC3339)})
	case "cancel":
		if r.Method != http.MethodPost {
			writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
			return
		}
		if err := h.telegramChallengeUC.Cancel(r.Context(), raw, binding, clientIP(r)); err != nil {
			writeTelegramChallengeError(w, r, err)
			return
		}
		h.clearTelegramBindingCookie(w)
		w.WriteHeader(http.StatusNoContent)
	default:
		writeErr(w, r, http.StatusNotFound, "telegram_challenge_invalid", nil)
	}
}

func sameOriginRequest(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	return err == nil && u.Host == r.Host && (u.Scheme == "https" || u.Scheme == "http")
}

func writeTelegramChallengeError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, entity.ErrAuthRateLimited) {
		writeErr(w, r, http.StatusTooManyRequests, "rate_limited", nil)
		return
	}
	if errors.Is(err, entity.ErrTelegramChallengeState) {
		writeErr(w, r, http.StatusConflict, "telegram_challenge_unavailable", nil)
		return
	}
	writeErr(w, r, http.StatusNotFound, "telegram_challenge_invalid", nil)
}

func (h *AuthHandler) telegramBindingToken(r *http.Request) string {
	cookie, err := r.Cookie("tg_login_binding")
	if err != nil {
		return ""
	}
	return cookie.Value
}

func (h *AuthHandler) setTelegramBindingCookie(w http.ResponseWriter, token string, expires time.Time) {
	http.SetCookie(w, &http.Cookie{Name: "tg_login_binding", Value: token, Path: "/auth/telegram/challenge/",
		HttpOnly: true, Secure: h.cookie.Secure, SameSite: http.SameSiteStrictMode,
		MaxAge: max(1, int(time.Until(expires).Seconds()))})
}

func (h *AuthHandler) clearTelegramBindingCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: "tg_login_binding", Path: "/auth/telegram/challenge/",
		HttpOnly: true, Secure: h.cookie.Secure, SameSite: http.SameSiteStrictMode, MaxAge: -1})
}

func (h *AuthHandler) TelegramStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}
	mode := r.URL.Query().Get("mode")
	if mode == "" {
		mode = usecase.TelegramOIDCModeLogin
	}
	logMode := mode
	if mode != usecase.TelegramOIDCModeLogin && mode != usecase.TelegramOIDCModeLink {
		logMode = "invalid"
	}
	if h.telegramAuthUC == nil || !h.telegramAuthUC.Enabled() {
		slog.WarnContext(r.Context(), "telegram_auth_start_failed",
			"request_id", GetRequestID(r.Context()), "mode", logMode, "category", "disabled")
		http.Redirect(w, r, telegramAuthFailureRedirect("disabled"), http.StatusFound)
		return
	}
	var userID *entity.AuthUserID
	if mode == usecase.TelegramOIDCModeLink {
		principal, err := h.authUC.CurrentUser(r.Context(), h.sessionToken(r))
		if err != nil {
			slog.WarnContext(r.Context(), "telegram_auth_start_failed",
				"request_id", GetRequestID(r.Context()), "mode", logMode, "category", "failed")
			http.Redirect(w, r, telegramAuthFailureRedirect("failed"), http.StatusFound)
			return
		}
		userID = &principal.UserID
	}
	redirect, err := h.telegramAuthUC.Begin(r.Context(), usecase.TelegramBeginCommand{Mode: mode, UserID: userID})
	if err != nil {
		category := telegramAuthErrorCategory(err)
		slog.WarnContext(r.Context(), "telegram_auth_start_failed",
			"request_id", GetRequestID(r.Context()), "mode", logMode, "category", category)
		http.Redirect(w, r, telegramAuthFailureRedirect(category), http.StatusFound)
		return
	}
	slog.InfoContext(r.Context(), "telegram_auth_started",
		"request_id", GetRequestID(r.Context()), "mode", logMode)
	http.Redirect(w, r, redirect, http.StatusFound)
}

func (h *AuthHandler) TelegramCallback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}
	if r.URL.Query().Get("error") != "" {
		category := "failed"
		if r.URL.Query().Get("error") == "access_denied" {
			category = "cancelled"
		}
		slog.WarnContext(r.Context(), "telegram_auth_callback_failed",
			"request_id", GetRequestID(r.Context()), "category", category)
		http.Redirect(w, r, telegramAuthFailureRedirect(category), http.StatusFound)
		return
	}
	var currentUserID *entity.AuthUserID
	if principal, err := h.authUC.CurrentUser(r.Context(), h.sessionToken(r)); err == nil {
		currentUserID = &principal.UserID
	}
	result, err := h.telegramAuthUC.Complete(r.Context(), usecase.TelegramCompleteCommand{
		State: r.URL.Query().Get("state"), Code: r.URL.Query().Get("code"), CurrentUserID: currentUserID,
	})
	if err != nil {
		category := telegramAuthErrorCategory(err)
		slog.WarnContext(r.Context(), "telegram_auth_callback_failed",
			"request_id", GetRequestID(r.Context()), "category", category)
		http.Redirect(w, r, telegramAuthFailureRedirect(category), http.StatusFound)
		return
	}
	if result.Mode == usecase.TelegramOIDCModeLink {
		slog.InfoContext(r.Context(), "telegram_identity_linked", "request_id", GetRequestID(r.Context()), "user_id", result.UserID)
		http.Redirect(w, r, telegramCallbackSuccessRedirect(result.Mode), http.StatusFound)
		return
	}
	loginResult, err := h.authUC.LoginUser(r.Context(), result.UserID, r.UserAgent(), clientIP(r))
	if err != nil {
		slog.WarnContext(r.Context(), "telegram_auth_callback_failed",
			"request_id", GetRequestID(r.Context()), "category", "failed")
		http.Redirect(w, r, telegramAuthFailureRedirect("failed"), http.StatusFound)
		return
	}
	h.setSessionCookie(w, r, loginResult.Token, loginResult.ExpiresAt)
	slog.InfoContext(r.Context(), "telegram_login_success", "request_id", GetRequestID(r.Context()), "user_id", result.UserID)
	http.Redirect(w, r, telegramCallbackSuccessRedirect(result.Mode), http.StatusFound)
}

func telegramCallbackSuccessRedirect(mode string) string {
	if mode == usecase.TelegramOIDCModeLink {
		return "/profile?telegram=linked"
	}
	return "/profile?telegram=logged_in"
}

func telegramAuthErrorCategory(err error) string {
	switch {
	case errors.Is(err, entity.ErrTelegramAuthDisabled):
		return "disabled"
	case errors.Is(err, entity.ErrTelegramProviderUnavailable):
		return "provider_unavailable"
	default:
		return "failed"
	}
}

func telegramAuthFailureRedirect(category string) string {
	switch category {
	case "cancelled", "provider_unavailable", "disabled":
	default:
		category = "failed"
	}
	return "/profile?telegram_error=" + category
}

// Register godoc
// @Summary Register
// @Description Creates a regular user and sets an HttpOnly session cookie.
// @Tags auth
// @Accept json
// @Produce json
// @Param request body RegisterRequest true "Register request"
// @Success 200 {object} LoginResponse
// @Failure 400 {object} ErrorResponse
// @Failure 409 {object} ErrorResponse
// @Router /auth/register [post]
func (h *AuthHandler) Register(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}
	defer r.Body.Close()

	var req RegisterRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, r, http.StatusBadRequest, "bad_request", nil)
		return
	}

	registeredPlayer, err := h.registerUserUC.Execute(r.Context(), usecase.RegisterUserCommand{
		Email:    req.Email,
		Password: req.Password,
		Player:   req.Player,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}

	result, err := h.authUC.Login(r.Context(), usecase.LoginCommand{
		Email:     req.Email,
		Password:  req.Password,
		UserAgent: r.UserAgent(),
		IP:        clientIP(r),
	})
	if err != nil {
		writeError(w, r, err)
		return
	}

	h.setSessionCookie(w, r, result.Token, result.ExpiresAt)
	slog.InfoContext(
		r.Context(),
		"auth_register_success",
		"request_id", GetRequestID(r.Context()),
		"user_id", result.User.UserID,
		"ip", clientIP(r),
		"user_agent", r.UserAgent(),
	)
	slog.InfoContext(
		r.Context(),
		"account_player_ownership_changed",
		"request_id", GetRequestID(r.Context()),
		"operation", "register",
		"actor_user_id", result.User.UserID,
		"target_user_id", result.User.UserID,
		"old_player_id", "",
		"new_player_id", registeredPlayer.ID,
	)

	writeJSON(w, http.StatusOK, LoginResponse{
		User:      authUserResponse(result.User),
		ExpiresAt: result.ExpiresAt.Format(time.RFC3339),
	})
}

// Login godoc
// @Summary Login
// @Description Authenticates a system user and sets an HttpOnly session cookie.
// @Tags auth
// @Accept json
// @Produce json
// @Param request body LoginRequest true "Login request"
// @Success 200 {object} LoginResponse
// @Failure 400 {object} ErrorResponse
// @Failure 401 {object} ErrorResponse
// @Failure 429 {object} ErrorResponse
// @Router /auth/login [post]
func (h *AuthHandler) Login(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}
	defer r.Body.Close()

	var req LoginRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, r, http.StatusBadRequest, "bad_request", nil)
		return
	}

	result, err := h.authUC.Login(r.Context(), usecase.LoginCommand{
		Email:     req.Email,
		Password:  req.Password,
		UserAgent: r.UserAgent(),
		IP:        clientIP(r),
	})
	if err != nil {
		slog.WarnContext(
			r.Context(),
			"auth_login_failed",
			"request_id", GetRequestID(r.Context()),
			"ip", clientIP(r),
			"user_agent", r.UserAgent(),
		)
		writeError(w, r, err)
		return
	}

	h.setSessionCookie(w, r, result.Token, result.ExpiresAt)
	slog.InfoContext(
		r.Context(),
		"auth_login_success",
		"request_id", GetRequestID(r.Context()),
		"user_id", result.User.UserID,
		"role", result.User.Role,
		"ip", clientIP(r),
		"user_agent", r.UserAgent(),
	)

	writeJSON(w, http.StatusOK, LoginResponse{
		User:      authUserResponse(result.User),
		ExpiresAt: result.ExpiresAt.Format(time.RFC3339),
	})
}

// Logout godoc
// @Summary Logout
// @Description Revokes the current auth session and clears the session cookie.
// @Tags auth
// @Produce json
// @Success 204
// @Router /auth/logout [post]
func (h *AuthHandler) Logout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}

	token := h.sessionToken(r)
	if err := h.authUC.Logout(r.Context(), token); err != nil {
		writeError(w, r, err)
		return
	}

	h.clearSessionCookie(w, r)
	slog.InfoContext(
		r.Context(),
		"auth_logout",
		"request_id", GetRequestID(r.Context()),
		"ip", clientIP(r),
		"user_agent", r.UserAgent(),
	)

	w.WriteHeader(http.StatusNoContent)
}

// Me godoc
// @Summary Current user
// @Description Returns the authenticated system user.
// @Tags auth
// @Produce json
// @Success 200 {object} MeResponse
// @Failure 401 {object} ErrorResponse
// @Router /auth/me [get]
func (h *AuthHandler) Me(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, r, http.StatusMethodNotAllowed, "method_not_allowed", nil)
		return
	}

	principal, err := h.authUC.CurrentUser(r.Context(), h.sessionToken(r))
	if err != nil {
		writeError(w, r, err)
		return
	}

	writeJSON(w, http.StatusOK, MeResponse{
		User: authUserResponse(*principal),
	})
}

func (h *AuthHandler) sessionToken(r *http.Request) string {
	cookie, err := r.Cookie(h.cookie.Name)
	if err != nil {
		return ""
	}
	return cookie.Value
}

func (h *AuthHandler) setSessionCookie(w http.ResponseWriter, r *http.Request, token string, expiresAt time.Time) {
	http.SetCookie(w, &http.Cookie{
		Name:     h.cookie.Name,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   h.shouldUseSecureCookie(r),
		SameSite: h.cookie.SameSite,
		Expires:  expiresAt,
		MaxAge:   int(h.cookie.MaxAge.Seconds()),
	})
}

func (h *AuthHandler) clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     h.cookie.Name,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   h.shouldUseSecureCookie(r),
		SameSite: h.cookie.SameSite,
		MaxAge:   -1,
	})
}

func (h *AuthHandler) shouldUseSecureCookie(r *http.Request) bool {
	if !h.cookie.Secure {
		return false
	}
	if r.TLS != nil {
		return true
	}
	return r.Header.Get("X-Forwarded-Proto") == "https"
}

func authUserResponse(principal usecase.AuthPrincipal) AuthUserResponse {
	return AuthUserResponse{
		ID:    principal.UserID,
		Email: principal.Email,
		Role:  principal.Role,
	}
}

func clientIP(r *http.Request) string {
	if forwardedFor := r.Header.Get("X-Forwarded-For"); forwardedFor != "" {
		return forwardedFor
	}
	return r.RemoteAddr
}

type replayIdentityKey struct{}

type verifiedReplayIdentity struct {
	auth      *usecase.AuthService
	token     string
	principal *usecase.AuthPrincipal
}

// Only the account-binding middleware sets this private request-scoped value.
// Reusing that exact verification avoids an extra DB roundtrip on every API read.
func apiPrincipal(r *http.Request, auth *usecase.AuthService, token string) (*usecase.AuthPrincipal, error) {
	if v, ok := r.Context().Value(replayIdentityKey{}).(verifiedReplayIdentity); ok && v.auth == auth && v.token == token && v.principal != nil {
		return v.principal, nil
	}
	return auth.CurrentUser(r.Context(), token)
}

// expectedAccountMiddleware binds cached reads/replayed writes to the
// intended account even if another tab changed the shared session cookie.
// It is an additional check, never a replacement for authorization.
func (h *AuthHandler) expectedAccountMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		expected := r.Header.Get("X-Poker-Account")
		if expected == "" {
			next.ServeHTTP(w, r)
			return
		}
		// With auth disabled, there is no authenticated identity to bind
		// locally cached responses or pending writes to. Never degrade to admin.
		if !h.cookie.Enabled {
			writeError(w, r, entity.ErrUnauthorized)
			return
		}
		token := h.sessionToken(r)
		principal, err := h.authUC.CurrentUser(r.Context(), token)
		if expected == "guest" && errors.Is(err, entity.ErrUnauthorized) {
			next.ServeHTTP(w, r)
			return
		}
		if err != nil {
			writeError(w, r, err)
			return
		}
		if principal == nil || string(principal.UserID) != expected {
			writeError(w, r, entity.ErrUnauthorized)
			return
		}
		ctx := context.WithValue(r.Context(), replayIdentityKey{}, verifiedReplayIdentity{h.authUC, token, principal})
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}
