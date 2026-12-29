package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/entity/valueobject"
	"github.com/ishee11/poc/internal/usecase"
)

// The disposable PostgreSQL fixture runs every migration at each setup;
// shared CI runner CPU/IO contention can exceed the old two-second deadline.
// This bound applies only to fixture setup and cleanup, not application requests.
const testDBSetupTimeout = 20 * time.Second

func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()

	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		dsn = os.Getenv("PG_URL")
	}
	if dsn == "" {
		t.Skip("DATABASE_URL or PG_URL is not set")
	}
	ensureSafeTestDSN(t, dsn)

	ctx, cancel := context.WithTimeout(context.Background(), testDBSetupTimeout)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Skipf("postgres is not available: %v", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Skipf("postgres is not available: %v", err)
	}

	if err := RunMigrations(ctx, pool, MigrationsFS); err != nil {
		pool.Close()
		t.Fatalf("run migrations: %v", err)
	}

	t.Cleanup(pool.Close)
	return pool
}

func ensureSafeTestDSN(t *testing.T, dsn string) {
	t.Helper()
	if os.Getenv("ALLOW_DESTRUCTIVE_INTEGRATION_TESTS") == "true" {
		return
	}
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("parse database dsn: %v", err)
	}
	switch parsed.Hostname() {
	case "127.0.0.1", "localhost", "::1":
		return
	default:
		t.Skipf("refusing to run destructive integration tests against non-local database host %q", parsed.Hostname())
	}
}

func cleanDB(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testDBSetupTimeout)
	defer cancel()
	_, err := pool.Exec(ctx, `
		TRUNCATE TABLE offline_creation_receipts, audit_events, outbox_events, idempotency_keys, operations, settlement_transfers, session_expense_payments, session_expense_participants, session_expenses, session_participants, auth_oidc_flows, auth_identities, auth_sessions, login_attempts, user_players, users, sessions, players
		RESTART IDENTITY CASCADE
	`)
	if err != nil {
		t.Fatalf("clean database: %v", err)
	}
}

func saveTestUser(t *testing.T, pool *pgxpool.Pool, id entity.AuthUserID) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `
		INSERT INTO users (id, email, password_hash, role, status)
		VALUES ($1, $2, 'hash', 'user', 'active')
	`, id, string(id)+"@example.com")
	if err != nil {
		t.Fatalf("save test user: %v", err)
	}
}

