package app

import (
	"context"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/httpapi"
)

const (
	deliverySignalChannel     = "delivery_signals"
	deliveryContentionChannel = "delivery_contention"
	listenerMinBackoff        = 150 * time.Millisecond
	listenerMaxBackoff        = 3 * time.Second
	notifyQueueWarnLevel      = 0.5
)

// signalListener maintains one dedicated PostgreSQL session (outside pgxpool) executing LISTEN delivery_signals.
type signalListener struct {
	dsn string
	hub *httpapi.StreamHub
	log *zap.Logger

	gateMu        sync.Mutex
	reconnectGate <-chan struct{}

	wg sync.WaitGroup
}

// SetReconnectGate blocks reconnect attempts while gate is open (used by integration tests to observe 503 deterministically).
func (l *signalListener) SetReconnectGate(gate <-chan struct{}) {
	l.gateMu.Lock()
	l.reconnectGate = gate
	l.gateMu.Unlock()
}

func (l *signalListener) getReconnectGate() <-chan struct{} {
	l.gateMu.Lock()
	g := l.reconnectGate
	l.gateMu.Unlock()
	return g
}

func newSignalListener(dsn string, hub *httpapi.StreamHub, log *zap.Logger) *signalListener {
	if log == nil {
		log = zap.NewNop()
	}
	return &signalListener{dsn: dsn, hub: hub, log: log}
}

// Start attempts the initial LISTEN synchronously so the instance is ready before serving SSE streams,
// then keeps listening and reconnecting in the background until ctx is canceled.
func (l *signalListener) Start(ctx context.Context) {
	connCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	conn, err := l.connectAndListen(connCtx)
	cancel()
	if err != nil {
		l.hub.RecordListenerError()
		l.log.Warn("signal_listener_initial_connect_failed", zap.Error(err))
		l.hub.SetAvailable(false)
	} else {
		l.hub.SetAvailable(true)
	}
	l.wg.Add(1)
	go l.loop(ctx, conn)
}

func (l *signalListener) Wait() {
	l.wg.Wait()
}

func (l *signalListener) connectAndListen(ctx context.Context) (*pgx.Conn, error) {
	conn, err := pgx.Connect(ctx, l.dsn)
	if err != nil {
		return nil, err
	}
	l.checkQueueUsage(ctx, conn)
	if _, err := conn.Exec(ctx, "LISTEN "+deliveryContentionChannel); err != nil {
		_ = conn.Close(context.Background())
		return nil, err
	}
	if _, err := conn.Exec(ctx, "LISTEN "+deliverySignalChannel); err != nil {
		_ = conn.Close(context.Background())
		return nil, err
	}
	return conn, nil
}

func (l *signalListener) checkQueueUsage(ctx context.Context, conn *pgx.Conn) {
	var usage float64
	if err := conn.QueryRow(ctx, "SELECT pg_notification_queue_usage()").Scan(&usage); err != nil {
		return
	}
	if usage >= notifyQueueWarnLevel {
		l.log.Warn("pg_notification_queue_high", zap.Float64("usage", usage))
	}
}

func (l *signalListener) loop(ctx context.Context, initial *pgx.Conn) {
	defer l.wg.Done()
	conn := initial
	backoff := listenerMinBackoff
	defer func() {
		if conn != nil {
			_ = conn.Close(context.Background())
		}
	}()

	for {
		if ctx.Err() != nil {
			return
		}
		if conn == nil {
			if gate := l.getReconnectGate(); gate != nil {
				select {
				case <-ctx.Done():
					return
				case <-gate:
				}
			}
			cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			c, err := l.connectAndListen(cctx)
			cancel()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				l.hub.RecordListenerError()
				l.hub.SetAvailable(false)
				l.log.Warn("signal_listener_reconnect_failed", zap.Error(err))
				wait := time.Duration(float64(backoff) * (0.8 + rand.Float64()*0.4))
				timer := time.NewTimer(wait)
				select {
				case <-ctx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
				backoff *= 2
				if backoff > listenerMaxBackoff {
					backoff = listenerMaxBackoff
				}
				continue
			}
			conn = c
			backoff = listenerMinBackoff
			l.hub.SetAvailable(true)
			l.log.Info("signal_listener_connected")
		}

		notif, err := conn.WaitForNotification(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			l.hub.RecordListenerError()
			l.hub.SetAvailable(false)
			l.log.Warn("signal_listener_disconnected", zap.Error(err))
			_ = conn.Close(context.Background())
			conn = nil
			continue
		}
		if notif == nil {
			continue
		}
		if notif.Channel != deliverySignalChannel && notif.Channel != deliveryContentionChannel {
			continue
		}
		consumerID, parseErr := uuid.Parse(notif.Payload)
		if parseErr != nil {
			l.log.Warn("signal_listener_invalid_payload")
			continue
		}
		if notif.Channel == deliveryContentionChannel {
			l.hub.ScheduleContentionRetry(consumerID)
		} else {
			l.hub.Notify(consumerID)
		}
	}
}
