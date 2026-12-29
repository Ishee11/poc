package usecase

import (
	"context"
	"time"

	"github.com/ishee11/poc/internal/entity"
)

type GetSessionOperationsUseCase struct {
	sessionReader SessionReader
	projection    ProjectionRepository
	txManager     TxManager
}

func NewGetSessionOperationsUseCase(
	sessionReader SessionReader,
	projection ProjectionRepository,
	txManager TxManager,
) *GetSessionOperationsUseCase {
	return &GetSessionOperationsUseCase{
		sessionReader: sessionReader,
		projection:    projection,
		txManager:     txManager,
	}
}

func (uc *GetSessionOperationsUseCase) Execute(ctx context.Context,
	q GetSessionOperationsQuery,
) ([]OperationDTO, error) {

	var result []OperationDTO

	err := uc.txManager.RunInTx(ctx, func(tx Tx) error {
		var err error
		result, err = uc.execute(tx, q)
		return err
	})

	if err != nil {
		return nil, err
	}

	return result, nil
}

func (uc *GetSessionOperationsUseCase) execute(
	tx Tx,
	q GetSessionOperationsQuery,
) ([]OperationDTO, error) {

	// 1. проверка session (опционально)
	if _, err := uc.sessionReader.FindByID(tx, q.SessionID); err != nil {
		return nil, err
	}

	// 2. нормализация
	limit := q.Limit
	if limit <= 0 || limit > 100 {
		limit = 50
	}

	offset := q.Offset
	if offset < 0 {
		offset = 0
	}

	// 3. читаем операции
	ops, err := uc.projection.ListBySession(tx, q.SessionID, limit, offset)
	if err != nil {
		return nil, err
	}

	return operationDTOs(ops), nil
}

func operationDTOs(ops []*entity.Operation) []OperationDTO {
	result := make([]OperationDTO, 0, len(ops))
	for _, op := range ops {
		var referenceID *entity.OperationID
		if op.ReferenceID() != nil {
			ref := *op.ReferenceID()
			referenceID = &ref
		}

		result = append(result, OperationDTO{
			OccurredAt:  op.OccurredAt(),
			ID:          op.ID(),
			Type:        op.Type(),
			PlayerID:    op.PlayerID(),
			Chips:       op.Chips(),
			CreatedAt:   op.CreatedAt().Format(time.RFC3339),
			ReferenceID: referenceID,
		})
	}

	return result
}

// A page's count, contents, and revision are from a single repeatable-read
// snapshot. A subsequent page must identify that same revision, otherwise
// reject rather than silently splice together different ledger versions.
type SessionHistoryPage struct {
	Operations []OperationDTO `json:"operations"`
	Total      int64          `json:"total"`
	HasMore    bool           `json:"has_more"`
	Revision   string         `json:"revision"`
}

func (uc *GetSessionOperationsUseCase) ExecuteHistory(ctx context.Context, q GetSessionOperationsQuery, revision string) (*SessionHistoryPage, error) {
	if q.Limit < 1 || q.Limit > 100 || q.Offset < 0 || len(revision) > 96 || (q.Offset > 0 && revision == "") {
		return nil, entity.ErrInvalidHistoryPagination
	}
	result := &SessionHistoryPage{Operations: make([]OperationDTO, 0)}
	err := uc.txManager.RunInTx(ctx, func(tx Tx) error {
		if _, err := uc.sessionReader.FindByID(tx, q.SessionID); err != nil {
			return err
		}
		total, current, err := uc.projection.HistoryRevision(tx, q.SessionID)
		if err != nil {
			return err
		}
		if revision != "" && revision != current {
			return entity.ErrHistoryChanged
		}
		result.Total = total
		result.Revision = current
		if int64(q.Offset) >= total {
			return nil
		}
		ops, err := uc.projection.ListBySession(tx, q.SessionID, q.Limit, q.Offset)
		if err != nil {
			return err
		}
		result.Operations = operationDTOs(ops)
		result.HasMore = int64(q.Offset)+int64(len(ops)) < total
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}
