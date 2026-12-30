// Package observability holds process-local operational counters. Counters are aggregate and credential-free; raw
// webhook bodies, headers and event payload fields are never recorded here.
package observability

import "sync/atomic"

// Metrics counts webhook intake, dispatch and cleanup outcomes separately so failures are not hidden by successes.
type Metrics struct {
	validationFailures atomic.Int64
	duplicates         atomic.Int64
	storedEvents       atomic.Int64
	unmatchedEvents    atomic.Int64
	dispatchErrors     atomic.Int64
	cleanupFailures    atomic.Int64
	rawAccesses        atomic.Int64
	rawAccessDenied    atomic.Int64
	rawAccessNotFound  atomic.Int64
	rawBodiesDeleted   atomic.Int64
}

// Snapshot is a consistent-enough point-in-time copy of the aggregate counters.
type Snapshot struct {
	ValidationFailures int64 `json:"validation_failures"`
	Duplicates         int64 `json:"duplicates"`
	StoredEvents       int64 `json:"stored_events"`
	UnmatchedEvents    int64 `json:"unmatched_events"`
	DispatchErrors     int64 `json:"dispatch_errors"`
	CleanupFailures    int64 `json:"cleanup_failures"`
	RawAccesses        int64 `json:"raw_accesses"`
	RawAccessDenied    int64 `json:"raw_access_denied"`
	RawAccessNotFound  int64 `json:"raw_access_not_found"`
	RawBodiesDeleted   int64 `json:"raw_bodies_deleted"`
}

// New returns zeroed counters.
func New() *Metrics { return &Metrics{} }

// RecordValidationFailure counts a rejected webhook request (bad signature, missing identity, invalid payload or
// repository mismatch) and oversized requests.
func (m *Metrics) RecordValidationFailure() {
	if m != nil {
		m.validationFailures.Add(1)
	}
}

// RecordDuplicate counts a request whose source/external_id already existed; retention is not refreshed.
func (m *Metrics) RecordDuplicate() {
	if m != nil {
		m.duplicates.Add(1)
	}
}

// RecordStoredEvent counts a newly committed webhook event.
func (m *Metrics) RecordStoredEvent() {
	if m != nil {
		m.storedEvents.Add(1)
	}
}

// RecordUnmatchedEvent counts an event whose dispatch finished without creating any delivery.
func (m *Metrics) RecordUnmatchedEvent() {
	if m != nil {
		m.unmatchedEvents.Add(1)
	}
}

// RecordDispatchError counts a failed dispatch attempt (including enqueue failures during intake).
func (m *Metrics) RecordDispatchError() {
	if m != nil {
		m.dispatchErrors.Add(1)
	}
}

// RecordCleanupFailure counts a failed retention or raw-expiry cleanup attempt.
func (m *Metrics) RecordCleanupFailure() {
	if m != nil {
		m.cleanupFailures.Add(1)
	}
}

// RecordRawAccess counts an authorized raw body read.
func (m *Metrics) RecordRawAccess() {
	if m != nil {
		m.rawAccesses.Add(1)
	}
}

// RecordRawAccessDenied counts a denied raw body read.
func (m *Metrics) RecordRawAccessDenied() {
	if m != nil {
		m.rawAccessDenied.Add(1)
	}
}

// RecordRawAccessNotFound counts an authorized raw read that found no unexpired body.
func (m *Metrics) RecordRawAccessNotFound() {
	if m != nil {
		m.rawAccessNotFound.Add(1)
	}
}

// AddRawBodiesDeleted adds the number of expired raw bodies removed by cleanup.
func (m *Metrics) AddRawBodiesDeleted(n int64) {
	if m != nil && n > 0 {
		m.rawBodiesDeleted.Add(n)
	}
}

// Snapshot reads the aggregate counters.
func (m *Metrics) Snapshot() Snapshot {
	if m == nil {
		return Snapshot{}
	}
	return Snapshot{
		ValidationFailures: m.validationFailures.Load(),
		Duplicates:         m.duplicates.Load(),
		StoredEvents:       m.storedEvents.Load(),
		UnmatchedEvents:    m.unmatchedEvents.Load(),
		DispatchErrors:     m.dispatchErrors.Load(),
		CleanupFailures:    m.cleanupFailures.Load(),
		RawAccesses:        m.rawAccesses.Load(),
		RawAccessDenied:    m.rawAccessDenied.Load(),
		RawAccessNotFound:  m.rawAccessNotFound.Load(),
		RawBodiesDeleted:   m.rawBodiesDeleted.Load(),
	}
}
