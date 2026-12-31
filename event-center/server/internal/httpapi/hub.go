package httpapi

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/store"
)

const (
	defaultMaxStreamsPerConsumer = 8
	defaultMaxStreamsTotal       = 1024
	defaultHeartbeatInterval     = 15 * time.Second
)

var (
	// ErrStreamUnavailable indicates the PostgreSQL signal listener is currently disconnected.
	ErrStreamUnavailable = errors.New("delivery stream temporarily unavailable")
	// ErrStreamLimit indicates the per-consumer or per-instance stream cap has been reached.
	ErrStreamLimit = errors.New("too many concurrent delivery streams")
)

// StreamMetrics exposes aggregate, credential-free operational counters for SSE streams.
type StreamMetrics struct {
	ActiveStreams       int64
	TotalStreamsOpened  int64
	TotalHintsSent      int64
	TotalNotifications  int64
	ListenerDisconnects int64
	ListenerErrors      int64
}

// StreamSub is one connected consumer SSE subscription managed by StreamHub.
type StreamSub struct {
	hub        *StreamHub
	consumerID uuid.UUID
	state      *consumerStreamState
	hintCh     chan struct{}
	closedCh   chan struct{}
	closeOnce  sync.Once
	unsubOnce  sync.Once
}

// Hints receives coalesced delivery availability wake signals (buffer size 1).
func (sub *StreamSub) Hints() <-chan struct{} { return sub.hintCh }

// Closed is closed when the hub shuts down, the listener disconnects, or refresh fails.
func (sub *StreamSub) Closed() <-chan struct{} { return sub.closedCh }

// HeartbeatInterval returns the configured SSE comment heartbeat interval.
func (sub *StreamSub) HeartbeatInterval() time.Duration { return sub.hub.heartbeatInterval }

// Unsubscribe detaches this stream from its consumer bucket.
func (sub *StreamSub) Unsubscribe() {
	sub.unsubOnce.Do(func() {
		sub.hub.unsubscribe(sub)
	})
}

func (sub *StreamSub) forceClose() {
	sub.closeOnce.Do(func() {
		close(sub.closedCh)
	})
}

type consumerStreamState struct {
	subs               map[*StreamSub]struct{}
	dirty              bool
	refreshing         bool
	timer              *time.Timer
	timerSeq           uint64
	contentionAttempts int
	contentionPending  bool
}

// StreamHub multiplexes committed PostgreSQL notifications to connected SSE subscribers per consumer.
type StreamHub struct {
	store                 *store.Store
	log                   *zap.Logger
	maxStreamsPerConsumer int
	maxStreamsTotal       int
	heartbeatInterval     time.Duration
	writeTimeout          time.Duration

	// Test seams; nil defaults to Store methods.
	scheduleFn func(context.Context, uuid.UUID) (store.ConsumerSchedule, error)
	allowKeyFn func(context.Context, uuid.UUID, uuid.UUID) (bool, error)

	ctx    context.Context
	cancel context.CancelFunc

	available atomic.Bool

	activeStreams       atomic.Int64
	totalStreamsOpened  atomic.Int64
	totalHintsSent      atomic.Int64
	totalNotifications  atomic.Int64
	listenerDisconnects atomic.Int64
	listenerErrors      atomic.Int64

	mu        sync.Mutex
	totalSubs int
	consumers map[uuid.UUID]*consumerStreamState
}

