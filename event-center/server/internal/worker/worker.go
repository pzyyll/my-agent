// Package worker runs River background jobs: delivery dispatch, watcher sweep and retention cleanup.
package worker

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/observability"
	"github.com/czllo/event-center/server/internal/store"
	"github.com/czllo/event-center/server/internal/watcher"
)

// DispatchArgs is the River job carrying an event id to fan out to matching subscriptions.
type DispatchArgs struct {
	EventID uuid.UUID `json:"event_id"`
}

// Kind implements river.JobArgs.
func (DispatchArgs) Kind() string { return "event_dispatch" }

// DispatchWorker creates deliveries for an event in one transaction.
type DispatchWorker struct {
	river.WorkerDefaults[DispatchArgs]
	Store       *store.Store
	MaxAttempts int
	Log         *zap.Logger
	Metrics     *observability.Metrics
}

// Work implements river.Worker.
func (w *DispatchWorker) Work(ctx context.Context, job *river.Job[DispatchArgs]) error {
	created, err := w.Store.DispatchEvent(ctx, job.Args.EventID, w.MaxAttempts)
	if err != nil {
		w.Metrics.RecordDispatchError()
		if w.Log != nil {
			w.Log.Warn("dispatch_failed", zap.String("event_id", job.Args.EventID.String()), zap.String("error", err.Error()))
		}
		return err
	}
	if len(created) == 0 {
		w.Metrics.RecordUnmatchedEvent()
	}
	return nil
}

// WatcherSweepArgs is the periodic argument-less watcher sweep job.
type WatcherSweepArgs struct{}

// Kind implements river.JobArgs.
func (WatcherSweepArgs) Kind() string { return "watcher_sweep" }

// WatcherSweepWorker checks due watchers.
type WatcherSweepWorker struct {
	river.WorkerDefaults[WatcherSweepArgs]
	Watcher *watcher.Service
}

// Work implements river.Worker.
func (w *WatcherSweepWorker) Work(ctx context.Context, _ *river.Job[WatcherSweepArgs]) error {
	_, err := w.Watcher.SweepDue(ctx)
	if err != nil && !errors.Is(err, context.Canceled) {
		return err
	}
	return nil
}

// CleanupArgs is the periodic retention job.
type CleanupArgs struct{}

// Kind implements river.JobArgs.
func (CleanupArgs) Kind() string { return "delivery_cleanup" }

// CleanupWorker deletes acknowledged deliveries past retention and expired GitHub raw bodies in bounded batches.
type CleanupWorker struct {
	river.WorkerDefaults[CleanupArgs]
	Store     *store.Store
	Retention time.Duration
	Metrics   *observability.Metrics
	Log       *zap.Logger
}

// Work implements river.Worker.
func (w *CleanupWorker) Work(ctx context.Context, _ *river.Job[CleanupArgs]) error {
	if _, err := w.Store.DeleteAcknowledgedBefore(ctx, time.Now().UTC().Add(-w.Retention)); err != nil {
		w.cleanupFailed("deliveries", err)
		return err
	}
	deleted, err := w.Store.DeleteExpiredGitHubRawEvents(ctx, 500)
	if err != nil {
		w.cleanupFailed("github_raw_events", err)
		return err
	}
	w.Metrics.AddRawBodiesDeleted(deleted)
	if err := w.Store.CleanupExpiredAuthState(ctx); err != nil {
		w.cleanupFailed("auth_state", err)
		return err
	}
	return nil
}

func (w *CleanupWorker) cleanupFailed(stage string, err error) {
	w.Metrics.RecordCleanupFailure()
	if w.Log != nil {
		w.Log.Warn("cleanup_failed", zap.String("stage", stage), zap.String("error", err.Error()))
	}
}

// Manager owns the River client and exposes tx-scoped enqueue helpers.
type Manager struct {
	Client      *river.Client[pgx.Tx]
	store       *store.Store
	maxAttempts int
	metrics     *observability.Metrics
}

// New builds and starts the River client.
func New(ctx context.Context, pool *pgxpool.Pool, st *store.Store, cfg config.Config, log *zap.Logger, watcherSvc *watcher.Service) (*Manager, error) {
	metrics := observability.New()
	workers := river.NewWorkers()
	river.AddWorker(workers, &DispatchWorker{Store: st, MaxAttempts: cfg.MaxAttempts, Log: log, Metrics: metrics})
	river.AddWorker(workers, &WatcherSweepWorker{Watcher: watcherSvc})
	river.AddWorker(workers, &CleanupWorker{Store: st, Retention: cfg.AcknowledgedRetention, Metrics: metrics, Log: log})
	periodic := []*river.PeriodicJob{
		river.NewPeriodicJob(river.PeriodicInterval(cfg.WatcherPollInterval), func() (river.JobArgs, *river.InsertOpts) { return &WatcherSweepArgs{}, nil }, nil),
		river.NewPeriodicJob(river.PeriodicInterval(cfg.CleanupInterval), func() (river.JobArgs, *river.InsertOpts) { return &CleanupArgs{}, nil }, nil),
	}
	client, err := river.NewClient(riverpgxv5.New(pool), &river.Config{
		Queues: map[string]river.QueueConfig{river.QueueDefault: {MaxWorkers: 8}},
		Workers: workers,
		PeriodicJobs: periodic,
		FetchPollInterval: 100 * time.Millisecond,
	})
	if err != nil {
		return nil, err
	}
	if err := client.Start(ctx); err != nil {
		return nil, err
	}
	return &Manager{Client: client, store: st, maxAttempts: cfg.MaxAttempts, metrics: metrics}, nil
}

// Metrics returns the process-local intake/dispatch/cleanup counters shared with the HTTP layer.
func (m *Manager) Metrics() *observability.Metrics {
	if m == nil {
		return nil
	}
	return m.metrics
}

// Stop gracefully stops River.
func (m *Manager) Stop(ctx context.Context) { _ = m.Client.Stop(ctx) }

// EnqueueDispatchTx inserts a dispatch job in tx (same transaction as the event row).
func (m *Manager) EnqueueDispatchTx(ctx context.Context, tx pgx.Tx, eventID uuid.UUID) error {
	_, err := m.Client.InsertTx(ctx, tx, DispatchArgs{EventID: eventID}, nil)
	return err
}
