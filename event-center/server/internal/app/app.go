// Package app wires configuration, PostgreSQL, migrations, background workers and the HTTP server for one process.
package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/database"
	"github.com/czllo/event-center/server/internal/httpapi"
	"github.com/czllo/event-center/server/internal/observability"
	"github.com/czllo/event-center/server/internal/store"
	"github.com/czllo/event-center/server/internal/watcher"
	"github.com/czllo/event-center/server/internal/worker"
)

// App is one running Event Center instance.
type App struct {
	cfg          config.Config
	log          *zap.Logger
	pool         *pgxpool.Pool
	worker       *worker.Manager
	hub          *httpapi.StreamHub
	listener     *signalListener
	listenCancel context.CancelFunc
	router       *http.Server
}

// New opens PostgreSQL, applies migrations, starts River workers and builds the HTTP surface.
func New(ctx context.Context, cfg config.Config, log *zap.Logger) (*App, error) {
	pool, err := database.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if err := database.Migrate(ctx, pool); err != nil {
		pool.Close()
		return nil, err
	}
	st := store.New(pool)
	ws := &watcher.Service{Store: st, Client: watcher.NewClient(cfg.GitHubAPIBaseURL, cfg.GitHubToken)}
	// Events produced by a watcher check are persisted and enqueued for dispatch in the same transaction.
	var wm *worker.Manager
	ws.EmitEvents = func(ctx context.Context, sourceID uuid.UUID, events []watcher.NewEvent, baseURI string, known, knownPre []int64, etag *string, checkedAt, next time.Time) error {
		tx, err := pool.Begin(ctx)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		for _, ev := range events {
			row := store.EventRow{ID: uuid.New(), SourceID: sourceID, ExternalID: ev.ExternalID, Type: ev.Type, Subject: ev.Subject, Payload: ev.Payload, SourceURI: ev.SourceURI, OccurredAt: ev.OccurredAt}
			stored, created, err := st.InsertEventTx(ctx, tx, row)
			if err != nil {
				return err
			}
			if created && wm != nil {
				if err := wm.EnqueueDispatchTx(ctx, tx, stored.ID); err != nil {
					return err
				}
			}
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
		return st.UpdateWatcherCheck(ctx, sourceID, known, knownPre, etag, checkedAt, next, nil)
	}
	wm, err = worker.New(ctx, pool, st, cfg, log, ws)
	if err != nil {
		pool.Close()
		return nil, err
	}
	srv := httpapi.NewServer(cfg, log, st, wm, ws, pool)
	srv.SetMetrics(wm.Metrics())
	hub := httpapi.NewStreamHub(st, log)
	srv.SetStreamHub(hub)
	listenCtx, listenCancel := context.WithCancel(context.Background())
	listener := newSignalListener(cfg.DatabaseURL, hub, log)
	listener.Start(listenCtx)
	router := httpapi.NewRouter(httpapi.Dependencies{Logger: log, Server: srv})
	a := &App{
		cfg: cfg, log: log, pool: pool, worker: wm, hub: hub, listener: listener, listenCancel: listenCancel,
		router: &http.Server{Addr: cfg.HTTPAddr, Handler: router, ReadHeaderTimeout: 10 * time.Second},
	}
	return a, nil
}

// Pool exposes the database pool (tests and maintenance commands).
func (a *App) Pool() *pgxpool.Pool { return a.pool }

// Handler returns the HTTP handler.
func (a *App) Handler() http.Handler { return a.router.Handler }

// MetricsSnapshot returns aggregate intake, dispatch, cleanup and raw-access counters without payload content.
func (a *App) MetricsSnapshot() observability.Snapshot {
	if a.worker == nil {
		return observability.Snapshot{}
	}
	return a.worker.Metrics().Snapshot()
}

// SetSignalReconnectGate pauses signal listener reconnects while gate is open (for deterministic outage tests).
func (a *App) SetSignalReconnectGate(gate <-chan struct{}) {
	if a.listener != nil {
		a.listener.SetReconnectGate(gate)
	}
}

// Run serves until ctx is cancelled or the listener fails, then shuts down gracefully.
func (a *App) Run(ctx context.Context) error {
	errCh := make(chan error, 1)
	go func() { errCh <- a.router.ListenAndServe() }()
	a.log.Info("server_started", zap.String("addr", a.cfg.HTTPAddr), zap.String("env", a.cfg.Env))
	select {
	case <-ctx.Done():
		a.stopStreams()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), a.cfg.ShutdownTimeout)
		defer cancel()
		err := a.router.Shutdown(shutdownCtx)
		a.Close()
		return err
	case err := <-errCh:
		a.Close()
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func (a *App) stopStreams() {
	if a.listenCancel != nil {
		a.listenCancel()
		a.listenCancel = nil
	}
	if a.hub != nil {
		a.hub.Close()
	}
	if a.listener != nil {
		a.listener.Wait()
		a.listener = nil
	}
}

// Close stops SSE streams, River and releases the database pool.
func (a *App) Close() {
	a.stopStreams()
	if a.worker != nil {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		a.worker.Stop(stopCtx)
		cancel()
		a.worker = nil
	}
	if a.pool != nil {
		a.pool.Close()
	}
}

var _ = json.Marshal
var _ = pgx.ErrNoRows
