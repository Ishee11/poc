package usecase

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strconv"

	"github.com/ishee11/poc/internal/entity"
)

// SessionLedger is a consistent read of the shared table, not a second write path.
type SessionLedger struct {
	Session    *GetSessionResponse `json:"session"`
	Players    []SessionPlayerDTO  `json:"players"`
	Operations []OperationDTO      `json:"operations"`
	Base       string              `json:"base,omitempty"`
}

type GetSessionLedgerUseCase struct {
	Session *GetSessionUseCase
	Players *GetSessionPlayersUseCase
	Ops     *GetSessionOperationsUseCase
}

const recentOperations = 50

func (uc GetSessionLedgerUseCase) Execute(ctx context.Context, id entity.SessionID, count int, base string) (*SessionLedger, error) {
	out := &SessionLedger{}
	err := uc.Session.txManager.RunInTx(ctx, func(tx Tx) error {
		var err error
		out.Session, err = uc.Session.execute(tx, GetSessionQuery{SessionID: id})
		if err != nil {
			return err
		}
		out.Players, err = uc.Players.execute(tx, GetSessionPlayersQuery{SessionID: id})
		if err != nil {
			return err
		}
		limit := recentOperations
		if count > 0 && count <= recentOperations && len(base) == sha256.Size*2 {
			limit += count
		}
		ops, err := uc.Ops.execute(tx, GetSessionOperationsQuery{SessionID: id, Limit: limit})
		if err != nil {
			return err
		}
		out.Operations, out.Base = ledgerOperationWindow(ops, count, base)
		if out.Players == nil {
			out.Players = []SessionPlayerDTO{}
		}
		return nil
	})
	return out, err
}

// Only append when the client's entire old window is present as a suffix.
// Otherwise return the usual authoritative page, including any deletions.
func ledgerOperationWindow(ops []OperationDTO, count int, base string) ([]OperationDTO, string) {
	if count > 0 && count <= recentOperations && count <= len(ops) && len(base) == sha256.Size*2 {
		for added := 0; added+count <= len(ops) && added <= recentOperations; added++ {
			if operationDigest(ops[added:added+count]) == base {
				return ops[:added], base
			}
		}
	}
	if ops == nil {
		return []OperationDTO{}, ""
	}
	return ops[:min(len(ops), recentOperations)], ""
}

func operationDigest(ops []OperationDTO) string {
	hash := sha256.New()
	for _, op := range ops {
		reference := ""
		if op.ReferenceID != nil {
			reference = string(*op.ReferenceID)
		}
		for _, field := range []string{string(op.ID), string(op.Type), string(op.PlayerID), strconv.FormatInt(op.Chips, 10), op.CreatedAt, reference} {
			hash.Write([]byte(field))
			hash.Write([]byte{0})
		}
	}
	return hex.EncodeToString(hash.Sum(nil))
}
