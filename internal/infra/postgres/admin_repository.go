package postgres

import (
	"context"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase"
)

type AdminRepository struct{}

func NewAdminRepository() *AdminRepository {
	return &AdminRepository{}
}

func (r *AdminRepository) RenamePlayer(tx usecase.Tx, playerID entity.PlayerID, name string) error {
	tag, err := tx.Exec(context.Background(), `
		UPDATE players
		SET name = $2
		WHERE id = $1
	`, playerID, name)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return entity.ErrPlayerNotFound
	}

	return nil
}

func (r *AdminRepository) UpdateSessionConfig(tx usecase.Tx, sessionID entity.SessionID, chipRate int64, bigBlind int64, currency entity.Currency) error {
	tag, err := tx.Exec(context.Background(), `
		UPDATE sessions
		SET chip_rate = $2,
			big_blind = $3,
			currency = COALESCE(NULLIF($4::text,''),currency)
		WHERE id = $1
	`, sessionID, chipRate, bigBlind, currency)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return entity.ErrSessionNotFound
	}

	return nil
}

func (r *AdminRepository) DeletePlayer(tx usecase.Tx, playerID entity.PlayerID) error {
	ctx := context.Background()

	rows, err := tx.Query(ctx, `
		SELECT DISTINCT session_id
		FROM operations
		WHERE player_id = $1
	`, playerID)
	if err != nil {
		return err
	}

	sessionIDs := make([]entity.SessionID, 0)
	for rows.Next() {
		var sessionID entity.SessionID
		if err := rows.Scan(&sessionID); err != nil {
			rows.Close()
			return err
		}
		sessionIDs = append(sessionIDs, sessionID)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	cmd, err := tx.Exec(ctx, `
		DELETE FROM operations
		WHERE reference_id IN (
			SELECT id
			FROM operations
			WHERE player_id = $1
		)
	`, playerID)
	if err != nil {
		return err
	}
	_ = cmd

	if _, err := tx.Exec(ctx, `DELETE FROM operations WHERE player_id = $1`, playerID); err != nil {
		return err
	}

	if _, err := tx.Exec(ctx, `
		DELETE FROM session_expenses
		WHERE id IN (
			SELECT expense_id FROM session_expense_participants WHERE player_id = $1
			UNION
			SELECT expense_id FROM session_expense_payments WHERE player_id = $1
		)
	`, playerID); err != nil {
		return err
	}

	if _, err := tx.Exec(ctx, `
		DELETE FROM settlement_transfers
		WHERE from_player_id = $1 OR to_player_id = $1
	`, playerID); err != nil {
		return err
	}

	tag, err := tx.Exec(ctx, `DELETE FROM players WHERE id = $1`, playerID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return entity.ErrPlayerNotFound
	}

	for _, sessionID := range sessionIDs {
		if err := recalculateSessionTotals(ctx, tx, sessionID); err != nil {
			return err
		}
	}

	return nil
}

func (r *AdminRepository) DeleteSession(tx usecase.Tx, sessionID entity.SessionID) error {
	ctx := context.Background()

	if _, err := tx.Exec(ctx, `DELETE FROM operations WHERE session_id = $1`, sessionID); err != nil {
		return err
	}

	tag, err := tx.Exec(ctx, `DELETE FROM sessions WHERE id = $1`, sessionID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return entity.ErrSessionNotFound
	}

	return nil
}

func (r *AdminRepository) DeleteSessionFinish(tx usecase.Tx, sessionID entity.SessionID) error {
	ctx := context.Background()

	tag, err := tx.Exec(ctx, `
		UPDATE sessions
		SET status = 'active',
			finished_at = NULL,
 finished_occurred_at=NULL, finish_occurred_recorded_at=NULL
		WHERE id = $1
		  AND status = 'finished'
	`, sessionID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return entity.ErrSessionNotFound
	}

	if _, err := tx.Exec(ctx, `
		DELETE FROM outbox_events
		WHERE id = $1
		  AND event_type = 'session.finished'
		  AND aggregate_type = 'session'
		  AND aggregate_id = $2
	`, usecase.OutboxEventSessionFinished+":"+string(sessionID), sessionID); err != nil {
		return err
	}

	return nil
}

func recalculateSessionTotals(ctx context.Context, tx usecase.Tx, sessionID entity.SessionID) error {
	_, err := tx.Exec(ctx, `
		WITH totals AS (
			SELECT
				COALESCE(SUM(
					CASE
						WHEN o.type = 'buy_in' THEN o.chips
						WHEN o.type = 'reversal' AND ref.type = 'buy_in' THEN -o.chips
						ELSE 0
					END
				), 0) AS total_buy_in,
				COALESCE(SUM(
					CASE
						WHEN o.type = 'cash_out' THEN o.chips
						WHEN o.type = 'reversal' AND ref.type = 'cash_out' THEN -o.chips
						ELSE 0
					END
				), 0) AS total_cash_out
			FROM operations o
			LEFT JOIN operations ref ON o.reference_id = ref.id
			WHERE o.session_id = $1
		)
		UPDATE sessions
		SET
			total_buy_in = totals.total_buy_in,
			total_cash_out = totals.total_cash_out
		FROM totals
		WHERE sessions.id = $1
	`, sessionID)
	return err
}
