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
		h.onTimer(consumerID, seq)
	})
}

func (h *StreamHub) onTimer(consumerID uuid.UUID, seq uint64) {
	h.mu.Lock()
	cs := h.consumers[consumerID]
	if cs == nil || cs.timerSeq != seq || len(cs.subs) == 0 || !h.available.Load() {
		h.mu.Unlock()
		return
	}
	cs.timer = nil
	startRefresh := h.markDirtyLocked(consumerID, cs)
	h.mu.Unlock()

	if startRefresh {
		go h.runRefresh(consumerID)
	}
}

// ScheduleContentionRetry schedules a bounded one-shot retry when an immediate claim skipped locked due rows.
// On exhaustion, it closes the affected consumer's streams so clients reconnect cleanly.
func (h *StreamHub) ScheduleContentionRetry(consumerID uuid.UUID) {
	h.mu.Lock()
	cs := h.consumers[consumerID]
	if cs == nil || len(cs.subs) == 0 || !h.available.Load() {
		h.mu.Unlock()
		return
	}
	cs.contentionAttempts++
	if cs.contentionAttempts > maxContentionRetries {
		h.mu.Unlock()
		h.log.Warn("stream_contention_exhausted")
		h.closeConsumer(consumerID)
		return
	}
	delay := baseContentionDelay << (cs.contentionAttempts - 1)
	if delay > maxContentionDelay {
		delay = maxContentionDelay
	}
	h.cancelTimerLocked(cs)
	seq := cs.timerSeq
	cs.timer = time.AfterFunc(delay, func() {
		h.onTimer(consumerID, seq)
	})
	h.mu.Unlock()
}

// ClearContention resets contention retry tracking after a successful claim or an idle queue check.
func (h *StreamHub) ClearContention(consumerID uuid.UUID) {
	h.mu.Lock()
	if cs := h.consumers[consumerID]; cs != nil {
		cs.contentionAttempts = 0
	}
	h.mu.Unlock()
}