func TestTelegramIdentityRepairPreservesEstablishedAccount(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `
		INSERT INTO users (id, email, password_hash, role, status) VALUES
			('established-user', 'ishee@yandex.ru', 'hash', 'user', 'active'),
			('duplicate-user', 'telegram-deadbeef@telegram.invalid', '!telegram', 'user', 'active');
		INSERT INTO players (id, name) VALUES ('semenovv-player', '@semenovv');
		INSERT INTO user_players (user_id, player_id) VALUES ('established-user', 'semenovv-player');
		INSERT INTO auth_identities (provider, subject, user_id, username) VALUES
			('telegram', 'oidc-subject', 'established-user', 'semenovv'),
			('telegram', '424242', 'duplicate-user', 'semenovv');
		INSERT INTO auth_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at)
		VALUES ('duplicate-session', 'duplicate-user', 'duplicate-token', NOW(), NOW(), NOW() + INTERVAL '1 hour');
	`)
	if err != nil {
		t.Fatalf("prepare Telegram duplicate: %v", err)
	}
	migration, err := fs.ReadFile(MigrationsFS, "migrations/000021_repair_semenovv_telegram_identity.up.sql")
	if err != nil {
		t.Fatalf("read repair migration: %v", err)
	}
	if _, err := pool.Exec(ctx, string(migration)); err != nil {
		t.Fatalf("apply repair migration: %v", err)
	}
	if _, err := pool.Exec(ctx, string(migration)); err != nil {
		t.Fatalf("repair migration is not idempotent: %v", err)
	}

	var ownerID string
	if err := pool.QueryRow(ctx, `SELECT user_id FROM auth_identities WHERE provider = 'telegram' AND subject = '424242'`).Scan(&ownerID); err != nil {
		t.Fatalf("find canonical Telegram identity: %v", err)
	}
	if ownerID != "established-user" {
		t.Fatalf("canonical identity owner = %q", ownerID)
	}
	var duplicateUsers, duplicateSessions, ownership int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM users WHERE id = 'duplicate-user'`).Scan(&duplicateUsers); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM auth_sessions WHERE id = 'duplicate-session'`).Scan(&duplicateSessions); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM user_players WHERE user_id = 'established-user' AND player_id = 'semenovv-player'`).Scan(&ownership); err != nil {
		t.Fatal(err)
	}
	if duplicateUsers != 0 || duplicateSessions != 0 || ownership != 1 {
		t.Fatalf("unexpected repair result: duplicate_users=%d duplicate_sessions=%d ownership=%d", duplicateUsers, duplicateSessions, ownership)
	}
}

func TestNumericTelegramIdentityRepairUsesBotIdentityAndPreservesPlayer(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `
		INSERT INTO users (id, email, password_hash, role, status) VALUES
			('established-user', 'ishee@yandex.ru', 'hash', 'user', 'active'),
			('duplicate-user', 'telegram-canonical@telegram.invalid', '!telegram', 'user', 'active');
		INSERT INTO players (id, name) VALUES ('stepa-player', 'Стёпа');
		INSERT INTO user_players (user_id, player_id) VALUES ('established-user', 'stepa-player');
		INSERT INTO auth_identities (provider, subject, user_id, username) VALUES
			('telegram', '1000000000000000001', 'established-user', 'seemenovv'),
			('telegram', '424242', 'duplicate-user', 'seemenovv');
		INSERT INTO auth_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at)
		VALUES ('duplicate-session', 'duplicate-user', 'duplicate-token', NOW(), NOW(), NOW() + INTERVAL '1 hour');
	`)
	if err != nil {
		t.Fatalf("prepare numeric Telegram split: %v", err)
	}
	migration, err := fs.ReadFile(MigrationsFS, "migrations/000022_repair_seemenovv_numeric_telegram_split.up.sql")
	if err != nil {
		t.Fatalf("read numeric repair migration: %v", err)
	}
	if _, err := pool.Exec(ctx, string(migration)); err != nil {
		t.Fatalf("apply numeric repair migration: %v", err)
	}
	if _, err := pool.Exec(ctx, string(migration)); err != nil {
		t.Fatalf("numeric repair migration is not idempotent: %v", err)
	}

	var ownerID string
	if err := pool.QueryRow(ctx, `SELECT user_id FROM auth_identities WHERE provider = 'telegram' AND subject = '424242'`).Scan(&ownerID); err != nil {
		t.Fatalf("find canonical Bot API identity: %v", err)
	}
	var legacyIdentities, duplicateUsers, duplicateSessions, ownership int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM auth_identities WHERE provider = 'telegram' AND subject = '1000000000000000001'`).Scan(&legacyIdentities); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM users WHERE id = 'duplicate-user'`).Scan(&duplicateUsers); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM auth_sessions WHERE id = 'duplicate-session'`).Scan(&duplicateSessions); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM user_players WHERE user_id = 'established-user' AND player_id = 'stepa-player'`).Scan(&ownership); err != nil {
		t.Fatal(err)
	}
	if ownerID != "established-user" || legacyIdentities != 0 || duplicateUsers != 0 || duplicateSessions != 0 || ownership != 1 {
		t.Fatalf("unexpected numeric repair: owner=%q legacy=%d duplicate_users=%d duplicate_sessions=%d ownership=%d", ownerID, legacyIdentities, duplicateUsers, duplicateSessions, ownership)
	}
}

func TestOwnershipMigrationFailsWithoutRewritingMultiPlayerAccount(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveTestUser(t, pool, "user-multi")
	txRun(t, pool, func(tx usecase.Tx) {
		saveTestPlayer(t, tx, "player-a", "Alice")
		saveTestPlayer(t, tx, "player-b", "Bob")
	})

	if _, err := pool.Exec(context.Background(), `DROP INDEX uq_user_players_user_id`); err != nil {
		t.Fatalf("drop ownership index: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM user_players WHERE user_id = 'user-multi'`)
		_, _ = pool.Exec(context.Background(), `CREATE UNIQUE INDEX IF NOT EXISTS uq_user_players_user_id ON user_players(user_id)`)
	})
	if _, err := pool.Exec(context.Background(), `
		INSERT INTO user_players (user_id, player_id)
		VALUES ('user-multi', 'player-a'), ('user-multi', 'player-b')
	`); err != nil {
		t.Fatalf("prepare unsafe ownership state: %v", err)
	}

	migration, err := fs.ReadFile(MigrationsFS, "migrations/000018_establish_account_player_ownership.up.sql")
	if err != nil {
		t.Fatalf("read migration: %v", err)
	}
	if _, err := pool.Exec(context.Background(), string(migration)); err == nil {
		t.Fatal("expected migration to reject a multi-player account")
	}

	var links int
	if err := pool.QueryRow(context.Background(), `SELECT COUNT(*) FROM user_players WHERE user_id = 'user-multi'`).Scan(&links); err != nil {
		t.Fatalf("count preserved links: %v", err)
	}
	if links != 2 {
		t.Fatalf("migration rewrote ownership data: got %d links", links)
	}
}

