package command

import (
	"github.com/ishee11/poc/internal/entity"
	"time"
)

type ReverseOperationCommand struct {
	OccurredAt        *time.Time
	RequestID         string
	SessionID         entity.SessionID
	TargetOperationID entity.OperationID
}
