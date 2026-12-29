package entity

import (
	"time"

	"github.com/ishee11/poc/internal/entity/valueobject"
)

type Status string
type SessionID string
type Currency string

const (
	StatusActive   Status   = "active"
	StatusFinished Status   = "finished"
	CurrencyRUB    Currency = "RUB"
	CurrencyUSD    Currency = "USD"
)

type Session struct {
	id                                    SessionID
	chipRate                              valueobject.ChipRate
	bigBlind                              int64
	defaultBuyInChips                     *int64
	currency                              Currency
	status                                Status
	createdAt                             time.Time
	finishedAt                            *time.Time
	startedOccurredAt, finishedOccurredAt *time.Time
	expensesClosed                        bool

	// cached aggregates, derived from operations (source of truth)
	totalBuyInCache   int64
	totalCashOutCache int64
}

func NewSession(id SessionID, chipRate valueobject.ChipRate, bigBlind int64, currency Currency, createdAt time.Time) *Session {
	return &Session{
		id:                id,
		chipRate:          chipRate,
		bigBlind:          bigBlind,
		currency:          currency,
		status:            StatusActive,
		createdAt:         createdAt,
		totalBuyInCache:   0,
		totalCashOutCache: 0,
	}
}

func RestoreSession(
	id SessionID,
	chipRate valueobject.ChipRate,
	bigBlind int64,
	currency Currency,
	status Status,
	createdAt time.Time,
	finishedAt *time.Time,
	expensesClosed bool,
	totalBuyIn int64,
	totalCashOut int64,
) *Session {
	return &Session{
		id:                id,
		chipRate:          chipRate,
		bigBlind:          bigBlind,
		currency:          currency,
		status:            status,
		createdAt:         createdAt,
		finishedAt:        finishedAt,
		expensesClosed:    expensesClosed,
		totalBuyInCache:   totalBuyIn,
		totalCashOutCache: totalCashOut,
	}
}

func (s *Session) ID() SessionID                  { return s.id }
func (s *Session) ChipRate() valueobject.ChipRate { return s.chipRate }
func (s *Session) BigBlind() int64                { return s.bigBlind }

// DefaultBuyInChips is a suggestion recorded at creation, not a ledger entry.
func (s *Session) DefaultBuyInChips() *int64         { return s.defaultBuyInChips }
func (s *Session) SetDefaultBuyInChips(chips *int64) { s.defaultBuyInChips = chips }
func (s *Session) Currency() Currency                { return s.currency }
func (s *Session) Status() Status                    { return s.status }
func (s *Session) TotalBuyIn() int64                 { return s.totalBuyInCache }
func (s *Session) TotalCashOut() int64               { return s.totalCashOutCache }
func (s *Session) TotalChips() int64                 { return s.totalBuyInCache - s.totalCashOutCache }
func (s *Session) ExpensesClosed() bool              { return s.expensesClosed }

func (s *Session) BuyIn(chips int64) error {
	if s.status != StatusActive {
		return ErrSessionNotActive
	}

	if chips <= 0 {
		return ErrInvalidChips
	}

	s.totalBuyInCache += chips

	return nil
}

func (s *Session) CashOut(chips int64) error {
	if s.status != StatusActive {
		return ErrSessionNotActive
	}

	if chips <= 0 {
		return ErrInvalidChips
	}

	s.totalCashOutCache += chips

	return nil
}

func (s *Session) ReverseBuyIn(chips int64) error {
	if s.status != StatusActive {
		return ErrSessionNotActive
	}

	if chips <= 0 {
		return ErrInvalidChips
	}

	if chips > s.totalBuyInCache {
		return ErrInvalidOperation
	}

	s.totalBuyInCache -= chips

	return nil
}

func (s *Session) ReverseCashOut(chips int64) error {
	if s.status != StatusActive {
		return ErrSessionNotActive
	}

	if chips <= 0 {
		return ErrInvalidChips
	}

	if chips > s.totalCashOutCache {
		return ErrInvalidOperation
	}

	s.totalCashOutCache -= chips

	return nil
}

func (s *Session) Finish(finishedAt time.Time) error {
	if s.status != StatusActive {
		return ErrSessionNotActive
	}

	s.status = StatusFinished
	s.finishedAt = &finishedAt
	s.finishedOccurredAt = nil

	return nil
}

func (s *Session) CloseExpenses() {
	s.expensesClosed = true
}

func (s *Session) CreatedAt() time.Time {
	return s.createdAt
}

func (s *Session) FinishedAt() *time.Time {
	return s.finishedAt
}

func (s *Session) StartedOccurredAt() *time.Time      { return s.startedOccurredAt }
func (s *Session) FinishedOccurredAt() *time.Time     { return s.finishedOccurredAt }
func (s *Session) SetStartedOccurredAt(t *time.Time)  { s.startedOccurredAt = t }
func (s *Session) SetFinishedOccurredAt(t *time.Time) { s.finishedOccurredAt = t }
