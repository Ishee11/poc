package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/entity/valueobject"
	"github.com/ishee11/poc/internal/usecase"
)

type SessionRepository struct{}

func NewSessionRepository() *SessionRepository {
	return &SessionRepository{}
}

// --- Reader ---

func (r *SessionRepository) FindByID(
	tx usecase.Tx,
	sessionID entity.SessionID,
) (*entity.Session, error) {

	ctx := context.Background()

	row := tx.QueryRow(ctx, `
		SELECT id, chip_rate, big_blind, default_buy_in_chips, currency, status, created_at, finished_at, expenses_closed, total_buy_in, total_cash_out,
            started_occurred_at, CASE WHEN status='finished' AND finished_at=finish_occurred_recorded_at THEN finished_occurred_at END
        FROM sessions
		WHERE id = $1
`, sessionID)

	var (
		id                                    string
		chipRate                              int64
		bigBlind                              int64
		defaultBuyInChips                     *int64
		currency                              entity.Currency
		status                                string
		createdAt                             time.Time
		finishedAt                            *time.Time
		expensesClosed                        bool
		totalBuyIn                            int64
		totalCashOut                          int64
		startedOccurredAt, finishedOccurredAt *time.Time
	)

	err := row.Scan(
		&id,
		&chipRate,
		&bigBlind, &defaultBuyInChips,
		&currency,
		&status,
		&createdAt,
		&finishedAt,
		&expensesClosed,
		&totalBuyIn,
		&totalCashOut,
		&startedOccurredAt, &finishedOccurredAt,
	)

	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, entity.ErrSessionNotFound
		}
		return nil, err
	}

	rate, err := valueobject.NewChipRate(chipRate)
	if err != nil {
		return nil, err
	}

	restored := entity.RestoreSession(
		entity.SessionID(id),
		rate,
		bigBlind,
		currency,
		entity.Status(status),
		createdAt,
		finishedAt,
		expensesClosed,
		totalBuyIn,
		totalCashOut,
	)
	restored.SetDefaultBuyInChips(defaultBuyInChips)
	restored.SetStartedOccurredAt(startedOccurredAt)
	restored.SetFinishedOccurredAt(finishedOccurredAt)
	return restored, nil
}

// --- Writer ---

func (r *SessionRepository) Save(
	tx usecase.Tx,
	session *entity.Session,
) error {

	ctx := context.Background()

	_, err := tx.Exec(ctx, `
		INSERT INTO sessions (
			id, chip_rate, big_blind, currency, status, created_at, finished_at, expenses_closed, total_buy_in, total_cash_out, started_occurred_at, finished_occurred_at, finish_occurred_recorded_at, default_buy_in_chips
		)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,$11,$12,$7,$13)
		ON CONFLICT (id) DO UPDATE SET
			status = EXCLUDED.status,
			finished_at = EXCLUDED.finished_at,
 finished_occurred_at = EXCLUDED.finished_occurred_at,
 finish_occurred_recorded_at = EXCLUDED.finish_occurred_recorded_at,
			expenses_closed = EXCLUDED.expenses_closed,
			total_buy_in = EXCLUDED.total_buy_in,
			total_cash_out = EXCLUDED.total_cash_out
	`,
		session.ID(),
		session.ChipRate().Value(),
		session.BigBlind(),
		session.Currency(),
		session.Status(),
		session.CreatedAt(),
		session.FinishedAt(),
		session.ExpensesClosed(),
		session.TotalBuyIn(),
		session.TotalCashOut(),
		session.StartedOccurredAt(), session.FinishedOccurredAt(), session.DefaultBuyInChips(),
	)

	return err
}

func (r *SessionRepository) FindByIDForUpdate(
	tx usecase.Tx,
	id entity.SessionID,
) (*entity.Session, error) {

	row := tx.QueryRow(
		context.Background(),
		`
		SELECT id, chip_rate, big_blind, default_buy_in_chips, currency, status, created_at, finished_at, expenses_closed, total_buy_in, total_cash_out,
            started_occurred_at, CASE WHEN status='finished' AND finished_at=finish_occurred_recorded_at THEN finished_occurred_at END
        FROM sessions
		WHERE id = $1
		FOR UPDATE
		`,
		id,
	)

	var (
		sessionID                             entity.SessionID
		chipRate                              int64
		bigBlind                              int64
		defaultBuyInChips                     *int64
		currency                              entity.Currency
		status                                entity.Status
		createdAt                             time.Time
		finishedAt                            *time.Time
		expensesClosed                        bool
		totalBuyIn                            int64
		totalCashOut                          int64
		startedOccurredAt, finishedOccurredAt *time.Time
	)

	err := row.Scan(
		&sessionID,
		&chipRate,
		&bigBlind, &defaultBuyInChips,
		&currency,
		&status,
		&createdAt,
		&finishedAt,
		&expensesClosed,
		&totalBuyIn,
		&totalCashOut,
		&startedOccurredAt, &finishedOccurredAt,
	)

	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, entity.ErrSessionNotFound
		}
		return nil, err
	}

	rate, err := valueobject.NewChipRate(chipRate)
	if err != nil {
		return nil, err
	}

	restored := entity.RestoreSession(
		sessionID,
		rate,
		bigBlind,
		currency,
		status,
		createdAt,
		finishedAt,
		expensesClosed,
		totalBuyIn,
		totalCashOut,
	)
	restored.SetDefaultBuyInChips(defaultBuyInChips)
	restored.SetStartedOccurredAt(startedOccurredAt)
	restored.SetFinishedOccurredAt(finishedOccurredAt)
	return restored, nil
}

// CreateOnly never upserts a client-selected session identity.
func (r *SessionRepository) CreateOnly(tx usecase.Tx, s *entity.Session) error {
	tag, err := tx.Exec(context.Background(), `
        INSERT INTO sessions (id, chip_rate, big_blind, currency, status, created_at, total_buy_in, total_cash_out, started_occurred_at, default_buy_in_chips)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING
    `, s.ID(), s.ChipRate().Value(), s.BigBlind(), s.Currency(), s.Status(), s.CreatedAt(), s.TotalBuyIn(), s.TotalCashOut(), s.StartedOccurredAt(), s.DefaultBuyInChips())
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return entity.ErrSessionAlreadyExists
	}
	return nil
}
