package http

import (
	"encoding/json"
	"net/http"

	"github.com/ishee11/poc/internal/usecase/command"
)

// CreatePlayer godoc
// @Summary Create player
// @Description Creates a new player
// @Tags players
// @Accept json
// @Produce json
// @Param request body CreatePlayerRequest true "Create player request"
// @Success 200 {object} CreatePlayerResponse
// @Failure 400 {object} ErrorResponse
// @Failure 401 {object} ErrorResponse
// @Failure 409 {object} ErrorResponse
// @Router /players [post]
func (h *PlayerHandler) CreatePlayer(w http.ResponseWriter, r *http.Request) {
	h.createPlayer(w, r, false)
}

func (h *PlayerHandler) offlineCreatePlayer(w http.ResponseWriter, r *http.Request) {
	h.createPlayer(w, r, true)
}

func (h *PlayerHandler) createPlayer(w http.ResponseWriter, r *http.Request, requireClientID bool) {
	defer r.Body.Close()
	principal, ok := h.access.requireAuthenticated(w, r)
	if !ok {
		return
	}

	var req CreatePlayerRequest

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, r, http.StatusBadRequest, "bad_request", nil)
		return
	}

	if requireClientID && req.ClientID == "" {
		writeErr(w, r, http.StatusBadRequest, "client_id_required", nil)
		return
	}
	// базовая валидация
	if req.RequestID == "" || req.Name == "" {
		writeErr(w, r, http.StatusBadRequest, "invalid_request", nil)
		return
	}

	cmd := command.CreatePlayerCommand{
		ClientID:  req.ClientID,
		RequestID: req.RequestID,
		Name:      req.Name,
	}
	if principal != nil {
		cmd.UserID = string(principal.UserID)
	}
	id, err := h.createPlayerUC.Execute(r.Context(), cmd)
	if err != nil {
		writeError(w, r, err)
		return
	}

	writeJSON(w, http.StatusOK, CreatePlayerResponse{
		PlayerID: id,
	})
}