func TestUserPlayerLinkRepositoryEnforcesBothOwnershipConstraints(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveTestUser(t, pool, "user-1")
	saveTestUser(t, pool, "user-2")
	txRun(t, pool, func(tx usecase.Tx) {
		saveTestPlayer(t, tx, "player-1", "Alice")
		saveTestPlayer(t, tx, "player-2", "Bob")
	})

	repo := NewUserPlayerLinkRepository()
	manager := NewTxManager(pool)
	claim := func(userID entity.AuthUserID, playerID entity.PlayerID) error {
		return manager.RunInTx(context.Background(), func(tx usecase.Tx) error {
			return repo.LinkPlayer(tx, userID, playerID)
		})
	}
	if err := claim("user-1", "player-1"); err != nil {
		t.Fatalf("first claim: %v", err)
	}
	if err := claim("user-1", "player-2"); !errors.Is(err, entity.ErrAccountAlreadyLinked) {
		t.Fatalf("expected account_already_linked, got %v", err)
	}
	if err := claim("user-2", "player-1"); !errors.Is(err, entity.ErrPlayerAlreadyLinked) {
		t.Fatalf("expected player_already_linked, got %v", err)
	}
}

func TestUserPlayerLinkRepositoryConcurrentClaimHasSingleWinner(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveTestUser(t, pool, "user-race-1")
	saveTestUser(t, pool, "user-race-2")
	txRun(t, pool, func(tx usecase.Tx) {
		saveTestPlayer(t, tx, "player-race", "Race")
	})

	repo := NewUserPlayerLinkRepository()
	manager := NewTxManager(pool)
	start := make(chan struct{})
	errs := make(chan error, 2)
	var wg sync.WaitGroup
	for _, userID := range []entity.AuthUserID{"user-race-1", "user-race-2"} {
		wg.Add(1)
		go func(userID entity.AuthUserID) {
			defer wg.Done()
			<-start
			errs <- manager.RunInTx(context.Background(), func(tx usecase.Tx) error {
				return repo.LinkPlayer(tx, userID, "player-race")
			})
		}(userID)
	}
	close(start)
	wg.Wait()
	close(errs)

	var succeeded, conflicted int
	for err := range errs {
		switch {
		case err == nil:
			succeeded++
		case errors.Is(err, entity.ErrPlayerAlreadyLinked):
			conflicted++
		default:
			t.Fatalf("unexpected concurrent claim result: %v", err)
		}
	}
	if succeeded != 1 || conflicted != 1 {
		t.Fatalf("expected one winner and one conflict, got success=%d conflict=%d", succeeded, conflicted)
	}
}

