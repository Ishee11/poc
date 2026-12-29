package usecase

import (
	"testing"
	"time"
)

func TestOccurredAtBoundariesAndCompatibility(t *testing.T) {
	now := time.Date(2026, 12, 29, 4, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name       string
		occurredAt *time.Time
		valid      bool
	}{
		{"omitted", nil, false},
		{"oldest allowed", timePointer(now.Add(-90 * 24 * time.Hour)), true},
		{"too old", timePointer(now.Add(-90*24*time.Hour - time.Microsecond)), false},
		{"latest allowed", timePointer(now.Add(5 * time.Minute)), true},
		{"too far ahead", timePointer(now.Add(5*time.Minute + time.Microsecond)), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := acceptedOccurredAt(tc.occurredAt, now)
			if (got != nil) != tc.valid {
				t.Fatalf("valid %v, got %v", tc.valid, got)
			}
		})
	}
	clientReported := now.Add(123456789 * time.Nanosecond).In(time.FixedZone("local", 10*3600))
	stored := normalizedOccurredAt(&clientReported)
	if stored.Location() != time.UTC || stored.Nanosecond() != 123456000 {
		t.Fatalf("not normalized to DB precision: %v", stored)
	}
	if !compatibleOccurredAt(stored, &clientReported) {
		t.Fatal("instant equivalent across timezone/precision rejected")
	}
	if compatibleOccurredAt(stored, timePointer(now.Add(time.Second))) {
		t.Fatal("changed instant accepted")
	}
	if !compatibleOccurredAt(stored, nil) || !compatibleOccurredAt(nil, &clientReported) {
		t.Fatal("mixed-version retry rejected")
	}
	lateReplay := now.Add(-180 * 24 * time.Hour)
	if !compatibleOccurredAt(&lateReplay, &lateReplay) {
		t.Fatal("existing old receipt is no longer acknowledged")
	}
}

func timePointer(v time.Time) *time.Time { return &v }
