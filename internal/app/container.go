package app

import (
	"net/http"
	"strings"
	"time"

	httpcontroller "github.com/ishee11/poc/internal/controller/http"
	infra "github.com/ishee11/poc/internal/infra"
	kafkainfra "github.com/ishee11/poc/internal/infra/kafka"
	postgres "github.com/ishee11/poc/internal/infra/postgres"
	usecase "github.com/ishee11/poc/internal/usecase"
)

type Container struct {
	TableUpdates *httpcontroller.TableUpdates
	Router       http.Handler
	PushNotifier *BlindClockPushNotifier
	OutboxRelay  *OutboxRelayRunner
}

// NewContainer — composition root
func NewContainer(db *DB, configs ...*Config) *Container {
	cfg := containerConfig(configs...)

	// ===== Repositories =====
	sessionRepo := postgres.NewSessionRepository()
	opRepo := postgres.NewOperationRepository()
	projectionRepo := postgres.NewProjectionRepository()
	expenseRepo := postgres.NewSessionExpenseRepository()
	settlementTransferRepo := postgres.NewSettlementTransferRepository()
	outboxRepo := postgres.NewOutboxRepository()
	idempotencyRepo := postgres.NewIdempotencyRepository()
	statsRepo := postgres.NewStatsRepository(db.Pool)
	playerRepo := postgres.NewPlayerRepository()
	adminRepo := postgres.NewAdminRepository()
	authRepo := postgres.NewAuthRepository()
	userPlayerLinkRepo := postgres.NewUserPlayerLinkRepository()
	sessionParticipantRepo := postgres.NewSessionParticipantRepository()
	blindClockRepo := postgres.NewBlindClockRepository()
	pushRepo := postgres.NewBlindClockPushRepository(db.Pool)

	// ===== TxManager =====
	txManager := postgres.NewTxManager(db.Pool)

	// ===== Generators =====
	opIDGen := &infra.UUIDOperationIDGenerator{}
	playerIDGen := &infra.UUIDPlayerIDGenerator{}
	sessionIDGen := &infra.UUIDSessionIDGenerator{}
	blindClockIDGen := &infra.UUIDBlindClockIDGenerator{}
	expenseIDGen := &infra.UUIDExpenseIDGenerator{}
	settlementTransferIDGen := &infra.UUIDSettlementTransferIDGenerator{}
	authSessionIDGen := infra.UUIDAuthSessionIDGenerator{}
	loginAttemptIDGen := infra.UUIDLoginAttemptIDGenerator{}
	blindClockPushSender := infra.NewBlindClockPushSender(
		cfg.Push.Subject,
		cfg.Push.PublicKey,
		cfg.Push.PrivateKey,
	)

	// ===== Helper =====
	helper := usecase.NewHelper(
		sessionRepo,
		sessionRepo,
		playerRepo,
		opRepo,
		opRepo,
		opIDGen,
		playerIDGen,
	)

	// ===== UseCases =====

	// write

	startSessionUC := usecase.NewStartSessionUseCase(
		sessionRepo,
		sessionRepo,
		sessionParticipantRepo,
		userPlayerLinkRepo,
		txManager,
		sessionIDGen,
		idempotencyRepo,
	)

	buyInUC := usecase.NewBuyInUseCase(
		helper,
		sessionRepo,
		txManager,
		idempotencyRepo,
		outboxRepo,
		sessionParticipantRepo,
	)

	cashOutUC := usecase.NewCashOutUseCase(
		helper,
		sessionRepo,
		projectionRepo,
		txManager,
		idempotencyRepo,
		outboxRepo,
	)

	finishSessionUC := usecase.NewFinishSessionUseCase(
		projectionRepo,
		sessionRepo,
		sessionRepo,
		txManager,
		idempotencyRepo,
		outboxRepo,
	)

	reverseOpUC := usecase.NewReverseOperationUseCase(
		opRepo,
		opRepo,
		opRepo,
		sessionRepo,
		txManager,
		opIDGen,
		idempotencyRepo,
		sessionRepo,
		outboxRepo,
	)

	sessionExpenseUC := usecase.NewSessionExpenseService(
		expenseRepo,
		sessionRepo,
		sessionRepo,
		txManager,
		expenseIDGen,
	)

	settlementTransferUC := usecase.NewSettlementTransferService(
		settlementTransferRepo,
		sessionRepo,
		txManager,
		settlementTransferIDGen,
	)

	createPlayerUC := usecase.NewCreatePlayerUseCase(
		helper,
		txManager,
		idempotencyRepo,
	)

	// read
	getSessionUC := usecase.NewGetSessionUseCase(
		sessionRepo,
		projectionRepo,
		txManager,
	)

	getSessionOpsUC := usecase.NewGetSessionOperationsUseCase(
		sessionRepo,
		projectionRepo,
		txManager,
	)

	getStatsSessionsUC := usecase.NewGetStatsSessionsUseCase(
		statsRepo,
		txManager,
	)

	getStatsPlayersUC := usecase.NewGetStatsPlayersUseCase(
		statsRepo,
		txManager,
	)

	getPlayersUC := usecase.NewGetPlayersUseCase(
		playerRepo,
		txManager,
	)

	getPlayerStatsUC := usecase.NewGetPlayerStatsUseCase(
		statsRepo,
		txManager,
	)
	sessionAccessUC := usecase.NewSessionAccessService(statsRepo, txManager)

	getSessionPlayersUC := usecase.NewGetSessionPlayersUseCase(
		projectionRepo,
		playerRepo,
		statsRepo,
		txManager,
		sessionRepo,
	)

	renameAdminPlayerUC := usecase.NewAdminRenamePlayerUseCase(
		adminRepo,
		txManager,
	)

	updateAdminSessionConfigUC := usecase.NewAdminUpdateSessionConfigUseCase(
		adminRepo,
		txManager,
	)

	deleteAdminPlayerUC := usecase.NewAdminDeletePlayerUseCase(
		adminRepo,
		txManager,
	)

	deleteAdminSessionUC := usecase.NewAdminDeleteSessionUseCase(
		adminRepo,
		txManager,
	)

	deleteAdminSessionFinishUC := usecase.NewAdminDeleteSessionFinishUseCase(
		adminRepo,
		txManager,
	)

	passwordHasher := infra.Argon2IDPasswordHasher{}
	tokenGenerator := infra.SecureTokenGenerator{}
	tokenHasher := infra.SHA256TokenHasher{}
	authUC := usecase.NewAuthService(
		authRepo,
		authRepo,
		authRepo,
		txManager,
		authSessionIDGen,
		loginAttemptIDGen,
		tokenGenerator,
		tokenHasher,
		passwordHasher,
		usecase.SystemClock{},
		usecase.AuthPolicy{
			SessionTTL:        cfg.Auth.SessionTTL,
			IdleTTL:           cfg.Auth.IdleTTL,
			RateLimitWindow:   usecase.DefaultAuthPolicy().RateLimitWindow,
			MaxFailedAttempts: usecase.DefaultAuthPolicy().MaxFailedAttempts,
		},
	)
	telegramOIDCClient := infra.NewTelegramOIDCClient(infra.TelegramOIDCClientConfig{
		ClientID:     cfg.Auth.TelegramClientID,
		ClientSecret: cfg.Auth.TelegramClientSecret,
	})
	telegramAuthUC := usecase.NewTelegramAuthService(
		authRepo, authRepo, authRepo, txManager,
		infra.UUIDAuthUserIDGenerator{}, tokenGenerator, tokenHasher, telegramOIDCClient,
		usecase.SystemClock{},
		usecase.TelegramAuthConfig{
			Enabled:     cfg.Auth.TelegramEnabled,
			ClientID:    cfg.Auth.TelegramClientID,
			RedirectURI: strings.TrimRight(cfg.Auth.AppOrigin, "/") + "/auth/telegram/callback",
		},
	)
	telegramChallengeUC := usecase.NewTelegramLoginChallengeService(
		authRepo, txManager, telegramAuthUC, authUC, tokenGenerator, tokenHasher,
		usecase.SystemClock{}, usecase.TelegramChallengeConfig{
			Enabled: cfg.Auth.TelegramBotEnabled, BotUsername: cfg.Auth.TelegramBotUsername,
		},
	)
	telegramBotClient := infra.NewTelegramBotClient(cfg.Auth.TelegramBotToken)
	registerUserUC := usecase.NewRegisterUserUseCase(
		authRepo,
		txManager,
		infra.UUIDAuthUserIDGenerator{},
		passwordHasher,
		usecase.SystemClock{},
		userPlayerLinkRepo,
		playerRepo,
		playerIDGen,
	)
	userPlayerLinksUC := usecase.NewUserPlayerLinksUseCase(
		userPlayerLinkRepo,
		playerRepo,
		playerIDGen,
		txManager,
	)
	adminAccountOwnershipUC := usecase.NewAdminAccountOwnershipService(
		userPlayerLinkRepo,
		txManager,
	)
	blindClockUC := usecase.NewBlindClockService(
		blindClockRepo,
		txManager,
		blindClockIDGen,
	)
	pushUC := usecase.NewBlindClockPushService(
		pushRepo,
		blindClockPushSender,
		usecase.BlindClockPushConfig{
			Enabled:   cfg.Push.Enabled && cfg.Push.Subject != "" && cfg.Push.PublicKey != "" && cfg.Push.PrivateKey != "",
			PublicKey: cfg.Push.PublicKey,
		},
	)

	var outboxRelay *OutboxRelayRunner
	if cfg.Kafka.Enabled && len(cfg.Kafka.Brokers) > 0 && cfg.Kafka.OutboxTopic != "" {
		kafkaPublisher := kafkainfra.NewOutboxPublisher(cfg.Kafka.Brokers, cfg.Kafka.OutboxTopic)
		relay := usecase.NewOutboxRelay(
			outboxRepo,
			txManager,
			kafkaPublisher,
			usecase.SystemClock{},
		)
		outboxRelay = NewOutboxRelayRunner(relay, cfg.Kafka.OutboxInterval, cfg.Kafka.OutboxBatchSize)
	}

	// ===== Handler =====
	handler := httpcontroller.NewHandler(
		httpcontroller.AuthCookieConfig{
			Enabled:  cfg.Auth.Enabled,
			Name:     cfg.Auth.CookieName,
			Secure:   cfg.Auth.CookieSecure,
			SameSite: sameSite(cfg.Auth.CookieSameSite),
			MaxAge:   cfg.Auth.SessionTTL,
		},
		authUC,
		registerUserUC,
		telegramAuthUC,
		telegramChallengeUC,
		telegramBotClient,
		cfg.Auth.TelegramBotWebhookSecret,
		userPlayerLinksUC,
		sessionAccessUC,

		// session
		startSessionUC,
		finishSessionUC,
		getSessionUC,
		getSessionPlayersUC,
		getSessionOpsUC,

		// operations
		buyInUC,
		cashOutUC,
		reverseOpUC,
		sessionExpenseUC,
		settlementTransferUC,

		// blinds
		blindClockUC,
		pushUC,

		// player
		createPlayerUC,
		getPlayersUC,
		getPlayerStatsUC,

		// stats
		getStatsSessionsUC,
		getStatsPlayersUC,

		// admin
		renameAdminPlayerUC,
		updateAdminSessionConfigUC,
		deleteAdminPlayerUC,
		deleteAdminSessionUC,
		deleteAdminSessionFinishUC,
		adminAccountOwnershipUC,
	)

	// ===== Router =====
	tableUpdates := handler.EnableTableUpdates(usecase.GetSessionLedgerUseCase{
		Session: getSessionUC, Players: getSessionPlayersUC, Ops: getSessionOpsUC,
	})
	router := httpcontroller.NewRouter(handler)
	pushNotifier := NewBlindClockPushNotifier(db.Pool, blindClockRepo, pushRepo, cfg.Push)

	return &Container{
		TableUpdates: tableUpdates,
		Router:       router,
		PushNotifier: pushNotifier,
		OutboxRelay:  outboxRelay,
	}
}

func containerConfig(configs ...*Config) *Config {
	if len(configs) > 0 && configs[0] != nil {
		return configs[0]
	}

	return &Config{
		Auth: AuthConfig{
			CookieName:     "sid",
			CookieSecure:   true,
			CookieSameSite: "Lax",
			SessionTTL:     30 * 24 * time.Hour,
			IdleTTL:        30 * 24 * time.Hour,
		},
	}
}

func sameSite(value string) http.SameSite {
	switch value {
	case "Strict":
		return http.SameSiteStrictMode
	case "None":
		return http.SameSiteNoneMode
	default:
		return http.SameSiteLaxMode
	}
}
