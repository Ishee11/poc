package usecase

import (
	"github.com/ishee11/poc/internal/entity"
	"time"
)

type SessionAggregates struct {
	TotalBuyIn   int64
	TotalCashOut int64
}

func NewSessionAggregates(totalBuyIn, totalCashOut int64) SessionAggregates {
	return SessionAggregates{
		TotalBuyIn:   totalBuyIn,
		TotalCashOut: totalCashOut,
	}
}

type PlayerAggregates struct {
	BuyIn   int64
	CashOut int64
}

type PlayerReader interface {
	ListBySession(tx Tx, sessionID entity.SessionID) ([]PlayerDTO, error)
}

type PlayerRepository interface {
	Create(tx Tx, player *entity.Player) error
	Exists(tx Tx, id entity.PlayerID) (bool, error)
	GetByID(tx Tx, id entity.PlayerID) (*entity.Player, error)
	List(tx Tx, limit int, offset int) ([]PlayerDTO, error)
}

type PlayerIDGenerator interface {
	New() entity.PlayerID
}

type OperationIDGenerator interface {
	New() entity.OperationID
}

type SessionIDGenerator interface {
	New() entity.SessionID
}

type BlindClockIDGenerator interface {
	New() entity.BlindClockID
}

type OperationWriter interface {
	Save(tx Tx, op *entity.Operation) error
}

type OperationReader interface {
	GetByID(tx Tx, id entity.OperationID) (*entity.Operation, error)
	GetByRequestID(tx Tx, requestID string) (*entity.Operation, error)
}

type OperationAggregateReader interface {
	GetSessionAggregates(tx Tx, sessionID entity.SessionID) (SessionAggregates, error)
}

type OperationPlayerStateReader interface {
	GetLastOperationType(tx Tx, sessionID entity.SessionID, playerID entity.PlayerID) (entity.OperationType, bool, error)
}

type OperationReversalChecker interface {
	ExistsReversal(tx Tx, targetID entity.OperationID) (bool, error)
}

type SessionReader interface {
	FindByID(tx Tx, sessionID entity.SessionID) (*entity.Session, error)
}

type SessionLocker interface {
	FindByIDForUpdate(tx Tx, sessionID entity.SessionID) (*entity.Session, error)
}

type SessionCreator interface {
	CreateOnly(tx Tx, session *entity.Session) error
}

type SessionWriter interface {
	Save(tx Tx, session *entity.Session) error
}

type SessionParticipantWriter interface {
	Add(tx Tx, sessionID entity.SessionID, playerID entity.PlayerID) error
}

type ProjectionRepository interface {
	// HistoryRevision returns the count and an opaque change token over the full operation set.
	// It must use the same transaction snapshot as ListBySession.
	HistoryRevision(tx Tx, sessionID entity.SessionID) (total int64, revision string, err error)

	GetSessionAggregates(tx Tx, sessionID entity.SessionID) (SessionAggregates, error)

	GetPlayerAggregates(tx Tx, sessionID entity.SessionID) (map[entity.PlayerID]PlayerAggregates, error)

	GetLastOperationType(tx Tx, sessionID entity.SessionID, playerID entity.PlayerID) (entity.OperationType, bool, error)

	ListBySession(
		tx Tx,
		sessionID entity.SessionID,
		limit int,
		offset int,
	) ([]*entity.Operation, error)
}

type SessionStatsFilter struct {
	Limit         int
	Offset        int
	Status        entity.Status
	From          *DateTimeRangeBound
	To            *DateTimeRangeBound
	ViewerUserID  *entity.AuthUserID
	ViewerIsAdmin bool
	GuestPlayerID entity.PlayerID
}

type PlayerStatsFilter struct {
	Limit         int
	From          *DateTimeRangeBound
	To            *DateTimeRangeBound
	ViewerUserID  *entity.AuthUserID
	ViewerIsAdmin bool
	GuestPlayerID entity.PlayerID
}

type SessionAccessFilter struct {
	ViewerUserID  *entity.AuthUserID
	ViewerIsAdmin bool
	GuestPlayerID entity.PlayerID
}

type DateTimeRangeBound struct {
	Value string
}

type PlayerSessionStat struct {
	StartedOccurredAt  *time.Time       `json:"started_occurred_at,omitempty"`
	FinishedOccurredAt *time.Time       `json:"finished_occurred_at,omitempty"`
	SessionID          entity.SessionID `json:"session_id"`
	Status             entity.Status    `json:"status"`
	ChipRate           int64            `json:"chip_rate"`
	BigBlind           int64            `json:"big_blind"`
	Currency           entity.Currency  `json:"currency"`
	SessionCreatedAt   string           `json:"session_created_at"`
	SessionFinishedAt  *string          `json:"session_finished_at,omitempty"`
	LastActivityAt     *string          `json:"last_activity_at"`
	BuyInChips         int64            `json:"buy_in_chips"`
	CashOutChips       int64            `json:"cash_out_chips"`
	ProfitChips        int64            `json:"profit_chips"`
	ProfitMoney        int64            `json:"profit_money"`
}

type StatsRepository interface {
	ListSessions(tx Tx, filter SessionStatsFilter) ([]SessionStat, error)
	ListPlayers(tx Tx, filter PlayerStatsFilter) ([]PlayerStat, error)
	GetPlayerOverall(tx Tx, playerID entity.PlayerID, filter PlayerStatsFilter) (*PlayerOverallStat, error)
	CountVisiblePlayerSessions(tx Tx, playerID entity.PlayerID, filter PlayerStatsFilter) (int64, error)
	ListPlayerSessions(tx Tx, playerID entity.PlayerID, filter PlayerStatsFilter) ([]PlayerSessionStat, error)
}

type SessionAccessRepository interface {
	CanViewSession(tx Tx, sessionID entity.SessionID, filter SessionAccessFilter) (bool, error)
	CanMutateSession(tx Tx, sessionID entity.SessionID, viewerUserID entity.AuthUserID, viewerIsAdmin bool) (bool, error)
}

type AdminRepository interface {
	RenamePlayer(tx Tx, playerID entity.PlayerID, name string) error
	UpdateSessionConfig(tx Tx, sessionID entity.SessionID, chipRate int64, bigBlind int64, currency entity.Currency) error
	DeletePlayer(tx Tx, playerID entity.PlayerID) error
	DeleteSession(tx Tx, sessionID entity.SessionID) error
	DeleteSessionFinish(tx Tx, sessionID entity.SessionID) error
}

type BlindClockRepository interface {
	FindLatest(tx Tx) (*entity.BlindClock, error)
	FindLatestForUpdate(tx Tx) (*entity.BlindClock, error)
	Save(tx Tx, clock *entity.BlindClock) error
}

type BlindClockPushRepository interface {
	UpsertSubscription(subscription entity.BlindClockPushSubscription) error
	DeleteSubscription(endpoint string) error
	GetSubscription(endpoint string) (*entity.BlindClockPushSubscription, error)
	ListSubscriptions() ([]entity.BlindClockPushSubscription, error)
	HasEvent(eventKey string) (bool, error)
	SaveEvent(event entity.BlindClockPushEvent) error
}