// NewStreamHub creates a StreamHub. It begins unavailable until the PG listener commits LISTEN.
func NewStreamHub(st *store.Store, log *zap.Logger) *StreamHub {
	if log == nil {
		log = zap.NewNop()
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &StreamHub{
		store:                 st,
		log:                   log,
		maxStreamsPerConsumer: defaultMaxStreamsPerConsumer,
		maxStreamsTotal:       defaultMaxStreamsTotal,
		heartbeatInterval:     defaultHeartbeatInterval,
		writeTimeout:          sseWriteTimeout,
		ctx:                   ctx,
		cancel:                cancel,
		consumers:             make(map[uuid.UUID]*consumerStreamState),
	}
}

func (h *StreamHub) fetchSchedule(ctx context.Context, consumerID uuid.UUID) (store.ConsumerSchedule, error) {
	if h.scheduleFn != nil {
		return h.scheduleFn(ctx, consumerID)
	}
	return h.store.GetConsumerSchedule(ctx, consumerID)
}

func (h *StreamHub) allowKey(ctx context.Context, keyID, consumerID uuid.UUID) (bool, error) {
	if h.allowKeyFn != nil {
		return h.allowKeyFn(ctx, keyID, consumerID)
	}
	return h.store.CanStreamDeliveries(ctx, keyID, consumerID)
}

// SetAvailable updates listener readiness. Transitioning to false closes all active streams so clients reconnect.
func (h *StreamHub) SetAvailable(ok bool) {
	if ok {
		h.available.Store(true)
		return
	}
	wasUp := h.available.Swap(false)
	if wasUp {
		h.listenerDisconnects.Add(1)
	}
	h.closeAll()
}

// RecordListenerError increments the aggregate listener error counter.
func (h *StreamHub) RecordListenerError() {
	h.listenerErrors.Add(1)
}

// RecordHintSent increments the aggregate hint emission counter.
func (h *StreamHub) RecordHintSent() {
	h.totalHintsSent.Add(1)
}

// Metrics returns a snapshot of aggregate SSE metrics.
func (h *StreamHub) Metrics() StreamMetrics {
	return StreamMetrics{
		ActiveStreams:       h.activeStreams.Load(),
		TotalStreamsOpened:  h.totalStreamsOpened.Load(),
		TotalHintsSent:      h.totalHintsSent.Load(),
		TotalNotifications:  h.totalNotifications.Load(),
		ListenerDisconnects: h.listenerDisconnects.Load(),
		ListenerErrors:      h.listenerErrors.Load(),
	}
}

// Close marks the hub unavailable and terminates all active streams and background refreshes.
func (h *StreamHub) Close() {
	h.cancel()
	h.available.Store(false)
	h.closeAll()
}

func (h *StreamHub) closeAll() {
	h.mu.Lock()
	var toClose []*StreamSub
	for _, cs := range h.consumers {
		h.cancelTimerLocked(cs)
		for sub := range cs.subs {
			toClose = append(toClose, sub)
		}
	}
	h.consumers = make(map[uuid.UUID]*consumerStreamState)
	h.totalSubs = 0
	h.activeStreams.Store(0)
	h.mu.Unlock()

	for _, sub := range toClose {
		sub.forceClose()
	}
}

// Subscribe registers a stream BEFORE scheduling its initial non-locking state query, so no concurrent commit is lost.
func (h *StreamHub) Subscribe(consumerID uuid.UUID) (*StreamSub, error) {
	if !h.available.Load() {
		return nil, ErrStreamUnavailable
	}
	h.mu.Lock()
	if !h.available.Load() {
		h.mu.Unlock()
		return nil, ErrStreamUnavailable
	}
	if h.totalSubs >= h.maxStreamsTotal {
		h.mu.Unlock()
		return nil, ErrStreamLimit
	}
	cs := h.consumers[consumerID]
	if cs == nil {
		cs = &consumerStreamState{subs: make(map[*StreamSub]struct{})}
		h.consumers[consumerID] = cs
	}
	if len(cs.subs) >= h.maxStreamsPerConsumer {
		h.mu.Unlock()
		return nil, ErrStreamLimit
	}
	sub := &StreamSub{
		hub:        h,
		consumerID: consumerID,
		state:      cs,
		hintCh:     make(chan struct{}, 1),
		closedCh:   make(chan struct{}),
	}
	cs.subs[sub] = struct{}{}
	h.totalSubs++
	h.activeStreams.Store(int64(h.totalSubs))
	h.totalStreamsOpened.Add(1)
	startRefresh := h.markDirtyLocked(cs)
	h.mu.Unlock()

	if startRefresh {
		go h.runRefresh(consumerID, cs)
	}
	return sub, nil
}

func (h *StreamHub) unsubscribe(sub *StreamSub) {
	h.mu.Lock()
	defer h.mu.Unlock()
	cs := h.consumers[sub.consumerID]
	if cs == nil || cs != sub.state {
		return
	}
	if _, ok := cs.subs[sub]; !ok {
		return
	}
	delete(cs.subs, sub)
	h.totalSubs--
	h.activeStreams.Store(int64(h.totalSubs))
	if len(cs.subs) == 0 {
		h.cancelTimerLocked(cs)
		// Remove state immediately so any subsequent Subscribe creates a fresh generation isolated from in-flight refreshes.
		delete(h.consumers, sub.consumerID)
	}
}

// Notify triggers a non-blocking, coalesced refresh for consumerID if any stream is attached.
func (h *StreamHub) Notify(consumerID uuid.UUID) {
	h.totalNotifications.Add(1)
	h.mu.Lock()
	cs := h.consumers[consumerID]
	if cs == nil || len(cs.subs) == 0 {
		h.mu.Unlock()
		return
	}
	startRefresh := h.markDirtyLocked(cs)
	h.mu.Unlock()

	if startRefresh {
		go h.runRefresh(consumerID, cs)
	}
}

func (h *StreamHub) markDirtyLocked(cs *consumerStreamState) bool {
	cs.dirty = true
	if cs.refreshing {
		return false
	}
	cs.refreshing = true
	return true
}

func (h *StreamHub) runRefresh(consumerID uuid.UUID, cs *consumerStreamState) {
	for {
		h.mu.Lock()
		if h.consumers[consumerID] != cs || len(cs.subs) == 0 || !h.available.Load() || !cs.dirty {
			cs.refreshing = false
			if h.consumers[consumerID] == cs && len(cs.subs) == 0 {
				delete(h.consumers, consumerID)
			}
			h.mu.Unlock()
			return
		}
		cs.dirty = false
		h.mu.Unlock()

		qctx, cancel := context.WithTimeout(h.ctx, 5*time.Second)
		sched, err := h.fetchSchedule(qctx, consumerID)
		cancel()
		if err != nil {
			if h.ctx.Err() != nil {
				return
			}
			h.mu.Lock()
			stillCurrent := h.consumers[consumerID] == cs
			if stillCurrent {
				cs.refreshing = false
			}
			h.mu.Unlock()
			if stillCurrent {
				h.log.Warn("stream_refresh_failed", zap.Error(err))
				h.closeConsumerState(consumerID, cs)
			}
			return
		}
		h.mu.Lock()
		if h.consumers[consumerID] == cs && len(cs.subs) > 0 && h.available.Load() {
			if !sched.HasDue {
				cs.contentionAttempts = 0
				cs.contentionPending = false
			}
			if !cs.contentionPending {
				h.scheduleDeadlineLocked(consumerID, cs, sched.NextWakeAt, sched.DBNow)
			}
			if sched.HasDue {
				for sub := range cs.subs {
					select {
					case sub.hintCh <- struct{}{}:
					default:
					}
				}
			}
		}
		h.mu.Unlock()
	}
}

func (h *StreamHub) closeConsumerState(consumerID uuid.UUID, cs *consumerStreamState) {
	h.mu.Lock()
	if h.consumers[consumerID] != cs {
		h.mu.Unlock()
		return
	}
	h.cancelTimerLocked(cs)
	var toClose []*StreamSub
	for sub := range cs.subs {
		toClose = append(toClose, sub)
	}
	h.totalSubs -= len(toClose)
	h.activeStreams.Store(int64(h.totalSubs))
	delete(h.consumers, consumerID)
	h.mu.Unlock()

	for _, sub := range toClose {
		sub.forceClose()
	}
}
