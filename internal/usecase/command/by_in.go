package command

import (
	"github.com/ishee11/poc/internal/entity"
	"time"
)

type BuyInCommand struct {
	OccurredAt *time.Time
	RequestID  string
	SessionID  entity.SessionID
	PlayerID   entity.PlayerID
	Chips      int64
}
