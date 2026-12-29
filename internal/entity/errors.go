package entity

import "errors"

var (
	ErrSessionNotActive      = errors.New("session not active")
	ErrSessionNotCreated     = errors.New("session not created")
	ErrSessionFinished       = errors.New("session finished")
	ErrNotEnoughChipsOnTable = errors.New("not enough chips on table")
	ErrInvalidChipAmount     = errors.New("invalid chip amount")

	ErrInvalidChips           = errors.New("chips must be greater than 0")
	ErrPlayerNotFound         = errors.New("player not found")
	ErrPlayerStillInGame      = errors.New("player still in game")
	ErrInsufficientTableChips = errors.New("not enough chips")

	ErrPlayersStillInGame       = errors.New("players still have chips in game")
	ErrInvalidPlayerID          = errors.New("invalid player id")
	ErrInvalidPlayerName        = errors.New("invalid player name")
	ErrSessionNotFinished       = errors.New("session is not finished")
	ErrUnbalancedSession        = errors.New("session money is not balanced")
	ErrSessionNotFound          = errors.New("session not found")
	ErrHistoryChanged           = errors.New("session operation history changed")
	ErrInvalidHistoryPagination = errors.New("invalid history pagination")
	ErrInvalidCurrency          = errors.New("invalid currency")
	ErrSessionAlreadyExists     = errors.New("session already exists")
	ErrSessionExpensesClosed    = errors.New("session expenses closed")
	ErrInvalidMoney             = errors.New("invalid money")

	ErrInvalidOperationType     = errors.New("invalid operation type")
	ErrInvalidReference         = errors.New("invalid reference")
	ErrOperationNotFound        = errors.New("operation not found")
	ErrOperationAlreadyReversed = errors.New("operation already reversed")

	ErrInvalidRequestID           = errors.New("invalid request id")
	ErrDuplicateRequest           = errors.New("duplicate request")
	ErrIdempotencyPayloadMismatch = errors.New("idempotency payload mismatch")

	ErrPlayerNotInGame  = errors.New("player not in game")
	ErrInvalidOperation = errors.New("invalid operation")
	ErrInvalidCashOut   = errors.New("invalid cash out")
	ErrTableNotSettled  = errors.New("table not settled")

	ErrSessionNotBalanced = errors.New("session not balanced")

	ErrBlindClockNotFound          = errors.New("blind clock not found")
	ErrBlindClockHasNoLevels       = errors.New("blind clock has no levels")
	ErrBlindClockAlreadyRunning    = errors.New("blind clock already running")
	ErrBlindClockNotRunning        = errors.New("blind clock not running")
	ErrBlindClockNotPaused         = errors.New("blind clock not paused")
	ErrBlindClockFinished          = errors.New("blind clock finished")
	ErrInvalidBlindClockLevel      = errors.New("invalid blind clock level")
	ErrBlindClockLevelsLocked      = errors.New("blind clock levels locked")
	ErrBlindClockLevelDeleteDenied = errors.New("blind clock level delete denied")

	ErrPushDisabled            = errors.New("push disabled")
	ErrInvalidPushSubscription = errors.New("invalid push subscription")
	ErrPushDeliveryFailed      = errors.New("push delivery failed")
)

func (e *SessionNotBalancedError) Is(target error) bool {
	return target == ErrSessionNotBalanced
}

type SessionNotBalancedError struct {
	RemainingChips int64
}

func (e *SessionNotBalancedError) Error() string {
	return "session not balanced"
}
