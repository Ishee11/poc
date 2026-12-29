package http

import (
	"net/http"
	"strconv"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase"
)

// GetSessionOperations godoc
// @Summary Get session operations
// @Description List operations for session
// @Tags operations
// @Accept json
// @Produce json
// @Param session_id query string true "Session ID"
// @Param limit query int false "Limit"
// @Param offset query int false "Offset"
// @Success 200 {array} usecase.OperationDTO
// @Failure 400 {object} ErrorResponse
// @Failure 404 {object} ErrorResponse
// @Router /operations [get]
func (h *SessionHandler) GetSessionOperations(w http.ResponseWriter, r *http.Request) {
	sessionID := r.URL.Query().Get("session_id")
	if sessionID == "" {
		writeErr(w, r, http.StatusBadRequest, "session_id_required", nil)
		return
	}
	if !h.access.requireView(w, r, entity.SessionID(sessionID)) {
		return
	}

	limit, err := strconv.Atoi(r.URL.Query().Get("limit"))
	if err != nil {
		limit = 0
	}

	offset, err := strconv.Atoi(r.URL.Query().Get("offset"))
	if err != nil {
		offset = 0
	}

	res, err := h.getSessionOpsUC.Execute(r.Context(), usecase.GetSessionOperationsQuery{
		SessionID: entity.SessionID(sessionID),
		Limit:     limit,
		Offset:    offset,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}

	writeJSON(w, http.StatusOK, res)
}

// GetSessionHistory is the full, explicitly paginated read-only operation
// history. /sessions/operations retains its original array contract.
func (h *SessionHandler) GetSessionHistory(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	sessionID := entity.SessionID(query.Get("session_id"))
	if sessionID == "" {
		writeErr(w, r, http.StatusBadRequest, "session_id_required", nil)
		return
	}
	if !h.access.requireView(w, r, sessionID) {
		return
	}
	limit, offset := 50, 0
	var err error
	if raw := query.Get("limit"); raw != "" {
		limit, err = strconv.Atoi(raw)
		if err != nil {
			writeError(w, r, entity.ErrInvalidHistoryPagination)
			return
		}
	}
	if raw := query.Get("offset"); raw != "" {
		offset, err = strconv.Atoi(raw)
		if err != nil {
			writeError(w, r, entity.ErrInvalidHistoryPagination)
			return
		}
	}
	out, err := h.getSessionOpsUC.ExecuteHistory(r.Context(), usecase.GetSessionOperationsQuery{
		SessionID: sessionID, Limit: limit, Offset: offset,
	}, query.Get("revision"))
	if err != nil {
		writeError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, out)
}
