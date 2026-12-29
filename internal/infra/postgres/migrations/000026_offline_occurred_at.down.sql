ALTER TABLE operations DROP COLUMN IF EXISTS occurred_at;
ALTER TABLE sessions DROP COLUMN IF EXISTS finish_occurred_recorded_at;
ALTER TABLE sessions DROP COLUMN IF EXISTS finished_occurred_at;
ALTER TABLE sessions DROP COLUMN IF EXISTS started_occurred_at;
