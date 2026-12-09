CREATE OR REPLACE FUNCTION notify_poker_table_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    table_id text;
    op_id text;
BEGIN
    IF TG_TABLE_NAME = 'sessions' THEN
        IF TG_OP = 'UPDATE' THEN
            IF (NEW.status, NEW.chip_rate, NEW.big_blind, NEW.currency, NEW.finished_at, NEW.expenses_closed)
                IS NOT DISTINCT FROM
               (OLD.status, OLD.chip_rate, OLD.big_blind, OLD.currency, OLD.finished_at, OLD.expenses_closed) THEN
                RETURN NULL;
            END IF;
        END IF;
        table_id := OLD.id;
    ELSIF TG_OP = 'DELETE' THEN
        table_id := OLD.session_id;
    ELSE
        table_id := NEW.session_id;
    END IF;
    IF TG_TABLE_NAME = 'operations' AND TG_OP = 'INSERT' THEN
        op_id := NEW.id;
    END IF;
    PERFORM pg_notify('poker_table_changed', json_build_object('id', table_id, 'kind', TG_ARGV[0], 'operation_id', op_id)::text);
    RETURN NULL;
END;
$$;

-- NOTIFY is delivered only after commit; the trigger does not lock or change any other row.
CREATE OR REPLACE TRIGGER notify_poker_operations AFTER INSERT OR UPDATE OR DELETE ON operations
    FOR EACH ROW EXECUTE FUNCTION notify_poker_table_change('ledger');
CREATE OR REPLACE TRIGGER notify_poker_sessions AFTER UPDATE OR DELETE ON sessions
    FOR EACH ROW EXECUTE FUNCTION notify_poker_table_change('full');
CREATE OR REPLACE TRIGGER notify_poker_expenses AFTER INSERT OR UPDATE OR DELETE ON session_expenses
    FOR EACH ROW EXECUTE FUNCTION notify_poker_table_change('full');
CREATE OR REPLACE TRIGGER notify_poker_transfers AFTER INSERT OR UPDATE OR DELETE ON settlement_transfers
    FOR EACH ROW EXECUTE FUNCTION notify_poker_table_change('full');
