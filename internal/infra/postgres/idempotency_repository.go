package postgres

import (
	"context"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase"
)

type IdempotencyRepository struct{}

func NewIdempotencyRepository() *IdempotencyRepository {
	return &IdempotencyRepository{}
}

func (r *IdempotencyRepository) Save(tx usecase.Tx, requestID string) error {

	ctx := context.Background()

	cmdTag, err := tx.Exec(ctx, `
		INSERT INTO idempotency_keys (request_id)
		VALUES ($1)
		ON CONFLICT (request_id) DO NOTHING
	`, requestID)

	if err != nil {
		return err
	}

	if cmdTag.RowsAffected() == 0 {
		return entity.ErrDuplicateRequest
	}

	return nil
}

func (r *IdempotencyRepository) ClaimCreation(tx usecase.Tx, receipt usecase.CreationReceipt) (bool, error) {
	ctx := context.Background()
	tag, err := tx.Exec(ctx, `
        INSERT INTO offline_creation_receipts (kind, client_id, owner_id, request_id, payload)
        VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING
    `, receipt.Kind, receipt.ClientID, receipt.OwnerID, receipt.RequestID, receipt.Payload)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() == 1 {
		return true, nil
	}
	var exact bool
	err = tx.QueryRow(ctx, `
        SELECT EXISTS (SELECT 1 FROM offline_creation_receipts
          WHERE kind=$1 AND client_id=$2 AND owner_id=$3 AND request_id=$4 AND payload=$5::jsonb)
    `, receipt.Kind, receipt.ClientID, receipt.OwnerID, receipt.RequestID, receipt.Payload).Scan(&exact)
	if err != nil {
		return false, err
	}
	if !exact {
		return false, entity.ErrIdempotencyPayloadMismatch
	}
	return false, nil
}
