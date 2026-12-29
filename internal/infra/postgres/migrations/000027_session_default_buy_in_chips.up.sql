-- Nullable on purpose: never reinterpret historical tables, and allow old
-- binaries to keep creating and reading sessions during an application rollback.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS default_buy_in_chips BIGINT
    CHECK (default_buy_in_chips BETWEEN 1 AND 9007199254740991);