func TestOwnershipControlsSessionVisibility(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveTestUser(t, pool, "owner-1")
	saveTestUser(t, pool, "unrelated-1")
	txRun(t, pool, func(tx usecase.Tx) {
		saveTestPlayer(t, tx, "visible-player", "Alice")
		saveTestSession(t, tx, "visible-session", entity.StatusActive, 2)
		saveTestOperation(t, tx, "visible-op", "visible-request", "visible-session", entity.OperationBuyIn, "visible-player", 100, time.Now())
		if err := NewSessionParticipantRepository().Add(tx, "visible-session", "visible-player"); err != nil {
			t.Fatalf("add visible participant: %v", err)
		}
	})

	list := func(viewer *entity.AuthUserID) []usecase.SessionStat {
		t.Helper()
		var sessions []usecase.SessionStat
		txRun(t, pool, func(tx usecase.Tx) {
			var err error
			sessions, err = NewStatsRepository(pool).ListSessions(tx, usecase.SessionStatsFilter{
				Limit: 20, ViewerUserID: viewer,
			})
			if err != nil {
				t.Fatalf("list visible sessions: %v", err)
			}
		})
		return sessions
	}
	canView := func(viewer *entity.AuthUserID) bool {
		t.Helper()
		var allowed bool
		txRun(t, pool, func(tx usecase.Tx) {
			var err error
			allowed, err = NewStatsRepository(pool).CanViewSession(tx, "visible-session", usecase.SessionAccessFilter{ViewerUserID: viewer})
			if err != nil {
				t.Fatalf("check visible session: %v", err)
			}
		})
		return allowed
	}
	playerSessions := func(viewer *entity.AuthUserID) []usecase.PlayerSessionStat {
		t.Helper()
		var sessions []usecase.PlayerSessionStat
		txRun(t, pool, func(tx usecase.Tx) {
			var err error
			sessions, err = NewStatsRepository(pool).ListPlayerSessions(tx, "visible-player", usecase.PlayerStatsFilter{
				Limit: 20, ViewerUserID: viewer,
			})
			if err != nil {
				t.Fatalf("list player sessions: %v", err)
			}
		})
		return sessions
	}
	visiblePlayerSessionCount := func(viewer *entity.AuthUserID) int64 {
		t.Helper()
		var count int64
		txRun(t, pool, func(tx usecase.Tx) {
			var err error
			count, err = NewStatsRepository(pool).CountVisiblePlayerSessions(tx, "visible-player", usecase.PlayerStatsFilter{
				ViewerUserID: viewer,
			})
			if err != nil {
				t.Fatalf("count visible player sessions: %v", err)
			}
		})
		return count
	}

	if sessions := list(nil); len(sessions) != 0 {
		t.Fatalf("active session should require guest player context, got %d", len(sessions))
	}
	if canView(nil) || len(playerSessions(nil)) != 0 || visiblePlayerSessionCount(nil) != 0 {
		t.Fatal("active session leaked without guest player context")
	}
	guestFilter := usecase.SessionStatsFilter{Limit: 20, GuestPlayerID: "visible-player"}
	txRun(t, pool, func(tx usecase.Tx) {
		sessions, err := NewStatsRepository(pool).ListSessions(tx, guestFilter)
		if err != nil || len(sessions) != 1 {
			t.Fatalf("selected participant guest sessions=%d err=%v", len(sessions), err)
		}
		allowed, err := NewStatsRepository(pool).CanViewSession(tx, "visible-session", usecase.SessionAccessFilter{GuestPlayerID: "visible-player"})
		if err != nil || !allowed {
			t.Fatalf("selected participant guest allowed=%v err=%v", allowed, err)
		}
	})
	txRun(t, pool, func(tx usecase.Tx) {
		if err := NewUserPlayerLinkRepository().LinkPlayer(tx, "owner-1", "visible-player"); err != nil {
			t.Fatalf("claim visible player: %v", err)
		}
	})
	owner := entity.AuthUserID("owner-1")
	if sessions := list(&owner); len(sessions) != 1 {
		t.Fatalf("claimed session should remain owner-visible, got %d", len(sessions))
	}
	if !canView(&owner) || len(playerSessions(&owner)) != 1 || visiblePlayerSessionCount(&owner) != 1 {
		t.Fatal("claimed session should remain openable by its owner")
	}
	unrelated := entity.AuthUserID("unrelated-1")
	if sessions := list(&unrelated); len(sessions) != 0 {
		t.Fatalf("claimed session should be hidden from unrelated accounts, got %d", len(sessions))
	}
	if got := visiblePlayerSessionCount(&unrelated); got != 0 {
		t.Fatalf("active player count leaked to unrelated account: %d", got)
	}
	txRun(t, pool, func(tx usecase.Tx) {
		if _, err := tx.Exec(context.Background(), `UPDATE sessions SET status = 'finished', finished_at = NOW() WHERE id = 'visible-session'`); err != nil {
			t.Fatalf("finish session: %v", err)
		}
	})
	if sessions := list(nil); len(sessions) != 1 || !canView(nil) || len(playerSessions(nil)) != 1 || visiblePlayerSessionCount(nil) != 1 {
		t.Fatal("finished session should be public to every viewer")
	}
	if sessions := list(&unrelated); len(sessions) != 1 || visiblePlayerSessionCount(&unrelated) != 1 {
		t.Fatal("finished session should be public to unrelated account")
	}
}

