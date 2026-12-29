package command

import (
	"github.com/ishee11/poc/internal/entity"
	"time"
)

type StartSessionCommand struct {
	OccurredAt        *time.Time
	UserID            entity.AuthUserID
	ClientID          string
	ChipRate          int64
	BigBlind          int64
	DefaultBuyInChips *int64
	Currency          entity.Currency
}

type FinishSessionCommand struct {
	OccurredAt *time.Time
	RequestID  string
	SessionID  entity.SessionID
}
