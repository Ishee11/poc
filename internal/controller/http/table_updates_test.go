package http

import (
	"github.com/ishee11/poc/internal/usecase"
	"testing"
)

func TestTableUpdatesIsolateTablesAndCoalesce(t *testing.T) {
	h := &Handler{Session: &SessionHandler{}}
	hub := h.EnableTableUpdates(usecase.GetSessionLedgerUseCase{})
	a, closeA := hub.Subscribe("table-a")
	defer closeA()
	b, closeB := hub.Subscribe("table-b")
	defer closeB()
	hub.Publish("table-a", TableUpdate{Kind: "ledger"})
	if got := <-a; got.Kind != "ledger" {
		t.Fatalf("want ledger, got %q", got)
	}
	select {
	case <-b:
		t.Fatal("event leaked to another table")
	default:
	}
	hub.Publish("table-a", TableUpdate{Kind: "full"})
	hub.Publish("table-a", TableUpdate{Kind: "ledger"})
	if got := <-a; got.Kind != "full" {
		t.Fatalf("coalescing lost a full refresh: %q", got)
	}
	hub.Publish("", TableUpdate{Kind: "full"})
	if (<-a).Kind != "full" || (<-b).Kind != "full" {
		t.Fatal("listener reconnect must notify both tables")
	}
	hub.Stop()
	hub.Stop()
	select {
	case <-hub.done:
	default:
		t.Fatal("shutdown must close open streams")
	}
}