func TestPlayerSessionVisibilityCountsMatchReturnedAuthorizedSet(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	saveTestUser(t, pool, "blocker-owner")

	txRun(t, pool, func(tx usecase.Tx) {
		saveTestPlayer(t, tx, "target-player", "Target")
		saveTestPlayer(t, tx, "blocker-player", "Blocker")
		for index := 0; index < 10; index++ {
			sessionID := entity.SessionID(fmt.Sprintf("count-session-%02d", index))
			saveTestSession(t, tx, sessionID, entity.StatusFinished, 2)
			saveTestOperation(t, tx, entity.OperationID(fmt.Sprintf("target-op-%02d", index)), fmt.Sprintf("target-req-%02d", index), sessionID, entity.OperationBuyIn, "target-player", 100, time.Now().Add(time.Duration(index)*time.Minute))
			if index >= 4 {
				saveTestOperation(t, tx, entity.OperationID(fmt.Sprintf("blocker-op-%02d", index)), fmt.Sprintf("blocker-req-%02d", index), sessionID, entity.OperationBuyIn, "blocker-player", 100, time.Now().Add(time.Duration(index)*time.Minute))
			}
		}
		if err := NewUserPlayerLinkRepository().LinkPlayer(tx, "blocker-owner", "blocker-player"); err != nil {
			t.Fatalf("link blocker player: %v", err)
		}
	})

	txRun(t, pool, func(tx usecase.Tx) {
		repo := NewStatsRepository(pool)
		overall, err := repo.GetPlayerOverall(tx, "target-player", usecase.PlayerStatsFilter{})
		if err != nil {
			t.Fatalf("get overall: %v", err)
		}
		visible, err := repo.CountVisiblePlayerSessions(tx, "target-player", usecase.PlayerStatsFilter{})
		if err != nil {
			t.Fatalf("count visible: %v", err)
		}
		sessions, err := repo.ListPlayerSessions(tx, "target-player", usecase.PlayerStatsFilter{Limit: 100})
		if err != nil {
			t.Fatalf("list visible: %v", err)
		}
		if overall.SessionsCount != 10 || visible != 10 || int64(len(sessions)) != visible {
			t.Fatalf("unexpected total/visible/returned: %d/%d/%d", overall.SessionsCount, visible, len(sessions))
		}
	})
}

func TestIdempotencyReservationRollsBackWithBusinessTransaction(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)
	manager := NewTxManager(pool)
	repository := NewIdempotencyRepository()
	simulatedFailure := errors.New("operation persistence failed")

	err := manager.RunInTx(context.Background(), func(tx usecase.Tx) error {
		if err := repository.Save(tx, "rollback-request"); err != nil {
			return err
		}
		return simulatedFailure
	})
	if !errors.Is(err, simulatedFailure) {
		t.Fatalf("expected simulated failure, got %v", err)
	}

	err = manager.RunInTx(context.Background(), func(tx usecase.Tx) error {
		return repository.Save(tx, "rollback-request")
	})
	if err != nil {
		t.Fatalf("retry was blocked by rolled-back reservation: %v", err)
	}
}

func txRun(t *testing.T, pool *pgxpool.Pool, fn func(tx usecase.Tx)) {
	t.Helper()
	txManager := NewTxManager(pool)
	if err := txManager.RunInTx(context.Background(), func(tx usecase.Tx) error {
		fn(tx)
		return nil
	}); err != nil {
		t.Fatalf("run tx: %v", err)
	}
}

func saveTestPlayer(t *testing.T, tx usecase.Tx, id entity.PlayerID, name string) {
	t.Helper()
	player, err := entity.NewPlayer(id, name)
	if err != nil {
		t.Fatal(err)
	}
	if err := NewPlayerRepository().Create(tx, player); err != nil {
		t.Fatal(err)
	}
}

func saveTestSession(t *testing.T, tx usecase.Tx, id entity.SessionID, status entity.Status, chipRate int64) {
	t.Helper()
	rate, err := valueobject.NewChipRate(chipRate)
	if err != nil {
		t.Fatal(err)
	}
	session := entity.RestoreSession(id, rate, 2, entity.CurrencyRUB, status, time.Now().Add(-time.Hour), nil, false, 0, 0)
	if err := NewSessionRepository().Save(tx, session); err != nil {
		t.Fatal(err)
	}
}

func saveTestOperation(
	t *testing.T,
	tx usecase.Tx,
	id entity.OperationID,
	requestID string,
	sessionID entity.SessionID,
	opType entity.OperationType,
	playerID entity.PlayerID,
	chips int64,
	createdAt time.Time,
) {
	t.Helper()
	op, err := entity.NewOperation(id, requestID, sessionID, opType, playerID, chips, createdAt)
	if err != nil {
		t.Fatal(err)
	}
	if err := NewOperationRepository().Save(tx, op); err != nil {
		t.Fatal(err)
	}
}

