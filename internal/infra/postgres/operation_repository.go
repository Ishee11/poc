package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase"
)

type OperationRepository struct{}

func NewOperationRepository() *OperationRepository {
	return &OperationRepository{}
}

// --- Save ---

func (r *OperationRepository) Save(
	tx usecase.Tx,
	op *entity.Operation,
) error {

	ctx := context.Background()

	cmdTag, err := tx.Exec(ctx, `
		INSERT INTO operations (
			id,
			request_id,
			session_id,
			player_id,
			type,
			chips,
			reference_id,
			created_at, occurred_at
		)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
		ON CONFLICT (request_id) DO NOTHING
	`,
		op.ID(),
		op.RequestID(),
		op.SessionID(),
		op.PlayerID(),
		op.Type(),
		op.Chips(),
		op.ReferenceID(),
		op.CreatedAt(),
		op.OccurredAt(),
	)

	if err != nil {
		return err
	}

	// если строка не вставилась → это duplicate request
	if cmdTag.RowsAffected() == 0 {
		return entity.ErrDuplicateRequest
	}

	return nil
}

// --- GetByRequestID ---

func (r *OperationRepository) GetByRequestID(
	tx usecase.Tx,
	requestID string,
) (*entity.Operation, error) {

	ctx := context.Background()

	row := tx.QueryRow(ctx, `
		SELECT id, session_id, type, player_id, chips, created_at, reference_id, request_id, occurred_at
		FROM operations
		WHERE request_id = $1
	`, requestID)

	return scanOperation(row)
}

// --- GetByID ---

func (r *OperationRepository) GetByID(
	tx usecase.Tx,
	id entity.OperationID,
) (*entity.Operation, error) {

	ctx := context.Background()

	row := tx.QueryRow(ctx, `
		SELECT id, session_id, type, player_id, chips, created_at, reference_id, request_id, occurred_at
		FROM operations
		WHERE id = $1
	`, id)

	return scanOperation(row)
}

// --- helper ---

func scanOperation(row pgx.Row) (*entity.Operation, error) {
	var (
		id          string
		sessionID   string
		opType      string
		playerID    string
		chips       int64
		createdAt   time.Time
		referenceID *string
		requestID   string
		occurredAt  *time.Time
	)

	err := row.Scan(
		&id,
		&sessionID,
		&opType,
		&playerID,
		&chips,
		&createdAt,
		&referenceID,
		&requestID, &occurredAt,
	)

	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, entity.ErrOperationNotFound
		}
		return nil, err
	}

	// обычная операция
	if opType != string(entity.OperationReversal) {
		op, err := entity.NewOperation(
			entity.OperationID(id),
			requestID,
			entity.SessionID(sessionID),
			entity.OperationType(opType),
			entity.PlayerID(playerID),
			chips,
			createdAt,
		)
		if err == nil {
			op.SetOccurredAt(occurredAt)
		}
		return op, err
	}

	// reversal
	if referenceID == nil {
		return nil, entity.ErrInvalidReference
	}

	op, err := entity.NewReversalOperation(
		entity.OperationID(id),
		requestID,
		entity.SessionID(sessionID),
		entity.PlayerID(playerID),
		chips,
		entity.OperationID(*referenceID),
		createdAt,
	)
	if err == nil {
		op.SetOccurredAt(occurredAt)
	}
	return op, err
}

// --- ExistsReversal ---

func (r *OperationRepository) ExistsReversal(
	tx usecase.Tx,
	targetID entity.OperationID,
) (bool, error) {

	ctx := context.Background()

	var exists bool

	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM operations
			WHERE reference_id = $1
			  AND type = 'reversal'
		)
	`, targetID).Scan(&exists)

	if err != nil {
		return false, err
	}

	return exists, nil
}
