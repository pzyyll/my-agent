// Package app wires configuration, PostgreSQL, migrations, background workers and the HTTP server for one process.
package app

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/database"
	"github.com/czllo/event-center/server/internal/httpapi"
)

// App is one running Event Center instance.
type App struct {
	cfg    config.Config
	log    *zap.Logger
	pool   *pgxpool.Pool
	router *http.Server
}

// New opens PostgreSQL, applies migrations and builds the HTTP surface.
func New(ctx context.Context, cfg config.Config, log *zap.Logger) (*App, error) {
	pool, err := database.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if err := database.Migrate(ctx, pool); err != nil {
		pool.Close()
		return nil, err
	}
	router := httpapi.NewRouter(httpapi.Dependencies{Logger: log, Ready: pool.Ping})
	a := &App{
		cfg:  cfg,
		log:  log,
		pool: pool,
		router: &http.Server{
			Addr:              cfg.HTTPAddr,
			Handler:           router,
			ReadHeaderTimeout: 10 * time.Second,
		},
	}
	return a, nil
}

// Pool exposes the database pool (tests and background components).
func (a *App) Pool() *pgxpool.Pool { return a.pool }

// Handler returns the HTTP handler.
func (a *App) Handler() http.Handler { return a.router.Handler }

// Run serves until ctx is cancelled or the listener fails, then shuts down gracefully.
func (a *App) Run(ctx context.Context) error {
	errCh := make(chan error, 1)
	go func() { errCh <- a.router.ListenAndServe() }()
	a.log.Info("server_started", zap.String("addr", a.cfg.HTTPAddr), zap.String("env", a.cfg.Env))
	select {
	case <-ctx.Done():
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

// Close releases the database pool.
func (a *App) Close() {
	if a.pool != nil {
		a.pool.Close()
	}
}