func saveTestReversal(
	t *testing.T,
	tx usecase.Tx,
	id entity.OperationID,
	requestID string,
	sessionID entity.SessionID,
	playerID entity.PlayerID,
	chips int64,
	referenceID entity.OperationID,
	createdAt time.Time,
) {
	t.Helper()
	op, err := entity.NewReversalOperation(id, requestID, sessionID, playerID, chips, referenceID, createdAt)
	if err != nil {
		t.Fatal(err)
	}
	if err := NewOperationRepository().Save(tx, op); err != nil {
		t.Fatal(err)
	}
}

func TestOperationRepository_Integration(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)

	txRun(t, pool, func(tx usecase.Tx) {
		saveTestSession(t, tx, "s1", entity.StatusActive, 2)
		saveTestPlayer(t, tx, "p1", "Alice")

		repo := NewOperationRepository()
		op, err := entity.NewOperation("op1", "req1", "s1", entity.OperationBuyIn, "p1", 100, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.Save(tx, op); err != nil {
			t.Fatalf("save operation: %v", err)
		}
		if err := repo.Save(tx, op); !errors.Is(err, entity.ErrDuplicateRequest) {
			t.Fatalf("expected duplicate request, got %v", err)
		}

		got, err := repo.GetByRequestID(tx, "req1")
		if err != nil {
			t.Fatalf("get by request id: %v", err)
		}
		if got.ID() != "op1" || got.Chips() != 100 {
			t.Fatalf("unexpected operation: id=%s chips=%d", got.ID(), got.Chips())
		}

		saveTestReversal(t, tx, "op2", "req2", "s1", "p1", 100, "op1", time.Now())
		exists, err := repo.ExistsReversal(tx, "op1")
		if err != nil {
			t.Fatalf("exists reversal: %v", err)
		}
		if !exists {
			t.Fatal("expected reversal to exist")
		}
	})
}

func TestOutboxRepository_Integration(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)

	txRun(t, pool, func(tx usecase.Tx) {
		createdAt := time.Now().UTC().Truncate(time.Microsecond)
		event := usecase.OutboxEvent{
			ID:            "evt1",
			EventType:     "operation.created",
			AggregateType: "operation",
			AggregateID:   "op1",
			Payload:       json.RawMessage(`{"operation_id":"op1","type":"buy_in"}`),
			CreatedAt:     createdAt,
		}

		if err := NewOutboxRepository().Save(tx, event); err != nil {
			t.Fatalf("save outbox event: %v", err)
		}

		var eventType string
		var aggregateType string
		var aggregateID string
		var payload []byte
		var publishedAt *time.Time
		err := tx.QueryRow(context.Background(), `
			SELECT event_type, aggregate_type, aggregate_id, payload, published_at
			FROM outbox_events
			WHERE id = $1
		`, event.ID).Scan(&eventType, &aggregateType, &aggregateID, &payload, &publishedAt)
		if err != nil {
			t.Fatalf("load outbox event: %v", err)
		}

		if eventType != event.EventType || aggregateType != event.AggregateType || aggregateID != event.AggregateID {
			t.Fatalf("unexpected event metadata: type=%s aggregate=%s/%s", eventType, aggregateType, aggregateID)
		}
		if !json.Valid(payload) {
			t.Fatalf("payload is not valid JSON: %s", string(payload))
		}
		if publishedAt != nil {
			t.Fatalf("new event must be pending, got published_at=%v", publishedAt)
		}
	})
}

func TestOutboxRepository_FetchPendingAndMarkPublished_Integration(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)

	txRun(t, pool, func(tx usecase.Tx) {
		repo := NewOutboxRepository()
		event := usecase.OutboxEvent{
			ID:            "evt1",
			EventType:     "operation.created",
			AggregateType: "operation",
			AggregateID:   "op1",
			Payload:       json.RawMessage(`{"operation_id":"op1"}`),
			CreatedAt:     time.Now(),
		}
		if err := repo.Save(tx, event); err != nil {
			t.Fatalf("save outbox event: %v", err)
		}

		events, err := repo.FetchPending(tx, 10)
		if err != nil {
			t.Fatalf("fetch pending: %v", err)
		}
		if len(events) != 1 || events[0].ID != event.ID {
			t.Fatalf("unexpected pending events: %+v", events)
		}

		publishedAt := time.Now()
		if err := repo.MarkPublished(tx, event.ID, publishedAt); err != nil {
			t.Fatalf("mark published: %v", err)
		}

		events, err = repo.FetchPending(tx, 10)
		if err != nil {
			t.Fatalf("fetch pending after publish: %v", err)
		}
		if len(events) != 0 {
			t.Fatalf("published event must not be pending: %+v", events)
		}
	})
}

