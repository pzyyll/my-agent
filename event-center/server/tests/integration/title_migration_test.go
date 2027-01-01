package integration

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestSubscriptionTitleMigrationBackfillsAndEnforcesConstraints(t *testing.T) {
	dbName, pool := ghTempDB(t)
	ghMigrateTo(t, pool, 11)
	ctx := context.Background()

	consumerID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO consumers(id, name, status) VALUES($1, $2, 'active')`, consumerID, "title-migration-"+uuid.NewString()[:8]); err != nil {
		t.Fatalf("seed consumer: %v", err)
	}

	longCJK := strings.Repeat("界", 150)
	longAstral := strings.Repeat("😀", 130)
	cases := []struct {
		name       string
		sourceName string
		want       string
	}{
		{"plain", "Acme Production", "Acme Production"},
		{"trim and controls", "  Acme\tTeam\nOps  ", "Acme Team Ops"},
		{"long CJK truncated", longCJK, strings.Repeat("界", 120)},
		{"long astral truncated", longAstral, strings.Repeat("😀", 120)},
		{"truncation trims trailing space", strings.Repeat("x", 119) + "   tail", strings.Repeat("x", 119)},
		{"whitespace only fallback", "   \t\n  ", "Subscription"},
		{"control only fallback", "\x01\x1f\x7f", "Subscription"},
	}
	type seeded struct {
		name, want string
		sourceID   uuid.UUID
		subID      uuid.UUID
	}
	var rows []seeded
	for i, tc := range cases {
		sourceID := uuid.New()
		subID := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO sources(id, name, kind, provider) VALUES($1, $2, 'webhook', 'generic')`, sourceID, tc.sourceName); err != nil {
			t.Fatalf("%s seed source: %v", tc.name, err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO subscriptions(id, consumer_id, source_id, enabled, filter, scope_mode)
			VALUES($1, $2, $3, $4, '{"types":["deploy.finished"]}'::jsonb, 'current')`, subID, consumerID, sourceID, i%2 == 0); err != nil {
			t.Fatalf("%s seed subscription: %v", tc.name, err)
		}
		rows = append(rows, seeded{name: tc.name, want: tc.want, sourceID: sourceID, subID: subID})
	}

	ghMigrateTo(t, pool, 12)

	for _, row := range rows {
		var title string
		if err := pool.QueryRow(ctx, `SELECT title FROM subscriptions WHERE id = $1`, row.subID).Scan(&title); err != nil {
			t.Fatalf("%s read migrated title: %v", row.name, err)
		}
		if title != row.want {
			t.Fatalf("%s title = %q, want %q", row.name, title, row.want)
		}
	}

	// The column is NOT NULL and rejects invalid stored titles.
	validSource := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO sources(id, name, kind, provider) VALUES($1, 'constraint-source', 'webhook', 'generic')`, validSource); err != nil {
		t.Fatalf("seed constraint source: %v", err)
	}
	validTitle := strings.Repeat("😀", 120)
	if _, err := pool.Exec(ctx, `
		INSERT INTO subscriptions(id, consumer_id, source_id, title)
		VALUES($1, $2, $3, $4)`, uuid.New(), consumerID, validSource, validTitle); err != nil {
		t.Fatalf("valid 120 code point title rejected: %v", err)
	}
	invalid := []struct {
		name  string
		query string
		args  []any
	}{
		{"missing title", `INSERT INTO subscriptions(id, consumer_id, source_id) VALUES($1, $2, $3)`, []any{uuid.New(), consumerID, validSource}},
		{"null title", `INSERT INTO subscriptions(id, consumer_id, source_id, title) VALUES($1, $2, $3, NULL)`, []any{uuid.New(), consumerID, validSource}},
		{"empty title", `INSERT INTO subscriptions(id, consumer_id, source_id, title) VALUES($1, $2, $3, $4)`, []any{uuid.New(), consumerID, validSource, ""}},
		{"over 121 ascii", `INSERT INTO subscriptions(id, consumer_id, source_id, title) VALUES($1, $2, $3, $4)`, []any{uuid.New(), consumerID, validSource, strings.Repeat("a", 121)}},
		{"over 121 astral", `INSERT INTO subscriptions(id, consumer_id, source_id, title) VALUES($1, $2, $3, $4)`, []any{uuid.New(), consumerID, validSource, strings.Repeat("😀", 121)}},
		{"newline title", `INSERT INTO subscriptions(id, consumer_id, source_id, title) VALUES($1, $2, $3, $4)`, []any{uuid.New(), consumerID, validSource, "a\nb"}},
		{"DEL title", `INSERT INTO subscriptions(id, consumer_id, source_id, title) VALUES($1, $2, $3, $4)`, []any{uuid.New(), consumerID, validSource, "a\x7fb"}},
	}
	for _, tc := range invalid {
		if _, err := pool.Exec(ctx, tc.query, tc.args...); err == nil {
			t.Fatalf("%s was accepted by database constraints", tc.name)
		}
	}

	// Migrated legacy rows expose their backfilled title through the API.
	_, srv, admin := ghStartTempApp(t, dbName)
	resp, data := ghCall(t, srv.URL, http.MethodGet, "/api/v1/subscriptions/"+rows[1].subID.String(), admin, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET migrated subscription: %d %s", resp.StatusCode, data)
	}
	sub := decode(t, data)
	if sub["title"] != rows[1].want {
		t.Fatalf("migrated API title = %v, want %q", sub["title"], rows[1].want)
	}
	if sub["instructions"] != "" || sub["instructions_revision"] != float64(0) || sub["instructions_updated_by"] != "legacy" {
		t.Fatalf("migrated subscription instructions changed: %v", sub)
	}
}
