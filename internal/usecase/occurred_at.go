package usecase

import (
	"time"
)

// Canonical UTC microseconds match PostgreSQL TIMESTAMP storage precision.
func normalizedOccurredAt(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	v := t.UTC().Truncate(time.Microsecond)
	return &v
}

// Optional device time is presentation metadata, not a precondition for
// recording a valid ledger action. Ignore implausible times instead of
// blocking a queue (e.g. a device with the wrong clock, or a very old retry).
// Only apply this policy to new work, never alter a committed receipt.
func acceptedOccurredAt(t *time.Time, now time.Time) *time.Time {
	t = normalizedOccurredAt(t)
	if t == nil || t.Before(now.Add(-90*24*time.Hour)) || t.After(now.Add(5*time.Minute)) {
		return nil
	}
	return t
}

// An omitted value is compatible with the pre-metadata protocol, in either
// direction. Never alter a committed event or its timestamp on replay.
func compatibleOccurredAt(original, replay *time.Time) bool {
	return original == nil || replay == nil || original.Equal(*normalizedOccurredAt(replay))
}
