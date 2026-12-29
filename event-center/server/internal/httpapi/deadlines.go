package httpapi

import (
	"time"

	"github.com/google/uuid"
)

const (
	minDeadlineDelay     = 25 * time.Millisecond
	baseContentionDelay  = 40 * time.Millisecond
	maxContentionDelay   = 500 * time.Millisecond
	maxContentionRetries = 5
)

func (h *StreamHub) cancelTimerLocked(cs *consumerStreamState) {
	cs.timerSeq++
	if cs.timer != nil {
		cs.timer.Stop()
		cs.timer = nil
	}
}

func (h *StreamHub) scheduleDeadlineLocked(consumerID uuid.UUID, cs *consumerStreamState, nextWakeAt *time.Time, dbNow time.Time) {
	h.cancelTimerLocked(cs)
	if nextWakeAt == nil || len(cs.subs) == 0 || !h.available.Load() {
		return
	}
	if !nextWakeAt.After(dbNow) {
		// Never arm a zero-delay timer for an already-due row.
		return
	}
	delay := nextWakeAt.Sub(dbNow)
	if delay < minDeadlineDelay {
		delay = minDeadlineDelay
	}
	seq := cs.timerSeq
	cs.timer = time.AfterFunc(delay, func() {
		h.onTimer(consumerID, cs, seq)
	})
}

func (h *StreamHub) onTimer(consumerID uuid.UUID, cs *consumerStreamState, seq uint64) {
	h.mu.Lock()
	if h.consumers[consumerID] != cs || cs.timerSeq != seq || len(cs.subs) == 0 || !h.available.Load() {
		h.mu.Unlock()
		return
	}
	cs.timer = nil
	cs.contentionPending = false
	startRefresh := h.markDirtyLocked(cs)
	h.mu.Unlock()

	if startRefresh {
		go h.runRefresh(consumerID, cs)
	}
}

// ScheduleContentionRetry coalesces concurrent empty-claim signals into one bounded retry round per consumer.
// On exhaustion across separate retry rounds, it closes only the current subscriber generation for recovery.
func (h *StreamHub) ScheduleContentionRetry(consumerID uuid.UUID) {
	h.mu.Lock()
	cs := h.consumers[consumerID]
	if cs == nil || len(cs.subs) == 0 || !h.available.Load() {
		h.mu.Unlock()
		return
	}
	if cs.contentionPending {
		// Coalesce concurrent empty claims in the same retry round.
		h.mu.Unlock()
		return
	}
	cs.contentionAttempts++
	if cs.contentionAttempts > maxContentionRetries {
		h.mu.Unlock()
		h.log.Warn("stream_contention_exhausted")
		h.closeConsumerState(consumerID, cs)
		return
	}
	cs.contentionPending = true
	delay := baseContentionDelay << (cs.contentionAttempts - 1)
	if delay > maxContentionDelay {
		delay = maxContentionDelay
	}
	h.cancelTimerLocked(cs)
	seq := cs.timerSeq
	cs.timer = time.AfterFunc(delay, func() {
		h.onTimer(consumerID, cs, seq)
	})
	h.mu.Unlock()
}

// ClearContention resets contention retry tracking after a successful claim or an idle queue check.
func (h *StreamHub) ClearContention(consumerID uuid.UUID) {
	h.mu.Lock()
	if cs := h.consumers[consumerID]; cs != nil {
		cs.contentionAttempts = 0
		if cs.contentionPending {
			cs.contentionPending = false
			h.cancelTimerLocked(cs)
		}
	}
	h.mu.Unlock()
}
