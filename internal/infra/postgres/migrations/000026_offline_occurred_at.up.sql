-- Optional client-observed time is metadata. Existing recorded time and order remain authoritative.
-- No existing rows are rewritten; nullable columns are compatible with old binaries.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS started_occurred_at TIMESTAMP;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS finished_occurred_at TIMESTAMP;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS finish_occurred_recorded_at TIMESTAMP;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS occurred_at TIMESTAMP;
