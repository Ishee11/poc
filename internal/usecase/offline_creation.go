package usecase

import (
	"encoding/json"

	"github.com/google/uuid"
	"github.com/ishee11/poc/internal/entity"
)

// Creation receipts are written in the same transaction as the entity. They
// are independent of public operation request IDs and mutable entity state.
type CreationReceipt struct {
	Kind, ClientID, OwnerID, RequestID, Payload string
}
type CreationReceipts interface {
	// ClaimCreation returns false only for an exact, previously committed receipt.
	ClaimCreation(tx Tx, receipt CreationReceipt) (bool, error)
}
type PlayerCreationReceipts interface {
	CreationReceipts
	IdempotencyRepository
}

func makeCreationReceipt(kind, clientID, ownerID, requestID string, payload any) (CreationReceipt, error) {
	id, err := uuid.Parse(clientID)
	if err != nil || id == uuid.Nil || clientID != id.String() || ownerID == "" || requestID == "" {
		return CreationReceipt{}, entity.ErrInvalidRequestID
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return CreationReceipt{}, err
	}
	return CreationReceipt{kind, clientID, ownerID, requestID, string(data)}, nil
}
