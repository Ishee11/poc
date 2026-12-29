-- Immutable acknowledgements for client-generated offline identities.
-- Does not rewrite or lock any existing game/ledger table.
CREATE TABLE IF NOT EXISTS offline_creation_receipts (
    kind TEXT NOT NULL CHECK (kind IN ('session', 'player')),
    client_id UUID NOT NULL,
    owner_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    payload JSONB NOT NULL,
    PRIMARY KEY (kind, client_id),
    UNIQUE (kind, request_id)
);
