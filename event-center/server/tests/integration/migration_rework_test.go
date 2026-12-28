package integration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/czllo/event-center/server/migrations"
)

// TestReworkLegacyIdempotencyQuarantineMigration simulates upgrading a populated 00002 database to 00003: legacy
// unscoped rows (including one carrying a webhook secret) are archived as metadata+digest and removed from the active
// cache, scoped rows and all other data stay intact, the nil-principal constraint rejects new rows, and rollback to 2
// plus re-apply is safe.
func TestReworkLegacyIdempotencyQuarantineMigration(t *testing.T) {
	ctx := context.Background()
	admin := testApp.Pool()
	dbName := "legacy_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16]
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+dbName); err != nil {
		t.Fatalf("create temp database: %v", err)
	}
	cfg := admin.Config().Copy()
	cfg.ConnConfig.Database = dbName
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("open temp database: %v", err)
	}
	t.Cleanup(pool.Close)
	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	if err := goose.SetDialect("postgres"); err != nil {
		t.Fatal(err)
	}
	goose.SetBaseFS(migrations.FS)
	if err := goose.UpToContext(ctx, db, ".", 2); err != nil {
		t.Fatalf("migrate to 2: %v", err)
	}

	realPrincipal := uuid.New()
	secretBody := []byte(`{"source_id":"src-1","webhook_secret":"whsec_LEGACY_SECRET"}`)
	normalBody := []byte(`{"ok":true}`)
	realBody := []byte(`{"ok":"post-00002"}`)
	if _, err := pool.Exec(ctx, `INSERT INTO idempotency_keys(principal_id,key,method,path,request_hash,status,content_type,response_body) VALUES
		('00000000-0000-0000-0000-000000000000','legacy-secret','POST','/api/v1/sources','h1',201,'application/json',$1),
		('00000000-0000-0000-0000-000000000000','legacy-normal','POST','/api/v1/consumers','h2',201,'application/json',$2),
		($3,'legacy-secret','POST','/api/v1/consumers','h3',201,'application/json',$4)`, secretBody, normalBody, realPrincipal, realBody); err != nil {
		t.Fatalf("seed pre-00003 rows: %v", err)
	}
	// Seed another domain table to prove the upgrade does not delete unrelated actual data.
	srcID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO sources(id,name,kind,provider,status) VALUES($1,'keep-me','webhook','generic','active')`, srcID); err != nil {
		t.Fatalf("seed source: %v", err)
	}

	if err := goose.UpToContext(ctx, db, ".", 3); err != nil {
		t.Fatalf("migrate to 3: %v", err)
	}

	// Active cache: only the modern principal-scoped row remains, intact.
	var active int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM idempotency_keys`).Scan(&active); err != nil || active != 1 {
		t.Fatalf("active idempotency rows = %d, err=%v; want 1", active, err)
	}
	var gotBody []byte
	if err := pool.QueryRow(ctx, `SELECT response_body FROM idempotency_keys WHERE principal_id=$1 AND key='legacy-secret'`, realPrincipal).Scan(&gotBody); err != nil {
		t.Fatalf("scoped row missing: %v", err)
	}
	if string(gotBody) != string(realBody) {
		t.Fatalf("scoped row mutated: %s", gotBody)
	}
	var leaked int
	if err := pool.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM idempotency_keys WHERE position(convert_to('whsec_LEGACY_SECRET','UTF8') in response_body) > 0) +
		(SELECT count(*) FROM idempotency_legacy_archive WHERE row_to_json(idempotency_legacy_archive)::text LIKE '%whsec_LEGACY_SECRET%')`).Scan(&leaked); err != nil || leaked != 0 {
		t.Fatalf("legacy secret leaked into database after upgrade: count=%d err=%v", leaked, err)
	}

	// Archive: both legacy rows preserved as metadata + SHA-256 digest, no raw response_body column.
	var archived int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM idempotency_legacy_archive WHERE reason='unscoped_legacy_cache_quarantined'`).Scan(&archived); err != nil || archived != 2 {
		t.Fatalf("archived rows = %d, err=%v; want 2", archived, err)
	}
	sum := sha256.Sum256(secretBody)
	var digest string
	var size int
	if err := pool.QueryRow(ctx, `SELECT response_sha256, response_bytes FROM idempotency_legacy_archive WHERE key='legacy-secret'`).Scan(&digest, &size); err != nil {
		t.Fatalf("archive row missing: %v", err)
	}
	if digest != hex.EncodeToString(sum[:]) || size != len(secretBody) {
		t.Fatalf("archive digest/size = %s/%d, want %s/%d", digest, size, hex.EncodeToString(sum[:]), len(secretBody))
	}
	var bodyColumn bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='idempotency_legacy_archive' AND column_name='response_body')`).Scan(&bodyColumn); err != nil || bodyColumn {
		t.Fatalf("archive must not keep response_body (exists=%v err=%v)", bodyColumn, err)
	}
	var keptSource string
	if err := pool.QueryRow(ctx, `SELECT name FROM sources WHERE id=$1`, srcID).Scan(&keptSource); err != nil || keptSource != "keep-me" {
		t.Fatalf("unrelated source data lost: %q err=%v", keptSource, err)
	}

	// No new nil-principal row may enter the active cache.
	_, err = pool.Exec(ctx, `INSERT INTO idempotency_keys(principal_id,key,method,path,request_hash,status,content_type,response_body)
		VALUES('00000000-0000-0000-0000-000000000000','new-unscoped','POST','/x','h',200,'application/json','{}')`)
	pgErr, ok := err.(*pgconn.PgError)
	if !ok || pgErr.Code != "23514" {
		t.Fatalf("nil principal insert error = %v, want check violation 23514", err)
	}

	// Rollback to schema 2 removes only the guard; data and archive remain. Re-applying 3 is safe and idempotent.
	if err := goose.DownToContext(ctx, db, ".", 2); err != nil {
		t.Fatalf("down to 2: %v", err)
	}
	var constraint bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='idempotency_keys_principal_not_nil')`).Scan(&constraint); err != nil || constraint {
		t.Fatalf("constraint still present after down: %v err=%v", constraint, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM idempotency_legacy_archive`).Scan(&archived); err != nil || archived != 2 {
		t.Fatalf("archive lost on down: %d err=%v", archived, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM sources WHERE id=$1`, srcID).Scan(&active); err != nil || active != 1 {
		t.Fatalf("source lost on down: %d err=%v", active, err)
	}
	if err := goose.UpToContext(ctx, db, ".", 3); err != nil {
		t.Fatalf("re-apply 3: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM idempotency_legacy_archive`).Scan(&archived); err != nil || archived != 2 {
		t.Fatalf("archive after re-apply: %d err=%v", archived, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM idempotency_keys WHERE principal_id=$1`, realPrincipal).Scan(&active); err != nil || active != 1 {
		t.Fatalf("scoped row after re-apply: %d err=%v", active, err)
	}
}
