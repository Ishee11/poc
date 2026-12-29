package http

import (
	"encoding/json"
	"net/http"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase/command"
)

// StartSession godoc
// @Summary Start session
// @Description Create new poker session
// @Tags sessions
// @Accept json
// @Produce json
// @Param request body StartSessionRequest true "start session request"
// @Success 200 {object} map[string]interface{}
// @Failure 400 {object} ErrorResponse
// @Failure 401 {object} ErrorResponse
// @Failure 409 {object} ErrorResponse
// @Failure 500 {object} ErrorResponse
// @Router /sessions/start [post]
func (h *SessionHandler) StartSession(w http.ResponseWriter, r *http.Request) {
	h.startSession(w, r, false, false)
}

func (h *SessionHandler) offlineStartSession(w http.ResponseWriter, r *http.Request) {
	h.startSession(w, r, true, false)
}

// StartSessionWithBuyIn records an explicit per-session suggestion. A distinct
// route prevents cached clients from losing the field on pre-feature servers.
// @Summary Start session with a standard buy-in in chips
// @Description Requires default_buy_in_chips. Does not record purchases.
// @Tags sessions
// @Accept json
// @Produce json
// @Param request body StartSessionWithBuyInRequest true "session with buy-in"
// @Success 200 {object} StartSessionWithBuyInResponse
// @Failure 400 {object} ErrorResponse
// @Failure 401 {object} ErrorResponse
// @Failure 409 {object} ErrorResponse
// @Router /sessions/start-with-buy-in [post]
func (h *SessionHandler) StartSessionWithBuyIn(w http.ResponseWriter, r *http.Request) {
	h.startSession(w, r, false, true)
}

// offlineStartSessionWithBuyIn requires a durable client ID and an authenticated expected account.
// @Summary Replay an offline session creation with a standard buy-in
// @Description Requires client_id and default_buy_in_chips. Exact replays acknowledge the same creation.
// @Tags sessions
// @Accept json
// @Produce json
// @Param X-Poker-Account header string true "Expected account"
// @Param request body StartSessionWithBuyInRequest true "offline session with buy-in"
// @Success 200 {object} StartSessionWithBuyInResponse
// @Failure 400 {object} ErrorResponse
// @Failure 401 {object} ErrorResponse
// @Failure 409 {object} ErrorResponse
// @Router /offline/v1/sessions/start-with-buy-in [post]
func (h *SessionHandler) offlineStartSessionWithBuyIn(w http.ResponseWriter, r *http.Request) {
	h.startSession(w, r, true, true)
}

func (h *SessionHandler) startSession(w http.ResponseWriter, r *http.Request, requireClientID, requireBuyIn bool) {
	defer r.Body.Close()
	principal, ok := h.access.requireAuthenticated(w, r)
	if !ok {
		return
	}

	var req StartSessionRequest

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, r, http.StatusBadRequest, "bad_request", nil)
		return
	}

	if requireClientID && req.ClientID == "" {
		writeErr(w, r, http.StatusBadRequest, "client_id_required", nil)
		return
	}
	if requireBuyIn && req.DefaultBuyInChips == nil {
		writeErr(w, r, http.StatusBadRequest, "default_buy_in_chips_required", nil)
		return
	}
	cmd := command.StartSessionCommand{
		OccurredAt:        replayOccurredAt(r, req.OccurredAt),
		ClientID:          req.ClientID,
		ChipRate:          req.ChipRate,
		BigBlind:          req.BigBlind,
		DefaultBuyInChips: req.DefaultBuyInChips,
		Currency:          entity.Currency(req.Currency),
	}
	if principal != nil {
		cmd.UserID = principal.UserID
	}
	id, err := h.startSessionUC.Execute(r.Context(), cmd)

	if err != nil {
		writeError(w, r, err)
		return
	}

	if requireBuyIn {
		// Creation and exact receipt replays are committed before replying.
		writeJSON(w, http.StatusOK, StartSessionWithBuyInResponse{SessionID: id, DefaultBuyInChips: *req.DefaultBuyInChips})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session_id": id,
	})
}
