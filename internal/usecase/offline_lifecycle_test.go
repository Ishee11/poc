package usecase

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/ishee11/poc/internal/entity"
	"github.com/ishee11/poc/internal/usecase/command"
)

func (r fakeSessionRepo) CreateOnly(tx Tx, s *entity.Session) error {
	if _, exists := r.store.sessions[s.ID()]; exists {
		return entity.ErrSessionAlreadyExists
	}
	return r.Save(tx, s)
}

func TestOfflineSessionCreationRetryNeverOverwrites(t *testing.T) {
	ctx := context.Background()
	store := newFakeStore()
	repo := fakeSessionRepo{store: store}
	links := newFakeUserPlayerLinkRepo()
	links.links["p1"] = "user-1"
	links.links["p2"] = "user-2"
	uc := NewStartSessionUseCase(repo, repo, newFakeSessionParticipantWriter(), links, fakeTxManager{}, sequenceSessionIDGen{next: "unused"}, newFakeIdempotencyRepo())
	cmd := command.StartSessionCommand{UserID: "user-1", ClientID: "d62e4a75-d20d-42fc-9434-8e458e4efa85", ChipRate: 1, BigBlind: 100, Currency: entity.CurrencyRUB}
	id, err := uc.Execute(ctx, cmd)
	if err != nil || string(id) != cmd.ClientID {
		t.Fatalf("first create: %s %v", id, err)
	}
	original := store.sessions[id]
	if err = original.Finish(time.Now()); err != nil {
		t.Fatal(err)
	}
	retry, err := uc.Execute(ctx, cmd)
	if err != nil || retry != id || store.sessions[id].Status() != entity.StatusFinished {
		t.Fatalf("lost response replay overwrote session: %s %v", retry, err)
	}
	altered := cmd
	altered.BigBlind = 200
	if _, err = uc.Execute(ctx, altered); !errors.Is(err, entity.ErrIdempotencyPayloadMismatch) {
		t.Fatalf("changed fingerprint should conflict: %v", err)
	}
	other := cmd
	other.UserID = "user-2"
	if _, err = uc.Execute(ctx, other); !errors.Is(err, entity.ErrIdempotencyPayloadMismatch) {
		t.Fatalf("different user should conflict: %v", err)
	}
	if store.sessions[id] != original || len(store.sessions) != 1 {
		t.Fatal("existing data was changed")
	}
}

func TestOfflinePlayerCreationRetryUsesSameID(t *testing.T) {
	ctx := context.Background()
	store := newFakeStore()
	uc := NewCreatePlayerUseCase(newHelperForStore(store, &sequenceOperationIDGen{}, sequencePlayerIDGen{next: "unused"}), fakeTxManager{}, newFakeIdempotencyRepo())
	cmd := command.CreatePlayerCommand{RequestID: "request-1", ClientID: "646fb77b-c866-496c-8370-640952343bdc", UserID: "user-1", Name: "Fixture"}
	id, err := uc.Execute(ctx, cmd)
	if err != nil || string(id) != cmd.ClientID {
		t.Fatalf("first create: %s %v", id, err)
	}
	again, err := uc.Execute(ctx, cmd)
	if err != nil || again != id || len(store.players) != 1 {
		t.Fatalf("retry: %s %v", again, err)
	}
	altered := cmd
	altered.Name = "Other"
	if _, err = uc.Execute(ctx, altered); !errors.Is(err, entity.ErrIdempotencyPayloadMismatch) {
		t.Fatalf("changed payload: %v", err)
	}
	other := cmd
	other.UserID = "user-2"
	if _, err = uc.Execute(ctx, other); !errors.Is(err, entity.ErrIdempotencyPayloadMismatch) {
		t.Fatalf("different account: %v", err)
	}
	if store.players[id].Name() != "Fixture" || len(store.players) != 1 {
		t.Fatal("existing player changed")
	}
}
