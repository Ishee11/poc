package http

import (
	"time"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase"
)

type StartSessionRequest struct {
	OccurredAt        *time.Time `json:"occurred_at,omitempty"`
	ClientID          string     `json:"client_id,omitempty"`
	ChipRate          int64      `json:"chip_rate"`
	BigBlind          int64      `json:"big_blind"`
	DefaultBuyInChips *int64     `json:"default_buy_in_chips,omitempty" minimum:"1" maximum:"9007199254740991"`
	Currency          string     `json:"currency"`
}

// StartSessionWithBuyInRequest documents the stricter variant of the start API.
type StartSessionWithBuyInRequest struct {
	StartSessionRequest
	DefaultBuyInChips int64 `json:"default_buy_in_chips" binding:"required" minimum:"1" maximum:"9007199254740991"`
}

type StartSessionWithBuyInResponse struct {
	SessionID         entity.SessionID `json:"session_id"`
	DefaultBuyInChips int64            `json:"default_buy_in_chips"`
}

type FinishSessionRequest struct {
	OccurredAt *time.Time `json:"occurred_at,omitempty"`
	RequestID  string     `json:"request_id"`
	SessionID  string     `json:"session_id"`
}

type ErrorResponse struct {
	Error     string      `json:"error"`
	RequestID string      `json:"request_id,omitempty"`
	Details   interface{} `json:"details,omitempty"`
}

type ReverseOperationRequest struct {
	OccurredAt        *time.Time `json:"occurred_at,omitempty"`
	RequestID         string     `json:"request_id" example:"req-123"`
	TargetOperationID string     `json:"target_operation_id" example:"op-456"`
}

type BuyInRequest struct {
	OccurredAt *time.Time `json:"occurred_at,omitempty"`
	RequestID  string     `json:"request_id" example:"req-123"`
	SessionID  string     `json:"session_id" example:"session-1"`
	PlayerID   string     `json:"player_id" example:"player-1"`
	Chips      int64      `json:"chips" example:"1000"`
}

type CashOutRequest struct {
	OccurredAt *time.Time `json:"occurred_at,omitempty"`
	RequestID  string     `json:"request_id" example:"req-123"`
	SessionID  string     `json:"session_id" example:"session-1"`
	PlayerID   string     `json:"player_id" example:"player-1"`
	Chips      int64      `json:"chips" example:"500"`
}

type OperationAcknowledgement = usecase.OperationAcknowledgement

type CreateExpensePaymentRequest struct {
	PlayerID string `json:"player_id"`
	Amount   int64  `json:"amount"`
}

type CreateExpenseRequest struct {
	SessionID    string                        `json:"session_id"`
	Title        string                        `json:"title"`
	Amount       int64                         `json:"amount"`
	Participants []string                      `json:"participants"`
	Payments     []CreateExpensePaymentRequest `json:"payments"`
}

type CloseExpensesRequest struct {
	SessionID string `json:"session_id"`
}

type SettlementTransferRequest struct {
	ID     string `json:"id,omitempty"`
	From   string `json:"from"`
	To     string `json:"to"`
	Amount int64  `json:"amount"`
}

type SaveSettlementTransfersRequest struct {
	SessionID string                      `json:"session_id"`
	Transfers []SettlementTransferRequest `json:"transfers"`
}

type CreatePlayerRequest struct {
	ClientID  string `json:"client_id,omitempty"`
	RequestID string `json:"request_id" example:"req-123"`
	Name      string `json:"name" example:"Alice"`
}

type RenamePlayerRequest struct {
	Name string `json:"name" example:"Alice"`
}

type UpdateSessionConfigRequest struct {
	ChipRate int64   `json:"chip_rate"`
	BigBlind int64   `json:"big_blind"`
	Currency *string `json:"currency,omitempty"`
}

type CreatePlayerResponse struct {
	PlayerID entity.PlayerID `json:"player_id" example:"player-123"`
}

type LoginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

type RegisterRequest struct {
	Email    string                  `json:"email"`
	Password string                  `json:"password"`
	Player   usecase.PlayerSelection `json:"player"`
}

type AuthConfigResponse struct {
	OfflineTimestampVersion int    `json:"offline_timestamp_version,omitempty"`
	OfflineFirstVersion     int    `json:"offline_first_version,omitempty"`
	Enabled                 bool   `json:"enabled"`
	OpenRegistration        bool   `json:"open_registration"`
	TelegramEnabled         bool   `json:"telegram_enabled"`
	TelegramBotEnabled      bool   `json:"telegram_bot_enabled"`
	TelegramBotUsername     string `json:"telegram_bot_username,omitempty"`
}

type AuthUserResponse struct {
	ID    entity.AuthUserID `json:"id"`
	Email string            `json:"email"`
	Role  entity.AuthRole   `json:"role"`
}

type LoginResponse struct {
	User      AuthUserResponse `json:"user"`
	ExpiresAt string           `json:"expires_at"`
}

type MeResponse struct {
	User AuthUserResponse `json:"user"`
}

type AccountResponse struct {
	User               AuthUserResponse          `json:"user"`
	Player             *PlayerDTO                `json:"player"`
	OnboardingRequired bool                      `json:"onboarding_required"`
	Players            []PlayerDTO               `json:"players"`
	Identities         []usecase.AuthIdentityDTO `json:"identities"`
}

type PlayerDTO struct {
	ID   entity.PlayerID `json:"player_id"`
	Name string          `json:"name"`
}

type AccountPlayersResponse struct {
	Players []PlayerDTO `json:"players"`
}

type AvailablePlayerDTO struct {
	ID            entity.PlayerID `json:"player_id"`
	Name          string          `json:"name"`
	SessionsCount int64           `json:"sessions_count"`
	LastPlayedAt  *time.Time      `json:"last_played_at"`
}

type AvailablePlayersResponse struct {
	Players []AvailablePlayerDTO `json:"players"`
}

type LinkAccountPlayerRequest struct {
	PlayerID string `json:"player_id"`
}

type SelectAccountPlayerRequest struct {
	Mode     string `json:"mode"`
	PlayerID string `json:"player_id,omitempty"`
	Name     string `json:"name,omitempty"`
}

type AdminReplaceAccountPlayerRequest struct {
	PlayerID string `json:"player_id"`
}

type UpdateBlindClockLevelsRequest struct {
	Levels []BlindClockLevelRequest `json:"levels"`
}

type BlindClockLevelRequest struct {
	SmallBlind      int64 `json:"small_blind"`
	BigBlind        int64 `json:"big_blind"`
	DurationMinutes int64 `json:"duration_minutes"`
}

type PushSubscribeKeysRequest struct {
	Auth   string `json:"auth"`
	P256DH string `json:"p256dh"`
}

type PushSubscribeRequest struct {
	Endpoint        string                   `json:"endpoint"`
	Keys            PushSubscribeKeysRequest `json:"keys"`
	UserAgent       string                   `json:"user_agent"`
	NotifyWarning60 bool                     `json:"notify_warning_60"`
	NotifyWarning10 bool                     `json:"notify_warning_10"`
}

func (r PushSubscribeRequest) toInput() usecase.BlindClockPushSubscriptionInput {
	return usecase.BlindClockPushSubscriptionInput{
		Endpoint:        r.Endpoint,
		KeyAuth:         r.Keys.Auth,
		KeyP256DH:       r.Keys.P256DH,
		UserAgent:       r.UserAgent,
		NotifyWarning60: r.NotifyWarning60,
		NotifyWarning10: r.NotifyWarning10,
	}
}

type PushUnsubscribeRequest struct {
	Endpoint string `json:"endpoint"`
}
