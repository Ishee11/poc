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
	h.startSession(w, r, false)
}

func (h *SessionHandler) offlineStartSession(w http.ResponseWriter, r *http.Request) {
	h.startSession(w, r, true)
}

func (h *SessionHandler) startSession(w http.ResponseWriter, r *http.Request, requireClientID bool) {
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
	cmd := command.StartSessionCommand{
		OccurredAt: replayOccurredAt(r, req.OccurredAt),
		ClientID:   req.ClientID,
		ChipRate:   req.ChipRate,
		BigBlind:   req.BigBlind,
		Currency:   entity.Currency(req.Currency),
	}
	if principal != nil {
		cmd.UserID = principal.UserID
	}
	id, err := h.startSessionUC.Execute(r.Context(), cmd)

	if err != nil {
		writeError(w, r, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"session_id": id,
	})
}
