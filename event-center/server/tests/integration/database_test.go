package integration

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/wait"

	"github.com/czllo/event-center/server/internal/database"
	"github.com/czllo/event-center/server/internal/httpapi"
)

// startPostgres launches a real PostgreSQL container for one test and returns its pool.
func startPostgres(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	ctx := context.Background()
	container, err := postgres.Run(ctx, "postgres:18-alpine",
		postgres.WithDatabase("eventcenter"),
		postgres.WithUsername("eventcenter"),
		postgres.WithPassword("eventcenter"),
		testcontainers.WithWaitStrategy(wait.ForLog("database system is ready to accept connections").WithOccurrence(2).WithStartupTimeout(90*time.Second)),
	)
	if err != nil {
		t.Fatalf("start postgres container: %v", err)
	}
	t.Cleanup(func() { _ = container.Terminate(context.Background()) })
	dsn, err := container.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		t.Fatalf("postgres connection string: %v", err)
	}
	pool, err := database.Open(ctx, dsn)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool, dsn
}

func TestDatabaseReady(t *testing.T) {
	pool, _ := startPostgres(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := database.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate fresh database: %v", err)
	}
	// A fresh migrated database satisfies the readiness check.
	router := httpapi.NewRouter(httpapi.Dependencies{Ready: pool.Ping})
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /readyz after migration = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	// Tables exist and migrations are idempotent.
	if err := database.Migrate(ctx, pool); err != nil {
		t.Fatalf("second migrate: %v", err)
	}
	for _, table := range []string{"sources", "events", "deliveries", "river_job"} {
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name=$1)`, table).Scan(&exists); err != nil || !exists {
			t.Fatalf("table %s missing after migration (err=%v)", table, err)
		}
	}
	// An unavailable pool makes readiness fail with 503.
	closed, err := database.Open(ctx, "postgres://eventcenter:eventcenter@127.0.0.1:1/eventcenter?sslmode=disable&connect_timeout=1")
	if err == nil {
		closed.Close()
	}
	bad := httpapi.NewRouter(httpapi.Dependencies{Ready: func(context.Context) error { return context.DeadlineExceeded }})
	rec = httptest.NewRecorder()
	bad.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("GET /readyz with failing dependency = %d, want 503", rec.Code)
	}
}
