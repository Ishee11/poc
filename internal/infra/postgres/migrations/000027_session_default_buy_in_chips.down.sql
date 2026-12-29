-- Application-only rollback needs no schema change and preserves new settings.
-- Explicit schema downgrade removes only the added configuration, never the ledger.
ALTER TABLE sessions DROP COLUMN IF EXISTS default_buy_in_chips;