func TestAdminRepository_DeleteSessionFinishRemovesSessionFinishedOutbox(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)

	txRun(t, pool, func(tx usecase.Tx) {
		saveTestSession(t, tx, "s1", entity.StatusFinished, 2)

		finishedEvent := usecase.OutboxEvent{
			ID:            usecase.OutboxEventSessionFinished + ":s1",
			EventType:     usecase.OutboxEventSessionFinished,
			AggregateType: usecase.OutboxAggregateSession,
			AggregateID:   "s1",
			Payload:       json.RawMessage(`{"session_id":"s1"}`),
			CreatedAt:     time.Now().UTC().Truncate(time.Microsecond),
		}
		operationEvent := usecase.OutboxEvent{
			ID:            "operation.created:op1",
			EventType:     usecase.OutboxEventOperationCreated,
			AggregateType: usecase.OutboxAggregateOperation,
			AggregateID:   "op1",
			Payload:       json.RawMessage(`{"operation_id":"op1"}`),
			CreatedAt:     time.Now().UTC().Truncate(time.Microsecond),
		}

		outbox := NewOutboxRepository()
		if err := outbox.Save(tx, finishedEvent); err != nil {
			t.Fatalf("save finished outbox event: %v", err)
		}
		if err := outbox.Save(tx, operationEvent); err != nil {
			t.Fatalf("save operation outbox event: %v", err)
		}

		if err := NewAdminRepository().DeleteSessionFinish(tx, "s1"); err != nil {
			t.Fatalf("delete session finish: %v", err)
		}

		var status string
		var finishedAt *time.Time
		if err := tx.QueryRow(context.Background(), `
			SELECT status, finished_at
			FROM sessions
			WHERE id = 's1'
		`).Scan(&status, &finishedAt); err != nil {
			t.Fatalf("load session: %v", err)
		}
		if status != string(entity.StatusActive) || finishedAt != nil {
			t.Fatalf("expected active unfinished session, got status=%s finished_at=%v", status, finishedAt)
		}

		var finishedEventCount int
		if err := tx.QueryRow(context.Background(), `
			SELECT count(*)
			FROM outbox_events
			WHERE id = $1
		`, finishedEvent.ID).Scan(&finishedEventCount); err != nil {
			t.Fatalf("count finished event: %v", err)
		}
		if finishedEventCount != 0 {
			t.Fatalf("expected stale session.finished event to be removed, got %d", finishedEventCount)
		}

		var operationEventCount int
		if err := tx.QueryRow(context.Background(), `
			SELECT count(*)
			FROM outbox_events
			WHERE id = $1
		`, operationEvent.ID).Scan(&operationEventCount); err != nil {
			t.Fatalf("count operation event: %v", err)
		}
		if operationEventCount != 1 {
			t.Fatalf("expected unrelated operation event to remain, got %d", operationEventCount)
		}
	})
}

func TestAuditRepository_Integration(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)

	repo := NewAuditRepository(pool)
	event := AuditEvent{
		EventID:       "evt1",
		EventType:     "operation.created",
		AggregateType: "operation",
		AggregateID:   "op1",
		Payload:       json.RawMessage(`{"operation_id":"op1"}`),
		ConsumedAt:    time.Now(),
	}

	if err := repo.Save(context.Background(), event); err != nil {
		t.Fatalf("save audit event: %v", err)
	}
	if err := repo.Save(context.Background(), event); err != nil {
		t.Fatalf("duplicate audit event should be ignored: %v", err)
	}

	var count int
	if err := pool.QueryRow(context.Background(), `
		SELECT COUNT(*)
		FROM audit_events
		WHERE event_id = $1
	`, event.EventID).Scan(&count); err != nil {
		t.Fatalf("count audit events: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected one idempotent audit event, got %d", count)
	}
}

