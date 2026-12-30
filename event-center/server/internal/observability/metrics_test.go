package observability

import (
	"sync"
	"testing"
)

func TestMetricsCountersAreSeparate(t *testing.T) {
	m := New()
	m.RecordValidationFailure()
	m.RecordValidationFailure()
	m.RecordDuplicate()
	m.RecordStoredEvent()
	m.RecordUnmatchedEvent()
	m.RecordDispatchError()
	m.RecordCleanupFailure()
	m.RecordRawAccess()
	m.RecordRawAccessDenied()
	m.RecordRawAccessNotFound()
	m.AddRawBodiesDeleted(3)

	got := m.Snapshot()
	want := Snapshot{
		ValidationFailures: 2,
		Duplicates:         1,
		StoredEvents:       1,
		UnmatchedEvents:    1,
		DispatchErrors:     1,
		CleanupFailures:    1,
		RawAccesses:        1,
		RawAccessDenied:    1,
		RawAccessNotFound:  1,
		RawBodiesDeleted:   3,
	}
	if got != want {
		t.Fatalf("Snapshot() = %+v, want %+v", got, want)
	}
}

func TestMetricsConcurrentIncrements(t *testing.T) {
	m := New()
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m.RecordValidationFailure()
			m.RecordDuplicate()
			m.RecordStoredEvent()
			m.RecordUnmatchedEvent()
			m.RecordDispatchError()
			m.RecordCleanupFailure()
		}()
	}
	wg.Wait()
	snap := m.Snapshot()
	if snap.ValidationFailures != 32 || snap.Duplicates != 32 || snap.StoredEvents != 32 ||
		snap.UnmatchedEvents != 32 || snap.DispatchErrors != 32 || snap.CleanupFailures != 32 {
		t.Fatalf("concurrent Snapshot() = %+v, want 32 per counter", snap)
	}
}
