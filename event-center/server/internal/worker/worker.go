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
}

// Work implements river.Worker.
func (w *DispatchWorker) Work(ctx context.Context, job *river.Job[DispatchArgs]) error {
	_, err := w.Store.DispatchEvent(ctx, job.Args.EventID, w.MaxAttempts)
	if err != nil && w.Log != nil {
		w.Log.Warn("dispatch_failed", zap.String("event_id", job.Args.EventID.String()), zap.String("error", err.Error()))
	}
	return err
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

// CleanupWorker deletes acknowledged deliveries past retention.
type CleanupWorker struct {
	river.WorkerDefaults[CleanupArgs]
	Store    *store.Store
	Retention time.Duration
}

// Work implements river.Worker.
func (w *CleanupWorker) Work(ctx context.Context, _ *river.Job[CleanupArgs]) error {
	if _, err := w.Store.DeleteAcknowledgedBefore(ctx, time.Now().UTC().Add(-w.Retention)); err != nil {
		return err
	}
	return w.Store.CleanupExpiredAuthState(ctx)
}

// Manager owns the River client and exposes tx-scoped enqueue helpers.
type Manager struct {
	Client      *river.Client[pgx.Tx]
	store       *store.Store
	maxAttempts int
}

// New builds and starts the River client.
func New(ctx context.Context, pool *pgxpool.Pool, st *store.Store, cfg config.Config, log *zap.Logger, watcherSvc *watcher.Service) (*Manager, error) {
	workers := river.NewWorkers()
	river.AddWorker(workers, &DispatchWorker{Store: st, MaxAttempts: cfg.MaxAttempts, Log: log})
	river.AddWorker(workers, &WatcherSweepWorker{Watcher: watcherSvc})
	river.AddWorker(workers, &CleanupWorker{Store: st, Retention: cfg.AcknowledgedRetention})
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
	return &Manager{Client: client, store: st, maxAttempts: cfg.MaxAttempts}, nil
}

// Stop gracefully stops River.
func (m *Manager) Stop(ctx context.Context) { _ = m.Client.Stop(ctx) }

// EnqueueDispatchTx inserts a dispatch job in tx (same transaction as the event row).
func (m *Manager) EnqueueDispatchTx(ctx context.Context, tx pgx.Tx, eventID uuid.UUID) error {
	_, err := m.Client.InsertTx(ctx, tx, DispatchArgs{EventID: eventID}, nil)
	return err
}
