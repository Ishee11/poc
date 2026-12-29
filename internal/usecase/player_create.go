package usecase

import (
	"context"
	"errors"
	"strings"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase/command"
)

type CreatePlayerUseCase struct {
	helper          *Helper
	txManager       TxManager
	idempotencyRepo PlayerCreationReceipts
}

func NewCreatePlayerUseCase(
	helper *Helper,
	txManager TxManager,
	idempotencyRepo PlayerCreationReceipts,
) *CreatePlayerUseCase {
	return &CreatePlayerUseCase{
		helper:          helper,
		txManager:       txManager,
		idempotencyRepo: idempotencyRepo,
	}
}

func (uc *CreatePlayerUseCase) Execute(ctx context.Context, cmd command.CreatePlayerCommand) (entity.PlayerID, error) {
	name := strings.TrimSpace(cmd.Name)
	if name == "" {
		return "", entity.ErrInvalidPlayerName
	}

	var result entity.PlayerID

	err := uc.txManager.RunInTx(ctx, func(tx Tx) error {
		if cmd.ClientID != "" {
			receipt, err := makeCreationReceipt("player", cmd.ClientID, cmd.UserID, cmd.RequestID, name)
			if err != nil {
				return err
			}
			fresh, err := uc.idempotencyRepo.ClaimCreation(tx, receipt)
			if err != nil {
				return err
			}
			id := entity.PlayerID(cmd.ClientID)
			if fresh {
				// All player/ledger/finish actions using request_id share its public namespace.
				if err := uc.idempotencyRepo.Save(tx, cmd.RequestID); err != nil {
					if errors.Is(err, entity.ErrDuplicateRequest) {
						return entity.ErrIdempotencyPayloadMismatch
					}
					return err
				}
				player, err := entity.NewPlayer(id, name)
				if err != nil {
					return err
				}
				if _, err = uc.helper.SavePlayer(tx, player); err != nil {
					return err
				}
			} else if _, err := uc.helper.playerRepo.GetByID(tx, id); err != nil {
				// A later rename is legitimate. A deleted player cannot be acknowledged.
				return err
			}
			result = id
			return nil
		}
		return Idempotent(tx, uc.idempotencyRepo, cmd.RequestID, func() error {
			id, err := uc.execute(tx, name)
			if err != nil {
				return err
			}
			result = id
			return nil
		})
	})

	if err != nil {
		return "", err
	}

	return result, nil
}

func (uc *CreatePlayerUseCase) execute(tx Tx, name string) (entity.PlayerID, error) {
	player, err := uc.helper.BuildPlayer(name)
	if err != nil {
		return "", err
	}

	return uc.helper.SavePlayer(tx, player)
}
