DROP TRIGGER IF EXISTS notify_poker_transfers ON settlement_transfers;
DROP TRIGGER IF EXISTS notify_poker_expenses ON session_expenses;
DROP TRIGGER IF EXISTS notify_poker_sessions ON sessions;
DROP TRIGGER IF EXISTS notify_poker_operations ON operations;
DROP FUNCTION IF EXISTS notify_poker_table_change();