func TestProjectionRepository_Integration(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)

	txRun(t, pool, func(tx usecase.Tx) {
		now := time.Now()
		saveTestSession(t, tx, "s1", entity.StatusActive, 2)
		saveTestPlayer(t, tx, "p1", "Alice")
		saveTestPlayer(t, tx, "p2", "Bob")
		saveTestOperation(t, tx, "op1", "req1", "s1", entity.OperationBuyIn, "p1", 100, now)
		saveTestOperation(t, tx, "op2", "req2", "s1", entity.OperationCashOut, "p1", 40, now.Add(time.Minute))
		saveTestOperation(t, tx, "op3", "req3", "s1", entity.OperationBuyIn, "p2", 50, now.Add(2*time.Minute))
		saveTestReversal(t, tx, "op4", "req4", "s1", "p2", 50, "op3", now.Add(3*time.Minute))

		repo := NewProjectionRepository()
		sessionAgg, err := repo.GetSessionAggregates(tx, "s1")
		if err != nil {
			t.Fatalf("get session aggregates: %v", err)
		}
		if sessionAgg.TotalBuyIn != 100 || sessionAgg.TotalCashOut != 40 {
			t.Fatalf("unexpected session aggregates: %+v", sessionAgg)
		}

		playerAggs, err := repo.GetPlayerAggregates(tx, "s1")
		if err != nil {
			t.Fatalf("get player aggregates: %v", err)
		}
		if playerAggs["p1"].BuyIn != 100 || playerAggs["p1"].CashOut != 40 {
			t.Fatalf("unexpected p1 aggregates: %+v", playerAggs["p1"])
		}
		if playerAggs["p2"].BuyIn != 0 || playerAggs["p2"].CashOut != 0 {
			t.Fatalf("unexpected p2 aggregates after reversal: %+v", playerAggs["p2"])
		}

		opType, found, err := repo.GetLastOperationType(tx, "s1", "p2")
		if err != nil {
			t.Fatalf("get last operation type: %v", err)
		}
		if found {
			t.Fatalf("expected reversed player operation to be ignored, got %s", opType)
		}
	})
}

func TestStatsRepository_Integration(t *testing.T) {
	pool := testPool(t)
	cleanDB(t, pool)

	txRun(t, pool, func(tx usecase.Tx) {
		now := time.Now()
		saveTestSession(t, tx, "s1", entity.StatusFinished, 2)
		saveTestPlayer(t, tx, "p1", "Alice")
		saveTestOperation(t, tx, "op1", "req1", "s1", entity.OperationBuyIn, "p1", 100, now)
		saveTestOperation(t, tx, "op2", "req2", "s1", entity.OperationCashOut, "p1", 40, now.Add(time.Minute))

		repo := NewStatsRepository(pool)
		sessions, err := repo.ListSessions(tx, usecase.SessionStatsFilter{Limit: 10})
		if err != nil {
			t.Fatalf("list sessions: %v", err)
		}
		if len(sessions) != 1 {
			t.Fatalf("expected one session, got %d", len(sessions))
		}
		if sessions[0].PlayerCount != 1 || sessions[0].TotalBuyIn != 100 || sessions[0].TotalCashOut != 40 {
			t.Fatalf("unexpected session stat: %+v", sessions[0])
		}

		player, err := repo.GetPlayerOverall(tx, "p1", usecase.PlayerStatsFilter{})
		if err != nil {
			t.Fatalf("get player overall: %v", err)
		}
		if player.PlayerName != "Alice" || player.ProfitChips != -60 || player.ProfitMoney != -30 {
			t.Fatalf("unexpected player overall: %+v", player)
		}
		if len(player.MoneyByCurrency) != 1 || player.MoneyByCurrency[0].Currency != entity.CurrencyRUB {
			t.Fatalf("unexpected player currency stats: %+v", player.MoneyByCurrency)
		}
		if player.TotalBuyInMoney != 50 || player.TotalCashOutMoney != 20 {
			t.Fatalf("unexpected player money totals: %+v", player)
		}
		if player.AvgProfitPerSession != -30 || player.ROIPercent != -60 || player.AvgBuyInPerSession != 100 {
			t.Fatalf("unexpected player performance metrics: %+v", player)
		}

		playerSessions, err := repo.ListPlayerSessions(tx, "p1", usecase.PlayerStatsFilter{Limit: 10})
		if err != nil {
			t.Fatalf("list player sessions: %v", err)
		}
		if len(playerSessions) != 1 || playerSessions[0].ProfitMoney != -30 {
			t.Fatalf("unexpected player sessions: %+v", playerSessions)
		}
	})
}
