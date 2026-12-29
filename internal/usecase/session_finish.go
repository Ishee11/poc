package usecase

import (
	"context"
	"errors"
	"time"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase/command"
)

type FinishSessionUseCase struct {
	projection      ProjectionRepository
	sessionLocker   SessionLocker
	sessionWriter   SessionWriter
	txManager       TxManager
	idempotencyRepo IdempotencyRepository
	outboxWriter    FinishEventStore
}

func NewFinishSessionUseCase(
	projection ProjectionRepository,
	sessionLocker SessionLocker,
	sessionWriter SessionWriter,
	txManager TxManager,
	idempotencyRepo IdempotencyRepository,
	outboxWriter FinishEventStore,
) *FinishSessionUseCase {
	return &FinishSessionUseCase{
		projection:      projection,
		sessionLocker:   sessionLocker,
		sessionWriter:   sessionWriter,
		txManager:       txManager,
		idempotencyRepo: idempotencyRepo,
		outboxWriter:    outboxWriter,
	}
}

func (uc *FinishSessionUseCase) Execute(ctx context.Context, cmd command.FinishSessionCommand) error {
	return uc.txManager.RunInTx(ctx, func(tx Tx) error {
		if cmd.RequestID == "" {
			return entity.ErrInvalidRequestID
		}
		if err := uc.idempotencyRepo.Save(tx, cmd.RequestID); err != nil {
			if !errors.Is(err, entity.ErrDuplicateRequest) {
				return err
			}
			// A duplicate key alone cannot prove this session was (and still is)
			// closed by this particular request. Reopening deletes its event.
			ok, err := uc.outboxWriter.MatchesFinishedSession(tx, cmd.SessionID, cmd.RequestID)
			if err != nil {
				return err
			}
			if !ok {
				return entity.ErrIdempotencyPayloadMismatch
			}
			session, err := uc.sessionLocker.FindByIDForUpdate(tx, cmd.SessionID)
			if err != nil {
				return err
			}
			if !compatibleOccurredAt(session.FinishedOccurredAt(), cmd.OccurredAt) {
				return entity.ErrIdempotencyPayloadMismatch
			}
			return nil
		}
		return uc.execute(tx, cmd)
	})
}

func (uc *FinishSessionUseCase) execute(tx Tx, cmd command.FinishSessionCommand) error {
	session, err := uc.sessionLocker.FindByIDForUpdate(tx, cmd.SessionID)
	if err != nil {
		return err
	}

	if session.Status() == entity.StatusFinished {
		return entity.ErrSessionFinished
	}

	if session.Status() != entity.StatusActive {
		return entity.ErrSessionNotActive
	}

	aggr, err := uc.projection.GetSessionAggregates(tx, cmd.SessionID)
	if err != nil {
		return err
	}

	if aggr.TotalBuyIn != aggr.TotalCashOut {
		return &entity.SessionNotBalancedError{
			RemainingChips: aggr.TotalBuyIn - aggr.TotalCashOut,
		}
	}

	finishedAt := time.Now()
	occurred := acceptedOccurredAt(cmd.OccurredAt, finishedAt)
	// Do not paint a negative game duration if the device clock changed.
	if start := session.StartedOccurredAt(); start != nil && occurred != nil && occurred.Before(*start) {
		occurred = nil
	}
	if err := session.Finish(finishedAt); err != nil {
		return err
	}

	session.SetFinishedOccurredAt(occurred)
	if err := uc.sessionWriter.Save(tx, session); err != nil {
		return err
	}

	event, err := NewSessionFinishedOutboxEvent(cmd.RequestID, session.ID(), finishedAt)
	if err != nil {
		return err
	}

	return uc.outboxWriter.Save(tx, event)
}
