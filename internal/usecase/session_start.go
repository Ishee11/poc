package usecase

import (
	"context"
	"time"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/entity/valueobject"
	"github.com/ishee11/poc/internal/usecase/command"
)

type StartSessionUseCase struct {
	sessionReader  SessionReader
	sessionCreator SessionCreator
	participants   SessionParticipantWriter
	userPlayers    UserPlayerLinkRepository
	txManager      TxManager
	idGenerator    SessionIDGenerator
	receipts       CreationReceipts
}

func NewStartSessionUseCase(
	sessionReader SessionReader,
	sessionCreator SessionCreator,
	participants SessionParticipantWriter,
	userPlayers UserPlayerLinkRepository,
	txManager TxManager,
	idGenerator SessionIDGenerator,
	receipts CreationReceipts,
) *StartSessionUseCase {
	return &StartSessionUseCase{
		sessionReader:  sessionReader,
		sessionCreator: sessionCreator,
		receipts:       receipts,
		participants:   participants,
		userPlayers:    userPlayers,
		txManager:      txManager,
		idGenerator:    idGenerator,
	}
}

func (uc *StartSessionUseCase) Execute(ctx context.Context, cmd command.StartSessionCommand) (entity.SessionID, error) {
	var result entity.SessionID

	err := uc.txManager.RunInTx(ctx, func(tx Tx) error {
		if cmd.ClientID != "" {
			receipt, err := makeCreationReceipt("session", cmd.ClientID, string(cmd.UserID), cmd.ClientID,
				struct {
					ChipRate, BigBlind int64
					Currency           entity.Currency
				}{cmd.ChipRate, cmd.BigBlind, cmd.Currency})
			if err != nil {
				return err
			}
			fresh, err := uc.receipts.ClaimCreation(tx, receipt)
			if err != nil {
				return err
			}
			if fresh {
				id, err := uc.execute(tx, cmd)
				if err != nil {
					return err
				}
				result = id
				return nil
			}
			// A replay must not recreate a removed session or reopen a finished one.
			session, err := uc.sessionReader.FindByID(tx, entity.SessionID(cmd.ClientID))
			if err != nil {
				return err
			}
			if !compatibleOccurredAt(session.StartedOccurredAt(), cmd.OccurredAt) {
				return entity.ErrIdempotencyPayloadMismatch
			}
			result = entity.SessionID(cmd.ClientID)
			return nil
		}
		id, err := uc.execute(tx, cmd)
		if err != nil {
			return err
		}
		result = id
		return nil
	})

	if err != nil {
		return "", err
	}

	return result, nil
}

func (uc *StartSessionUseCase) execute(tx Tx, cmd command.StartSessionCommand) (entity.SessionID, error) {
	var starterPlayerID entity.PlayerID
	if cmd.UserID != "" {
		player, err := uc.userPlayers.FindUserPlayer(tx, cmd.UserID)
		if err != nil {
			return "", err
		}
		starterPlayerID = player.ID
	}

	rate, err := valueobject.NewChipRate(cmd.ChipRate)
	if err != nil {
		return "", err
	}
	if cmd.BigBlind <= 0 {
		return "", valueobject.ErrInvalidChips
	}
	if cmd.Currency != entity.CurrencyRUB && cmd.Currency != entity.CurrencyUSD {
		cmd.Currency = entity.CurrencyRUB
	}

	id := entity.SessionID(cmd.ClientID)
	if id == "" {
		id = uc.idGenerator.New()
	}

	now := time.Now()
	occurred := acceptedOccurredAt(cmd.OccurredAt, now)
	session := entity.NewSession(id, rate, cmd.BigBlind, cmd.Currency, now)
	session.SetStartedOccurredAt(occurred)

	if err := uc.sessionCreator.CreateOnly(tx, session); err != nil {
		return "", err
	}
	if starterPlayerID != "" {
		if err := uc.participants.Add(tx, id, starterPlayerID); err != nil {
			return "", err
		}
	}

	return id, nil
}
