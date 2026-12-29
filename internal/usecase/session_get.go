package usecase

import (
	"context"
	"time"

	"github.com/ishee11/poc/internal/entity"
)

type GetSessionResponse struct {
	StartedOccurredAt  *time.Time       `json:"started_occurred_at,omitempty"`
	FinishedOccurredAt *time.Time       `json:"finished_occurred_at,omitempty"`
	SessionID          entity.SessionID `json:"session_id"`
	Status             entity.Status    `json:"status"`
	ChipRate           int64            `json:"chip_rate"`
	BigBlind           int64            `json:"big_blind"`
	DefaultBuyInChips  *int64           `json:"default_buy_in_chips,omitempty" minimum:"1" maximum:"9007199254740991"`
	Currency           entity.Currency  `json:"currency"`
	CreatedAt          string           `json:"created_at"`
	FinishedAt         *string          `json:"finished_at,omitempty"`
	ExpensesClosed     bool             `json:"expenses_closed"`
	TotalBuyIn         int64            `json:"total_buy_in"`
	TotalCashOut       int64            `json:"total_cash_out"`
	TotalChips         int64            `json:"total_chips"`
	CanMutate          bool             `json:"can_mutate"`
}

type GetSessionUseCase struct {
	sessionReader SessionReader
	projection    ProjectionRepository
	txManager     TxManager
}

func NewGetSessionUseCase(
	sessionReader SessionReader,
	projection ProjectionRepository,
	txManager TxManager,
) *GetSessionUseCase {
	return &GetSessionUseCase{
		sessionReader: sessionReader,
		projection:    projection,
		txManager:     txManager,
	}
}

func (uc *GetSessionUseCase) Execute(ctx context.Context, q GetSessionQuery) (*GetSessionResponse, error) {
	var result *GetSessionResponse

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

func (uc *GetSessionUseCase) execute(tx Tx, q GetSessionQuery) (*GetSessionResponse, error) {
	session, err := uc.sessionReader.FindByID(tx, q.SessionID)
	if err != nil {
		return nil, err
	}
	if session == nil {
		return nil, entity.ErrSessionNotFound
	}

	var finishedAt *string
	if session.FinishedAt() != nil {
		formatted := session.FinishedAt().Format(time.RFC3339)
		finishedAt = &formatted
	}

	return &GetSessionResponse{
		StartedOccurredAt:  session.StartedOccurredAt(),
		FinishedOccurredAt: session.FinishedOccurredAt(),
		SessionID:          session.ID(),
		Status:             session.Status(),
		ChipRate:           session.ChipRate().Value(),
		BigBlind:           session.BigBlind(),
		DefaultBuyInChips:  session.DefaultBuyInChips(),
		Currency:           session.Currency(),
		CreatedAt:          session.CreatedAt().Format(time.RFC3339),
		FinishedAt:         finishedAt,
		ExpensesClosed:     session.ExpensesClosed(),
		TotalBuyIn:         session.TotalBuyIn(),
		TotalCashOut:       session.TotalCashOut(),
		TotalChips:         session.TotalChips(),
	}, nil
}
