package integration

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestInstructionsMigrationLegacyData upgrades a populated schema-10 database to migration 11 and verifies that
// existing subscriptions keep their data with empty instructions, revision 0, the creation time as the initial
// instructions timestamp, source legacy, no fabricated history rows, and the same defaults in the HTTP response.
func TestInstructionsMigrationLegacyData(t *testing.T) {
	dbName, pool := ghTempDB(t)
	ghMigrateTo(t, pool, 10)
	ctx := context.Background()

	consumerID := uuid.New()
	sourceID := uuid.New()
	subID := uuid.New()
	createdAt := time.Date(2025, 3, 4, 5, 6, 7, 123456000, time.UTC)
	suffix := uuid.NewString()[:8]
	if _, err := pool.Exec(ctx, `INSERT INTO consumers(id, name, status) VALUES($1, $2, 'active')`, consumerID, "si-legacy-"+suffix); err != nil {
		t.Fatalf("seed legacy consumer: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO sources(id, name, kind, provider) VALUES($1, $2, 'webhook', 'generic')`, sourceID, "si-legacy-source-"+suffix); err != nil {
		t.Fatalf("seed legacy source: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO subscriptions(id, consumer_id, source_id, enabled, filter, scope_mode, created_at, updated_at)
		VALUES($1, $2, $3, true, '{"types":["deploy.finished"]}'::jsonb, 'current', $4, $4)`,
		subID, consumerID, sourceID, createdAt); err != nil {
		t.Fatalf("seed legacy subscription: %v", err)
	}

	ghMigrateTo(t, pool, 11)

	var instructions string
	var revision int64
	var updatedAt time.Time
	var updatedBy string
	if err := pool.QueryRow(ctx, `
		SELECT instructions, instructions_revision, instructions_updated_at, instructions_updated_by
		FROM subscriptions WHERE id = $1`, subID).Scan(&instructions, &revision, &updatedAt, &updatedBy); err != nil {
		t.Fatalf("read migrated legacy subscription: %v", err)
	}
	if instructions != "" {
		t.Fatalf("legacy instructions = %q, want empty", instructions)
	}
	if revision != 0 {
		t.Fatalf("legacy instructions_revision = %d, want 0", revision)
	}
	if !updatedAt.Equal(createdAt) {
		t.Fatalf("legacy instructions_updated_at = %v, want created_at %v", updatedAt, createdAt)
	}
	if updatedBy != "legacy" {
		t.Fatalf("legacy instructions_updated_by = %q, want legacy", updatedBy)
	}
	var historyCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM subscription_instruction_revisions WHERE subscription_id = $1`, subID).Scan(&historyCount); err != nil {
		t.Fatalf("count legacy instruction history: %v", err)
	}
	if historyCount != 0 {
		t.Fatalf("legacy migration fabricated %d history rows", historyCount)
	}

	// The HTTP response exposes the same legacy defaults after migration.
	_, srv, admin := ghStartTempApp(t, dbName)
	resp, data := ghCall(t, srv.URL, http.MethodGet, "/api/v1/subscriptions/"+subID.String(), admin, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET legacy subscription: %d %s", resp.StatusCode, data)
	}
	sub := decode(t, data)
	at := siAssertSubFields(t, sub, "", 0, "legacy")
	if !at.Equal(createdAt) {
		t.Fatalf("legacy API instructions_updated_at = %v, want %v", at, createdAt)
	}
	if sub["id"] != subID.String() {
		t.Fatalf("legacy API id = %v, want %s", sub["id"], subID)
	}
}
