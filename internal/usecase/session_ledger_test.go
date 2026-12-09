package usecase

import (
	"fmt"
	"testing"

	"github.com/ishee11/poc/internal/entity"
)

func TestLedgerOperationWindow(t *testing.T) {
	ops := make([]OperationDTO, 100)
	for i := range ops {
		ops[i] = OperationDTO{ID: entity.OperationID(fmt.Sprintf("op-%d", i)), Type: entity.OperationBuyIn, PlayerID: "player", Chips: 100, CreatedAt: "2026-12-09T01:00:00Z"}
	}
	base := operationDigest(ops[2:52])
	delta, echoed := ledgerOperationWindow(ops, 50, base)
	if echoed != base || len(delta) != 2 || delta[0].ID != "op-0" {
		t.Fatalf("want two new rows, got %d %q", len(delta), echoed)
	}
	withNoChanges, echoed := ledgerOperationWindow(ops, 50, operationDigest(ops[:50]))
	if echoed == "" || len(withNoChanges) != 0 {
		t.Fatalf("unchanged page returned %d rows", len(withNoChanges))
	}

	// Same ID but a changed payload must not be hidden by an append response.
	ops[3].Chips = 999
	full, echoed := ledgerOperationWindow(ops, 50, base)
	if echoed != "" || len(full) != 50 || full[3].Chips != 999 {
		t.Fatalf("changed old row must return a full window: %d %q", len(full), echoed)
	}
}
