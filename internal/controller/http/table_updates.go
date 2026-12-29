package http

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase"
)

type TableUpdate struct {
	Kind        string `json:"kind"`
	OperationID string `json:"operation_id,omitempty"`
}

type TableUpdates struct {
	mu      sync.Mutex
	clients map[string]map[chan TableUpdate]struct{}
	total   int
	done    chan struct{}
	stop    sync.Once
}

func (h *Handler) EnableTableUpdates(ledger usecase.GetSessionLedgerUseCase) *TableUpdates {
	updates := &TableUpdates{clients: make(map[string]map[chan TableUpdate]struct{}), done: make(chan struct{})}
	h.Session.ledger = &ledger
	h.Session.updates = updates
	return updates
}

func (u *TableUpdates) Stop() { u.stop.Do(func() { close(u.done) }) }

func (u *TableUpdates) Subscribe(id string) (<-chan TableUpdate, func()) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.total >= 128 {
		return nil, func() {}
	}
	if u.clients[id] == nil {
		u.clients[id] = make(map[chan TableUpdate]struct{})
	}
	ch := make(chan TableUpdate, 1)
	u.clients[id][ch] = struct{}{}
	u.total++
	return ch, func() {
		u.mu.Lock()
		defer u.mu.Unlock()
		if _, ok := u.clients[id][ch]; !ok {
			return
		}
		delete(u.clients[id], ch)
		u.total--
		if len(u.clients[id]) == 0 {
			delete(u.clients, id)
		}
	}
}

// An empty id is a listener recovery: every connected table must reconcile.
func (u *TableUpdates) Publish(id string, update TableUpdate) {
	u.mu.Lock()
	defer u.mu.Unlock()
	deliver := func(clients map[chan TableUpdate]struct{}) {
		for ch := range clients {
			select {
			case ch <- update:
			default:
				select {
				case <-ch:
				default:
				}
				ch <- TableUpdate{Kind: "full"}
			}
		}
	}
	if id == "" {
		for _, clients := range u.clients {
			deliver(clients)
		}
	} else {
		deliver(u.clients[id])
	}
}

func (h *SessionHandler) GetLedger(w http.ResponseWriter, r *http.Request) {
	if h.ledger == nil {
		http.NotFound(w, r)
		return
	}
	id := entity.SessionID(r.URL.Query().Get("session_id"))
	if id == "" {
		writeErr(w, r, http.StatusBadRequest, "session_id_required", nil)
		return
	}
	if !h.access.requireView(w, r, id) {
		return
	}
	count, _ := strconv.Atoi(r.URL.Query().Get("count"))
	result, err := h.ledger.Execute(r.Context(), id, count, r.URL.Query().Get("base"))
	if err != nil {
		writeError(w, r, err)
		return
	}
	result.Session.CanMutate, err = h.access.canMutate(r, id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, result)
}

func (h *SessionHandler) WatchTable(w http.ResponseWriter, r *http.Request) {
	if h.updates == nil {
		http.NotFound(w, r)
		return
	}
	id := entity.SessionID(r.URL.Query().Get("session_id"))
	if id == "" {
		writeErr(w, r, http.StatusBadRequest, "session_id_required", nil)
		return
	}
	if !h.access.requireView(w, r, id) {
		return
	}

	changes, unsubscribe := h.updates.Subscribe(string(id))
	if changes == nil {
		writeErr(w, r, http.StatusServiceUnavailable, "stream_capacity", nil)
		return
	}
	defer unsubscribe()
	rc := http.NewResponseController(w)
	if err := rc.SetWriteDeadline(time.Now().Add(12 * time.Second)); err != nil {
		writeErr(w, r, http.StatusServiceUnavailable, "stream_unavailable", nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store, no-transform")
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	writeFrame := func(frame string) bool {
		if rc.SetWriteDeadline(time.Now().Add(12*time.Second)) != nil {
			return false
		}
		_, err := fmt.Fprint(w, frame)
		return err == nil && rc.Flush() == nil
	}
	if !writeFrame("retry: 3000\nevent: ready\ndata: {}\n\nevent: table\ndata: {\"kind\":\"ready\"}\n\n") {
		return
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	// Cycle streams periodically; a resumed client always reconciles a missed interval.
	lifetime := time.NewTimer(10 * time.Minute)
	defer lifetime.Stop()
	lastCheck := time.Now()
	authorized := func() bool {
		viewer, admin, err := h.access.viewer(r)
		return err == nil && h.access.service.RequireView(r.Context(), usecase.SessionAccessQuery{
			SessionID: id, ViewerUserID: viewer, ViewerIsAdmin: admin,
			GuestPlayerID: entity.PlayerID(r.URL.Query().Get("guest_player_id")),
		}) == nil
	}
	for {
		select {
		case <-h.updates.done:
			return
		case <-r.Context().Done():
			return
		case <-lifetime.C:
			return
		case <-ticker.C:
			if time.Since(lastCheck) >= 30*time.Second {
				if !authorized() {
					return
				}
				lastCheck = time.Now()
			}
			if !writeFrame("event: heartbeat\ndata: {}\n\n") {
				return
			}
		case update := <-changes:
			if !authorized() {
				return
			}
			lastCheck = time.Now()
			if update.Kind != "ledger" {
				update = TableUpdate{Kind: "full"}
			}
			payload, err := json.Marshal(update)
			if err != nil || !writeFrame("event: table\ndata: "+string(payload)+"\n\n") {
				return
			}
		}
	}
}
