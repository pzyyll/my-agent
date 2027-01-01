package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/app"
	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/store"
	"github.com/czllo/event-center/server/migrations"
)

const (
	ghScopeLegacyV1 = "legacy_v1"
	ghScopeLegacyV2 = "legacy_v2"
	ghScopeCurrent  = "current"
)

var ghMasterKey = bytes.Repeat([]byte{7}, 32)

// ---- HTTP / JSON helpers (work against the shared server or a temporary instance) ----

func ghCall(t *testing.T, base, method, path, token string, body any, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var reader io.Reader
	var raw []byte
	switch b := body.(type) {
	case []byte:
		raw = b
	case string:
		raw = []byte(b)
	default:
		if body != nil {
			var err error
			raw, err = json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal request body: %v", err)
			}
		}
	}
	if raw != nil {
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, base+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if raw != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp, data
}

func ghCreateSub(t *testing.T, base, admin string, body map[string]any) map[string]any {
	t.Helper()
	if _, ok := body["title"]; !ok {
		copied := make(map[string]any, len(body)+1)
		for k, v := range body {
			copied[k] = v
		}
		copied["title"] = "GitHub test subscription"
		body = copied
	}
	resp, data := ghCall(t, base, http.MethodPost, "/api/v1/subscriptions", admin, body, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription: status %d body %s", resp.StatusCode, data)
	}
	return decode(t, data)
}

func ghGetSub(t *testing.T, base, admin, id string) map[string]any {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodGet, "/api/v1/subscriptions/"+id, admin, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("get subscription %s: status %d body %s", id, resp.StatusCode, data)
	}
	return decode(t, data)
}

func ghPatchSub(t *testing.T, base, admin, id string, body map[string]any) (*http.Response, map[string]any) {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodPatch, "/api/v1/subscriptions/"+id, admin, body, nil)
	var out map[string]any
	if len(data) > 0 {
		_ = json.Unmarshal(data, &out)
	}
	return resp, out
}

func ghIssueKey(t *testing.T, base, admin, label string) string {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodPost, "/api/v1/keys", admin, map[string]any{
		"name": "gh-key-" + label, "scopes": []string{"deliveries:consume"},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create consume key %s: status %d, want 201", label, resp.StatusCode)
	}
	created := decode(t, data)
	if _, ok := created["consumer_id"]; ok {
		t.Fatal("scope-only key creation returned consumer_id")
	}
	return created["key"].(string)
}

func ghCreateConsumerHTTP(t *testing.T, base, admin, name string) (id, key string) {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodPost, "/api/v1/consumers", admin, map[string]any{"name": name}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create consumer %s: %d %s", name, resp.StatusCode, data)
	}
	id = decode(t, data)["id"].(string)
	return id, ghIssueKey(t, base, admin, id)
}

func ghClaim(t *testing.T, base, consumerID, key string) []map[string]any {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodPost, "/api/v1/deliveries/claim", key, map[string]any{"consumer_id": consumerID, "limit": 100, "wait_seconds": 0}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("claim deliveries: %d %s", resp.StatusCode, data)
	}
	rawItems, _ := decode(t, data)["items"].([]any)
	out := make([]map[string]any, 0, len(rawItems))
	for _, it := range rawItems {
		out = append(out, it.(map[string]any))
	}
	return out
}

func ghDeliveries(t *testing.T, base, admin, subID string) []map[string]any {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID+"&limit=100", admin, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list deliveries for %s: %d %s", subID, resp.StatusCode, data)
	}
	rawItems, _ := decode(t, data)["items"].([]any)
	out := make([]map[string]any, 0, len(rawItems))
	for _, it := range rawItems {
		out = append(out, it.(map[string]any))
	}
	return out
}

type ghEventInfo struct {
	ExternalID string
	Type       string
}

func ghEventsByID(t *testing.T, base, admin, sourceID string) map[string]ghEventInfo {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodGet, "/api/v1/events?source_id="+sourceID+"&limit=100", admin, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list events for %s: %d %s", sourceID, resp.StatusCode, data)
	}
	out := map[string]ghEventInfo{}
	for _, raw := range decode(t, data)["items"].([]any) {
		it := raw.(map[string]any)
		out[it["id"].(string)] = ghEventInfo{ExternalID: it["external_id"].(string), Type: it["type"].(string)}
	}
	return out
}

func ghDeliveredExternalIDs(t *testing.T, base, admin, subID string, info map[string]ghEventInfo) map[string]int {
	t.Helper()
	got := map[string]int{}
	for _, d := range ghDeliveries(t, base, admin, subID) {
		evID, _ := d["event_id"].(string)
		ev, ok := info[evID]
		if !ok {
			t.Fatalf("delivery %v references unknown event %q", d["id"], evID)
		}
		got[ev.ExternalID]++
	}
	return got
}

func ghAssertDelivered(t *testing.T, base, admin, subID string, info map[string]ghEventInfo, want ...string) {
	t.Helper()
	got := ghDeliveredExternalIDs(t, base, admin, subID, info)
	if len(got) != len(want) {
		t.Fatalf("subscription %s deliveries = %v, want %v", subID, got, want)
	}
	for _, w := range want {
		if got[w] != 1 {
			t.Fatalf("subscription %s deliveries = %v, want exactly %v", subID, got, want)
		}
	}
}

func ghStringSlice(v any) []string {
	arr, _ := v.([]any)
	out := make([]string, 0, len(arr))
	for _, x := range arr {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func ghFilterTypes(sub map[string]any) []string {
	f, _ := sub["filter"].(map[string]any)
	return ghStringSlice(f["types"])
}

func ghFilterActors(sub map[string]any) []string {
	f, _ := sub["filter"].(map[string]any)
	return ghStringSlice(f["exclude_actors"])
}

func ghAssertScope(t *testing.T, sub map[string]any, want, context string) {
	t.Helper()
	got, ok := sub["scope_mode"].(string)
	if !ok || got != want {
		t.Fatalf("%s: scope_mode = %v, want %q (subscription %v)", context, sub["scope_mode"], want, sub)
	}
}

func ghContains(list []string, want string) bool {
	for _, x := range list {
		if x == want {
			return true
		}
	}
	return false
}

func ghClaimTypes(items []map[string]any) map[string]string {
	out := map[string]string{}
	for _, it := range items {
		ev := it["event"].(map[string]any)
		out[ev["external_id"].(string)] = ev["type"].(string)
	}
	return out
}

// ---- store / migration helpers ----

// ghInsertEvent stores one normalized event directly (bypassing provider intake, as the plan allows for M1 dispatch
// tests) and runs the real dispatch path used by the River worker.
func ghInsertEvent(t *testing.T, pool *pgxpool.Pool, sourceID uuid.UUID, externalID, typ string, payload map[string]any) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	st := store.New(pool)
	if payload == nil {
		payload = map[string]any{}
	}
	var stored store.EventRow
	err := st.InTx(ctx, func(tx pgx.Tx) error {
		ev := store.EventRow{
			ID: uuid.New(), SourceID: sourceID, ExternalID: externalID, Type: typ,
			Payload: payload, SourceURI: "https://github.com/test", OccurredAt: time.Now().UTC(),
		}
		var created bool
		var err error
		stored, created, err = st.InsertEventTx(ctx, tx, ev)
		if err != nil {
			return err
		}
		if !created {
			return fmt.Errorf("event %s already exists", externalID)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("insert event %s: %v", externalID, err)
	}
	if _, err := st.DispatchEvent(ctx, stored.ID, 2); err != nil {
		t.Fatalf("dispatch event %s: %v", externalID, err)
	}
	return stored.ID
}

func ghTempDB(t *testing.T) (string, *pgxpool.Pool) {
	t.Helper()
	ctx := context.Background()
	dbName := "gh_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16]
	if _, err := testApp.Pool().Exec(ctx, "CREATE DATABASE "+dbName); err != nil {
		t.Fatalf("create temp database %s: %v", dbName, err)
	}
	cfg := testApp.Pool().Config().Copy()
	cfg.ConnConfig.Database = dbName
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("open temp database %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)
	return dbName, pool
}

func ghPoolWithBaseline(t *testing.T, dbName, baseline string) *pgxpool.Pool {
	t.Helper()
	cfg := testApp.Pool().Config().Copy()
	cfg.ConnConfig.Database = dbName
	params := map[string]string{}
	for k, v := range cfg.ConnConfig.RuntimeParams {
		params[k] = v
	}
	delete(params, "event_center.github_legacy_scope")
	if baseline != "" {
		params["event_center.github_legacy_scope"] = baseline
	}
	cfg.ConnConfig.RuntimeParams = params
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatalf("open temp database %s with baseline %q: %v", dbName, baseline, err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// ghGooseUpTo applies Goose migrations up to version on pool and returns the error without failing the test.
func ghGooseUpTo(pool *pgxpool.Pool, version int64) error {
	db := stdlib.OpenDBFromPool(pool)
	defer db.Close()
	if err := goose.SetDialect("postgres"); err != nil {
		return err
	}
	goose.SetBaseFS(migrations.FS)
	return goose.UpToContext(context.Background(), db, ".", version)
}

func ghMigrateTo(t *testing.T, pool *pgxpool.Pool, version int64) {
	t.Helper()
	if err := ghGooseUpTo(pool, version); err != nil {
		t.Fatalf("migrate temp database to %d: %v", version, err)
	}
}

func ghSchemaVersion(t *testing.T, pool *pgxpool.Pool) int64 {
	t.Helper()
	var version int64
	if err := pool.QueryRow(context.Background(), `SELECT coalesce(max(version_id), 0) FROM goose_db_version`).Scan(&version); err != nil {
		t.Fatalf("read goose version: %v", err)
	}
	return version
}

func ghDSNFor(t *testing.T, dbName string) string {
	t.Helper()
	cc := testApp.Pool().Config().ConnConfig
	u := &url.URL{
		Scheme:   "postgres",
		User:     url.UserPassword(cc.User, cc.Password),
		Host:     net.JoinHostPort(cc.Host, strconv.Itoa(int(cc.Port))),
		Path:     "/" + dbName,
		RawQuery: "sslmode=disable",
	}
	return u.String()
}

func ghTestConfig(dsn string) config.Config {
	return config.Config{
		Env: "test", HTTPAddr: "127.0.0.1:0", DatabaseURL: dsn, MasterKey: ghMasterKey,
		PublicBaseURL: "https://events.test", LeaseTTL: 3 * time.Second, MaxAttempts: 2, RetryBase: 200 * time.Millisecond, RetryMax: 500 * time.Millisecond,
		ClaimDefaultWait: 500 * time.Millisecond, ClaimMaxWait: 5 * time.Second, ClaimDefaultLimit: 10, ClaimMaxLimit: 100, BodyLimitBytes: 4096,
		AcknowledgedRetention: 24 * time.Hour, GitHubAPIBaseURL: fakeGH.URL, WatcherPollInterval: time.Hour, CleanupInterval: time.Hour,
		ShutdownTimeout: 2 * time.Second, LogLevel: "error", RequestValidationEnabled: true,
	}
}

func ghStartTempApp(t *testing.T, dbName string) (*app.App, *httptest.Server, string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	inst, err := app.New(ctx, ghTestConfig(ghDSNFor(t, dbName)), zap.NewNop())
	if err != nil {
		cancel()
		t.Fatalf("start temp app on %s: %v", dbName, err)
	}
	srv := httptest.NewServer(inst.Handler())
	admin, _, err := auth.CreateKey(context.Background(), store.New(inst.Pool()), "gh-temp-admin", auth.AllScopes)
	if err != nil {
		srv.Close()
		inst.Close()
		cancel()
		t.Fatalf("create temp admin key: %v", err)
	}
	t.Cleanup(func() {
		srv.Close()
		inst.Close()
		cancel()
	})
	return inst, srv, admin
}

func ghSeedConsumer(t *testing.T, pool *pgxpool.Pool, name string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if _, err := pool.Exec(context.Background(), `INSERT INTO consumers(id,name,status) VALUES($1,$2,'active')`, id, name); err != nil {
		t.Fatalf("seed consumer %s: %v", name, err)
	}
	return id
}

func ghSeedSource(t *testing.T, pool *pgxpool.Pool, name, kind, provider, externalID string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if _, err := pool.Exec(context.Background(), `INSERT INTO sources(id,name,kind,provider,external_id,status) VALUES($1,$2,$3,$4,$5,'active')`, id, name, kind, provider, externalID); err != nil {
		t.Fatalf("seed source %s: %v", name, err)
	}
	return id
}

func ghSeedGitHubWebhookSource(t *testing.T, pool *pgxpool.Pool, name, repo, secret string) (uuid.UUID, string) {
	t.Helper()
	sourceID := ghSeedSource(t, pool, name, "webhook", "github", repo)
	publicID, err := auth.RandomPublicID()
	if err != nil {
		t.Fatal(err)
	}
	cipher, err := auth.EncryptSecret(ghMasterKey, secret)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(context.Background(), `INSERT INTO webhook_endpoints(source_id,public_id,verification_type,secret_ciphertext) VALUES($1,$2,'hmac_sha256',$3)`, sourceID, publicID, cipher); err != nil {
		t.Fatalf("seed webhook endpoint: %v", err)
	}
	return sourceID, publicID
}

func ghSeedSubscription(t *testing.T, pool *pgxpool.Pool, consumerID, sourceID uuid.UUID, filter string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	var hasTitle bool
	if err := pool.QueryRow(context.Background(), `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'subscriptions' AND column_name = 'title')`).Scan(&hasTitle); err != nil {
		t.Fatalf("check subscription title column: %v", err)
	}
	var err error
	if hasTitle {
		_, err = pool.Exec(context.Background(), `INSERT INTO subscriptions(id,consumer_id,source_id,title,enabled,filter) VALUES($1,$2,$3,'Seeded subscription',true,$4::jsonb)`, id, consumerID, sourceID, filter)
	} else {
		_, err = pool.Exec(context.Background(), `INSERT INTO subscriptions(id,consumer_id,source_id,enabled,filter) VALUES($1,$2,$3,true,$4::jsonb)`, id, consumerID, sourceID, filter)
	}
	if err != nil {
		t.Fatalf("seed subscription: %v", err)
	}
	return id
}

func ghSendSignedWebhook(t *testing.T, base, path, secret, event, delivery string, payload map[string]any) (*http.Response, []byte) {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	return ghCall(t, base, http.MethodPost, path, "", body, map[string]string{
		"X-GitHub-Event":      event,
		"X-GitHub-Delivery":   delivery,
		"X-Hub-Signature-256": signSecret(secret, body),
	})
}

func ghWaitDeliveries(t *testing.T, base, admin, subID string, want int) []map[string]any {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		items := ghDeliveries(t, base, admin, subID)
		if len(items) >= want {
			return items
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d deliveries on subscription %s, got %d", want, subID, len(items))
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func ghGitHubPRPayload(repo, action, actor string) map[string]any {
	return map[string]any{
		"action": action,
		"number": 13,
		"pull_request": map[string]any{
			"number": 13, "title": "Legacy PR",
			"html_url":   "https://github.com/" + repo + "/pull/13",
			"created_at": "2026-12-30T10:00:00Z", "updated_at": "2026-12-30T11:00:00Z",
		},
		"repository":         map[string]any{"full_name": repo, "html_url": "https://github.com/" + repo},
		"sender":             map[string]any{"login": actor},
		"requested_reviewer": map[string]any{"login": "reviewer"},
	}
}

// ---- Iteration 1.1: legacy scope protection ----

func TestGitHubLegacyScope(t *testing.T) {
	t.Run("migration classifies existing GitHub webhook subscriptions as legacy_v1 without a baseline", func(t *testing.T) {
		dbName, adminPool := ghTempDB(t)
		ghMigrateTo(t, adminPool, 5)
		consumer := ghSeedConsumer(t, adminPool, "legacy-missing-consumer")
		ghSource, _ := ghSeedGitHubWebhookSource(t, adminPool, "legacy-missing-source", "acme/missing", "whsec_missing")
		subID := ghSeedSubscription(t, adminPool, consumer, ghSource, `{"types":["github.pull_request.opened"]}`)

		pool := ghPoolWithBaseline(t, dbName, "")
		if err := ghGooseUpTo(pool, 6); err != nil {
			t.Fatalf("upgrade with existing GitHub webhook subscription and no baseline: %v", err)
		}
		if v := ghSchemaVersion(t, pool); v != 6 {
			t.Fatalf("schema version after automatic upgrade = %d, want 6", v)
		}
		var scope, filter string
		if err := pool.QueryRow(context.Background(), `SELECT scope_mode, filter::text FROM subscriptions WHERE id=$1`, subID).Scan(&scope, &filter); err != nil {
			t.Fatalf("read preserved subscription: %v", err)
		}
		if scope != ghScopeLegacyV1 {
			t.Fatalf("scope_mode = %q, want %q", scope, ghScopeLegacyV1)
		}
		if !strings.Contains(filter, "github.pull_request.opened") {
			t.Fatalf("stored filter was rewritten: %s", filter)
		}
	})

	t.Run("invalid baseline does not block upgrade and falls back to legacy_v1", func(t *testing.T) {
		dbName, adminPool := ghTempDB(t)
		ghMigrateTo(t, adminPool, 5)
		consumer := ghSeedConsumer(t, adminPool, "legacy-invalid-consumer")
		ghSource, _ := ghSeedGitHubWebhookSource(t, adminPool, "legacy-invalid-source", "acme/invalid", "whsec_invalid")
		subID := ghSeedSubscription(t, adminPool, consumer, ghSource, `{}`)

		pool := ghPoolWithBaseline(t, dbName, "bogus")
		if err := ghGooseUpTo(pool, 6); err != nil {
			t.Fatalf("upgrade with invalid baseline: %v", err)
		}
		if v := ghSchemaVersion(t, pool); v != 6 {
			t.Fatalf("schema version after invalid baseline = %d, want 6", v)
		}
		var scope string
		if err := pool.QueryRow(context.Background(), `SELECT scope_mode FROM subscriptions WHERE id=$1`, subID).Scan(&scope); err != nil {
			t.Fatalf("read scope_mode after invalid baseline: %v", err)
		}
		if scope != ghScopeLegacyV1 {
			t.Fatalf("scope_mode = %q, want %q", scope, ghScopeLegacyV1)
		}
	})

	t.Run("empty and non-GitHub databases need no baseline", func(t *testing.T) {
		// Empty database.
		emptyName, emptyAdmin := ghTempDB(t)
		ghMigrateTo(t, emptyAdmin, 5)
		emptyPool := ghPoolWithBaseline(t, emptyName, "")
		if err := ghGooseUpTo(emptyPool, 6); err != nil {
			t.Fatalf("empty database migration without baseline: %v", err)
		}
		if v := ghSchemaVersion(t, emptyPool); v != 6 {
			t.Fatalf("empty database schema version = %d, want 6 (migration 00006 missing?)", v)
		}
		if err := ghGooseUpTo(emptyPool, 6); err != nil {
			t.Fatalf("repeated upgrade on empty database: %v", err)
		}

		// Generic and watcher subscriptions only: still no baseline required, and they stay current.
		dbName, adminPool := ghTempDB(t)
		ghMigrateTo(t, adminPool, 5)
		genConsumer := ghSeedConsumer(t, adminPool, "legacy-non-gh-consumer")
		genSource := ghSeedSource(t, adminPool, "legacy-non-gh-generic", "webhook", "generic", "")
		genSub := ghSeedSubscription(t, adminPool, genConsumer, genSource, `{"types":["*"]}`)
		watchConsumer := ghSeedConsumer(t, adminPool, "legacy-non-gh-watch-consumer")
		watchSource := ghSeedSource(t, adminPool, "legacy-non-gh-watcher", "watcher", "github", "")
		watchSub := ghSeedSubscription(t, adminPool, watchConsumer, watchSource, `{"types":["github.release.published"]}`)

		pool := ghPoolWithBaseline(t, dbName, "")
		if err := ghGooseUpTo(pool, 6); err != nil {
			t.Fatalf("migration with only generic/watcher subscriptions and no baseline: %v", err)
		}
		for id, want := range map[uuid.UUID]string{genSub: ghScopeCurrent, watchSub: ghScopeCurrent} {
			var scope string
			if err := pool.QueryRow(context.Background(), `SELECT scope_mode FROM subscriptions WHERE id=$1`, id).Scan(&scope); err != nil {
				t.Fatalf("read scope_mode for non-GitHub subscription: %v", err)
			}
			if scope != want {
				t.Fatalf("non-GitHub subscription scope_mode = %q, want %q", scope, want)
			}
		}
	})

	t.Run("legacy_v1 protects existing subscriptions through real upgrade, edits and claims", func(t *testing.T) {
		dbName, adminPool := ghTempDB(t)
		ghMigrateTo(t, adminPool, 5)

		const repo = "acme/legacy-v1"
		const ghSecret = "whsec_legacy_v1"
		ghSource, publicID := ghSeedGitHubWebhookSource(t, adminPool, "legacy-v1-gh-source", repo, ghSecret)
		genericSource := ghSeedSource(t, adminPool, "legacy-v1-generic-source", "webhook", "generic", "")
		watcherSource := ghSeedSource(t, adminPool, "legacy-v1-watcher-source", "watcher", "github", "")

		cAbsent := ghSeedConsumer(t, adminPool, "legacy-v1-absent")
		cEmpty := ghSeedConsumer(t, adminPool, "legacy-v1-empty")
		cExplicitOpen := ghSeedConsumer(t, adminPool, "legacy-v1-explicit-open")
		cExplicitEdit := ghSeedConsumer(t, adminPool, "legacy-v1-explicit-edit")
		cWildcard := ghSeedConsumer(t, adminPool, "legacy-v1-wildcard")
		cRelease := ghSeedConsumer(t, adminPool, "legacy-v1-release")
		cGenericStar := ghSeedConsumer(t, adminPool, "legacy-v1-generic-star")
		cGenericPattern := ghSeedConsumer(t, adminPool, "legacy-v1-generic-pattern")
		cWatcherExact := ghSeedConsumer(t, adminPool, "legacy-v1-watcher-exact")
		cWatcherPattern := ghSeedConsumer(t, adminPool, "legacy-v1-watcher-pattern")

		subAbsent := ghSeedSubscription(t, adminPool, cAbsent, ghSource, `{}`)
		subEmpty := ghSeedSubscription(t, adminPool, cEmpty, ghSource, `{"types":[]}`)
		subExplicitOpen := ghSeedSubscription(t, adminPool, cExplicitOpen, ghSource, `{"types":["github.pull_request.opened"],"exclude_actors":["dependabot[bot]"]}`)
		subExplicitEdit := ghSeedSubscription(t, adminPool, cExplicitEdit, ghSource, `{"types":["github.pull_request.edited"]}`)
		subWildcard := ghSeedSubscription(t, adminPool, cWildcard, ghSource, `{"types":["github.pull_request.*"]}`)
		subRelease := ghSeedSubscription(t, adminPool, cRelease, ghSource, `{"types":["github.release.published"]}`)
		subGenericStar := ghSeedSubscription(t, adminPool, cGenericStar, genericSource, `{"types":["*"]}`)
		subGenericPattern := ghSeedSubscription(t, adminPool, cGenericPattern, genericSource, `{"types":["github.pull_request.*"]}`)
		subWatcherExact := ghSeedSubscription(t, adminPool, cWatcherExact, watcherSource, `{"types":["github.release.published"]}`)
		subWatcherPattern := ghSeedSubscription(t, adminPool, cWatcherPattern, watcherSource, `{"types":["github.release.*"]}`)

		// Real upgrade through Goose with the deployed-receiver baseline on the connection.
		upgradePool := ghPoolWithBaseline(t, dbName, ghScopeLegacyV1)
		if err := ghGooseUpTo(upgradePool, 6); err != nil {
			t.Fatalf("upgrade database to migration 00006 with legacy_v1: %v", err)
		}
		if err := ghGooseUpTo(upgradePool, 6); err != nil {
			t.Fatalf("repeated upgrade to migration 00006: %v", err)
		}
		if v := ghSchemaVersion(t, upgradePool); v != 6 {
			t.Fatalf("schema version after upgrade = %d, want 6", v)
		}

		inst, srv, admin := ghStartTempApp(t, dbName)
		base := srv.URL

		// GET exposes scope_mode and the original stored filter; only old GitHub webhook subscriptions are legacy.
		legacySubs := []uuid.UUID{subAbsent, subEmpty, subExplicitOpen, subExplicitEdit, subWildcard, subRelease}
		for _, id := range legacySubs {
			got := ghGetSub(t, base, admin, id.String())
			ghAssertScope(t, got, ghScopeLegacyV1, "GET legacy_v1 subscription")
		}
		for _, id := range []uuid.UUID{subGenericStar, subGenericPattern, subWatcherExact, subWatcherPattern} {
			got := ghGetSub(t, base, admin, id.String())
			ghAssertScope(t, got, ghScopeCurrent, "GET non-GitHub subscription")
		}
		if got := ghGetSub(t, base, admin, subExplicitOpen.String()); !ghContains(ghFilterTypes(got), "github.pull_request.opened") || !ghContains(ghFilterActors(got), "dependabot[bot]") {
			t.Fatalf("GET legacy_v1 filter did not preserve original filter: %v", got["filter"])
		}
		if got := ghGetSub(t, base, admin, subWildcard.String()); !ghContains(ghFilterTypes(got), "github.pull_request.*") {
			t.Fatalf("GET legacy_v1 wildcard filter not preserved: %v", got["filter"])
		}

		// New subscription created after the upgrade is independent and uses current rules.
		newConsumerID, _ := ghCreateConsumerHTTP(t, base, admin, "legacy-v1-new-consumer")
		newSub := ghCreateSub(t, base, admin, map[string]any{"consumer_id": newConsumerID, "source_id": ghSource.String()})
		ghAssertScope(t, newSub, ghScopeCurrent, "new subscription after upgrade")
		newSubID := newSub["id"].(string)

		// Signed GitHub webhooks exercising the real intake and River dispatch path.
		ghPath := "/hooks/" + publicID
		webhookEvents := []struct {
			event, delivery string
			payload         map[string]any
		}{
			{"pull_request", "legacy-v1-open", ghGitHubPRPayload(repo, "opened", "alice")},
			{"pull_request", "legacy-v1-open-bot", ghGitHubPRPayload(repo, "opened", "dependabot[bot]")},
			{"pull_request", "legacy-v1-edit", ghGitHubPRPayload(repo, "edited", "alice")},
			{"pull_request", "legacy-v1-sync", ghGitHubPRPayload(repo, "synchronize", "alice")},
			{"issues", "legacy-v1-issue", map[string]any{
				"action": "opened",
				"issue": map[string]any{
					"id": 501, "number": 5, "title": "Legacy bug",
					"html_url":   "https://github.com/" + repo + "/issues/5",
					"created_at": "2026-12-30T10:05:00Z",
				},
				"repository": map[string]any{"full_name": repo, "html_url": "https://github.com/" + repo},
				"sender":     map[string]any{"login": "alice"},
			}},
			{"release", "legacy-v1-release", map[string]any{
				"action": "published",
				"release": map[string]any{
					"tag_name": "v1.0.0", "name": "v1", "draft": false, "prerelease": false,
					"html_url":   "https://github.com/" + repo + "/releases/tag/v1.0.0",
					"created_at": "2026-12-30T10:10:00Z", "published_at": "2026-12-30T10:10:00Z",
				},
				"repository": map[string]any{"full_name": repo, "html_url": "https://github.com/" + repo},
				"sender":     map[string]any{"login": "alice"},
			}},
		}
		for _, ev := range webhookEvents {
			resp, data := ghSendSignedWebhook(t, base, ghPath, ghSecret, ev.event, ev.delivery, ev.payload)
			if resp.StatusCode != http.StatusAccepted {
				t.Fatalf("signed webhook %s/%s = %d %s", ev.event, ev.delivery, resp.StatusCode, data)
			}
		}
		// The new current subscription receives all six events; once they exist, dispatch for those events completed.
		ghWaitDeliveries(t, base, admin, newSubID, 6)

		info := ghEventsByID(t, base, admin, ghSource.String())
		ghAssertDelivered(t, base, admin, subAbsent.String(), info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-issue", "legacy-v1-release")
		ghAssertDelivered(t, base, admin, subEmpty.String(), info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-issue", "legacy-v1-release")
		ghAssertDelivered(t, base, admin, subExplicitOpen.String(), info, "legacy-v1-open")
		ghAssertDelivered(t, base, admin, subExplicitEdit.String(), info) // edited/synchronize could not reach legacy_v1
		ghAssertDelivered(t, base, admin, subWildcard.String(), info)     // previously inert wildcard stays inert
		ghAssertDelivered(t, base, admin, subRelease.String(), info, "legacy-v1-release")
		ghAssertDelivered(t, base, admin, newSubID, info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-edit", "legacy-v1-sync", "legacy-v1-issue", "legacy-v1-release")

		// Claims at the consumer boundary: actor exclusion is applied last; legacy_v1 never yields edited.
		keyExplicitOpen := ghIssueKey(t, base, admin, cExplicitOpen.String())
		claimedOpen := ghClaim(t, base, cExplicitOpen.String(), keyExplicitOpen)
		if len(claimedOpen) != 1 || claimedOpen[0]["event"].(map[string]any)["type"] != "github.pull_request.opened" {
			t.Fatalf("legacy_v1 explicit opened subscription claim = %v", ghClaimTypes(claimedOpen))
		}
		keyExplicitEdit := ghIssueKey(t, base, admin, cExplicitEdit.String())
		if got := ghClaim(t, base, cExplicitEdit.String(), keyExplicitEdit); len(got) != 0 {
			t.Fatalf("legacy_v1 explicit edited subscription claimed %d events, want 0", len(got))
		}

		// Generic and watcher subscriptions keep the old exact-match semantics (isolation regressions).
		ghInsertEvent(t, inst.Pool(), genericSource, "generic-deploy", "deploy.finished", map[string]any{"actor": "alice"})
		ghInsertEvent(t, inst.Pool(), genericSource, "generic-star-literal", "*", map[string]any{"actor": "alice"})
		ghInsertEvent(t, inst.Pool(), genericSource, "generic-pull-open", "github.pull_request.opened", map[string]any{"actor": "alice"})
		ghInsertEvent(t, inst.Pool(), genericSource, "generic-pull-literal", "github.pull_request.*", map[string]any{"actor": "alice"})
		genInfo := ghEventsByID(t, base, admin, genericSource.String())
		ghAssertDelivered(t, base, admin, subGenericStar.String(), genInfo, "generic-star-literal")
		ghAssertDelivered(t, base, admin, subGenericPattern.String(), genInfo, "generic-pull-literal")

		ghInsertEvent(t, inst.Pool(), watcherSource, "watcher-release", "github.release.published", map[string]any{"actor": "alice", "draft": false})
		watchInfo := ghEventsByID(t, base, admin, watcherSource.String())
		ghAssertDelivered(t, base, admin, subWatcherExact.String(), watchInfo, "watcher-release")
		ghAssertDelivered(t, base, admin, subWatcherPattern.String(), watchInfo)

		// Unrelated PATCH and a filter edit without upgrade_scope keep legacy_v1.
		resp, patched := ghPatchSub(t, base, admin, subAbsent.String(), map[string]any{"enabled": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("unrelated PATCH legacy subscription: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeLegacyV1, "unrelated PATCH response")
		if got := ghGetSub(t, base, admin, subAbsent.String()); len(ghFilterTypes(got)) != 0 {
			t.Fatalf("unrelated PATCH mutated filter: %v", got["filter"])
		}

		resp, patched = ghPatchSub(t, base, admin, subAbsent.String(), map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.edited"}}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("PATCH filter without upgrade_scope: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeLegacyV1, "filter PATCH without upgrade_scope")
		ghInsertEvent(t, inst.Pool(), ghSource, "direct-edit-before-upgrade", "github.pull_request.edited", map[string]any{"repository": repo, "actor": "alice", "action": "edited", "number": 13})
		ghAssertDelivered(t, base, admin, subAbsent.String(), info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-issue", "legacy-v1-release")

		// Explicit upgrade removes the legacy marker, preserves the stored filter and never backfills.
		resp, patched = ghPatchSub(t, base, admin, subAbsent.String(), map[string]any{"upgrade_scope": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("explicit upgrade PATCH: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeCurrent, "explicit upgrade response")
		gotAfterUpgrade := ghGetSub(t, base, admin, subAbsent.String())
		ghAssertScope(t, gotAfterUpgrade, ghScopeCurrent, "GET after explicit upgrade")
		if types := ghFilterTypes(gotAfterUpgrade); len(types) != 1 || types[0] != "github.pull_request.edited" {
			t.Fatalf("upgrade_scope changed stored filter: %v", gotAfterUpgrade["filter"])
		}
		ghAssertDelivered(t, base, admin, subAbsent.String(), info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-issue", "legacy-v1-release")

		ghInsertEvent(t, inst.Pool(), ghSource, "direct-edit-after-upgrade", "github.pull_request.edited", map[string]any{"repository": repo, "actor": "alice", "action": "edited", "number": 13})
		info = ghEventsByID(t, base, admin, ghSource.String())
		ghAssertDelivered(t, base, admin, subAbsent.String(), info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-issue", "legacy-v1-release", "direct-edit-after-upgrade")

		// Repeated upgrade is idempotent.
		resp, patched = ghPatchSub(t, base, admin, subAbsent.String(), map[string]any{"upgrade_scope": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("repeated explicit upgrade PATCH: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeCurrent, "repeated explicit upgrade")
		ghAssertDelivered(t, base, admin, subAbsent.String(), info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-issue", "legacy-v1-release", "direct-edit-after-upgrade")

		// Claim confirms effective recipients at the HTTP consumer boundary.
		keyAbsent := ghIssueKey(t, base, admin, cAbsent.String())
		claimedAbsent := ghClaim(t, base, cAbsent.String(), keyAbsent)
		if len(claimedAbsent) != 5 {
			t.Fatalf("claimed legacy->current edited subscription items = %d, want 5: %v", len(claimedAbsent), ghClaimTypes(claimedAbsent))
		}
		claimedMap := ghClaimTypes(claimedAbsent)
		if claimedMap["direct-edit-after-upgrade"] != "github.pull_request.edited" {
			t.Fatalf("claim missing post-upgrade edited event: %v", claimedMap)
		}
		if _, ok := claimedMap["direct-edit-before-upgrade"]; ok {
			t.Fatalf("claim unexpectedly included pre-upgrade edited event: %v", claimedMap)
		}
		if _, ok := claimedMap["legacy-v1-edit"]; ok {
			t.Fatalf("claim unexpectedly included old edited event: %v", claimedMap)
		}

		// Previously inert wildcard subscription: stays inert through unrelated PATCH, activates after explicit upgrade.
		resp, patched = ghPatchSub(t, base, admin, subWildcard.String(), map[string]any{"enabled": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("unrelated PATCH wildcard subscription: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeLegacyV1, "unrelated PATCH wildcard")
		ghInsertEvent(t, inst.Pool(), ghSource, "direct-labeled-before-wildcard-upgrade", "github.pull_request.labeled", map[string]any{"repository": repo, "actor": "alice", "action": "labeled", "number": 13})
		info = ghEventsByID(t, base, admin, ghSource.String())
		ghAssertDelivered(t, base, admin, subWildcard.String(), info)

		resp, patched = ghPatchSub(t, base, admin, subWildcard.String(), map[string]any{"upgrade_scope": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("explicit upgrade wildcard subscription: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeCurrent, "explicit upgrade wildcard response")
		if got := ghGetSub(t, base, admin, subWildcard.String()); !ghContains(ghFilterTypes(got), "github.pull_request.*") {
			t.Fatalf("upgrade_scope changed wildcard filter: %v", got["filter"])
		}
		ghAssertDelivered(t, base, admin, subWildcard.String(), info)

		ghInsertEvent(t, inst.Pool(), ghSource, "direct-open-wildcard", "github.pull_request.opened", map[string]any{"repository": repo, "actor": "alice", "action": "opened", "number": 14})
		ghInsertEvent(t, inst.Pool(), ghSource, "direct-labeled-wildcard", "github.pull_request.labeled", map[string]any{"repository": repo, "actor": "alice", "action": "labeled", "number": 14})
		info = ghEventsByID(t, base, admin, ghSource.String())
		ghAssertDelivered(t, base, admin, subWildcard.String(), info, "direct-open-wildcard", "direct-labeled-wildcard")
		keyWildcard := ghIssueKey(t, base, admin, cWildcard.String())
		claimedWild := ghClaimTypes(ghClaim(t, base, cWildcard.String(), keyWildcard))
		if len(claimedWild) != 2 || claimedWild["direct-open-wildcard"] != "github.pull_request.opened" || claimedWild["direct-labeled-wildcard"] != "github.pull_request.labeled" {
			t.Fatalf("wildcard claim after upgrade = %v", claimedWild)
		}

		// Explicit legacy edit subscription keeps legacy scope across unrelated PATCH and never delivers edited.
		resp, patched = ghPatchSub(t, base, admin, subExplicitEdit.String(), map[string]any{"enabled": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("unrelated PATCH explicit edit subscription: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeLegacyV1, "unrelated PATCH explicit edit")
		if got := ghClaim(t, base, cExplicitEdit.String(), keyExplicitEdit); len(got) != 0 {
			t.Fatalf("legacy_v1 explicit edited subscription claimed %d events after PATCH, want 0", len(got))
		}

		// Draft release exclusion for legacy scope vs current scope (payload draft flag).
		ghInsertEvent(t, inst.Pool(), ghSource, "direct-release-draft", "github.release.published", map[string]any{"repository": repo, "actor": "alice", "draft": true, "tag": "v2.0.0-draft"})
		ghInsertEvent(t, inst.Pool(), ghSource, "direct-release-stable", "github.release.published", map[string]any{"repository": repo, "actor": "alice", "draft": false, "tag": "v2.0.0"})
		info = ghEventsByID(t, base, admin, ghSource.String())
		ghAssertDelivered(t, base, admin, subRelease.String(), info, "legacy-v1-release", "direct-release-stable")
		ghAssertDelivered(t, base, admin, newSubID, info,
			"legacy-v1-open", "legacy-v1-open-bot", "legacy-v1-edit", "legacy-v1-sync", "legacy-v1-issue", "legacy-v1-release",
			"direct-edit-before-upgrade", "direct-edit-after-upgrade", "direct-labeled-before-wildcard-upgrade",
			"direct-open-wildcard", "direct-labeled-wildcard", "direct-release-draft", "direct-release-stable")
	})

	t.Run("legacy_v2 includes edited and synchronize but still excludes future actions and drafts", func(t *testing.T) {
		dbName, adminPool := ghTempDB(t)
		ghMigrateTo(t, adminPool, 5)

		const repo = "acme/legacy-v2"
		ghSource, _ := ghSeedGitHubWebhookSource(t, adminPool, "legacy-v2-source", repo, "whsec_legacy_v2")
		cEmpty := ghSeedConsumer(t, adminPool, "legacy-v2-empty")
		cEdit := ghSeedConsumer(t, adminPool, "legacy-v2-edit")
		cWild := ghSeedConsumer(t, adminPool, "legacy-v2-wild")
		subEmpty := ghSeedSubscription(t, adminPool, cEmpty, ghSource, `{}`)
		subEdit := ghSeedSubscription(t, adminPool, cEdit, ghSource, `{"types":["github.pull_request.edited"]}`)
		subWild := ghSeedSubscription(t, adminPool, cWild, ghSource, `{"types":["github.pull_request.*"]}`)

		pool := ghPoolWithBaseline(t, dbName, ghScopeLegacyV2)
		if err := ghGooseUpTo(pool, 6); err != nil {
			t.Fatalf("upgrade database with legacy_v2 baseline: %v", err)
		}
		if err := ghGooseUpTo(pool, 6); err != nil {
			t.Fatalf("repeated upgrade with legacy_v2 baseline: %v", err)
		}

		inst, srv, admin := ghStartTempApp(t, dbName)
		base := srv.URL
		for _, id := range []uuid.UUID{subEmpty, subEdit, subWild} {
			got := ghGetSub(t, base, admin, id.String())
			ghAssertScope(t, got, ghScopeLegacyV2, "GET legacy_v2 subscription")
		}

		newConsumerID, _ := ghCreateConsumerHTTP(t, base, admin, "legacy-v2-current")
		newSub := ghCreateSub(t, base, admin, map[string]any{"consumer_id": newConsumerID, "source_id": ghSource.String()})
		ghAssertScope(t, newSub, ghScopeCurrent, "new current subscription on legacy_v2 database")
		newSubID := newSub["id"].(string)

		ghInsertEvent(t, inst.Pool(), ghSource, "v2-edit", "github.pull_request.edited", map[string]any{"repository": repo, "actor": "alice", "action": "edited", "number": 13})
		ghInsertEvent(t, inst.Pool(), ghSource, "v2-labeled", "github.pull_request.labeled", map[string]any{"repository": repo, "actor": "alice", "action": "labeled", "number": 13})
		ghInsertEvent(t, inst.Pool(), ghSource, "v2-issue", "github.issue.opened", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, inst.Pool(), ghSource, "v2-release-draft", "github.release.published", map[string]any{"repository": repo, "actor": "alice", "draft": true, "tag": "v3-draft"})
		ghInsertEvent(t, inst.Pool(), ghSource, "v2-release-stable", "github.release.published", map[string]any{"repository": repo, "actor": "alice", "draft": false, "tag": "v3"})
		info := ghEventsByID(t, base, admin, ghSource.String())

		ghAssertDelivered(t, base, admin, subEmpty.String(), info, "v2-edit", "v2-issue", "v2-release-stable")
		ghAssertDelivered(t, base, admin, subEdit.String(), info, "v2-edit")
		ghAssertDelivered(t, base, admin, subWild.String(), info)
		ghAssertDelivered(t, base, admin, newSubID, info, "v2-edit", "v2-labeled", "v2-issue", "v2-release-draft", "v2-release-stable")

		resp, patched := ghPatchSub(t, base, admin, subEmpty.String(), map[string]any{"enabled": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("unrelated PATCH legacy_v2: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeLegacyV2, "unrelated PATCH legacy_v2")
		ghAssertDelivered(t, base, admin, subEmpty.String(), info, "v2-edit", "v2-issue", "v2-release-stable")

		keyEdit := ghIssueKey(t, base, admin, cEdit.String())
		claimed := ghClaim(t, base, cEdit.String(), keyEdit)
		if len(claimed) != 1 || claimed[0]["event"].(map[string]any)["type"] != "github.pull_request.edited" {
			t.Fatalf("legacy_v2 claim = %v, want one github.pull_request.edited", ghClaimTypes(claimed))
		}
	})
}

// ---- Iteration 1.2: filter API and matching ----

func TestGitHubFilterAPI(t *testing.T) {
	t.Run("wildcard matches future action and respects segment boundaries", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo := "acme/filter-wild-" + suffix
		src := createSource(t, map[string]any{"name": "filter-wild-" + suffix, "kind": "webhook", "provider": "github", "external_id": repo})
		srcID := src["source"].(map[string]any)["id"].(string)
		srcUUID := uuid.MustParse(srcID)
		consumerID, key := createConsumer(t, "filter-wild-"+suffix)
		sub := ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": consumerID, "source_id": srcID,
			"filter": map[string]any{"types": []string{"github.pull_request.*"}},
		})
		subID := sub["id"].(string)

		// Future/unknown PR action: today the literal matcher misses it.
		ghInsertEvent(t, testApp.Pool(), srcUUID, "wild-labeled-"+suffix, "github.pull_request.labeled", map[string]any{"repository": repo, "actor": "alice", "number": 7})
		claimed := ghClaim(t, baseURL, consumerID, key)
		if len(claimed) != 1 {
			t.Fatalf("github.pull_request.* missed future action github.pull_request.labeled: claimed %d items (%v)", len(claimed), ghClaimTypes(claimed))
		}
		if m := ghClaimTypes(claimed); m["wild-labeled-"+suffix] != "github.pull_request.labeled" {
			t.Fatalf("unexpected claim for wildcard: %v", m)
		}

		// Boundary cases: the wildcard only matches a terminal whole action segment.
		ghInsertEvent(t, testApp.Pool(), srcUUID, "wild-opened-"+suffix, "github.pull_request.opened", map[string]any{"repository": repo, "actor": "alice", "number": 7})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "wild-review-"+suffix, "github.pull_request_review.submitted", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "wild-bare-"+suffix, "github.pull_request", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "wild-issue-"+suffix, "github.issue.opened", map[string]any{"repository": repo, "actor": "alice"})
		claimed = ghClaim(t, baseURL, consumerID, key)
		if len(claimed) != 1 {
			t.Fatalf("github.pull_request.* after boundary events claimed %d items (%v), want only github.pull_request.opened", len(claimed), ghClaimTypes(claimed))
		}
		if m := ghClaimTypes(claimed); m["wild-opened-"+suffix] != "github.pull_request.opened" {
			t.Fatalf("unexpected boundary claim: %v", m)
		}

		got := ghGetSub(t, baseURL, adminToken, subID)
		ghAssertScope(t, got, ghScopeCurrent, "GET wildcard subscription")
		if !ghContains(ghFilterTypes(got), "github.pull_request.*") {
			t.Fatalf("GET wildcard subscription lost filter: %v", got["filter"])
		}
	})

	t.Run("exact unknown action accepted and actor exclusions applied last", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo := "acme/filter-exact-" + suffix
		src := createSource(t, map[string]any{"name": "filter-exact-" + suffix, "kind": "webhook", "provider": "github", "external_id": repo})
		srcID := src["source"].(map[string]any)["id"].(string)
		srcUUID := uuid.MustParse(srcID)
		consumerID, key := createConsumer(t, "filter-exact-"+suffix)
		sub := ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": consumerID, "source_id": srcID,
			"filter": map[string]any{"types": []string{"github.pull_request.labeled"}, "exclude_actors": []string{"dependabot[bot]"}},
		})
		ghAssertScope(t, sub, ghScopeCurrent, "exact unknown action subscription")
		if !ghContains(ghFilterTypes(sub), "github.pull_request.labeled") {
			t.Fatalf("unknown exact action not preserved: %v", sub["filter"])
		}
		ghInsertEvent(t, testApp.Pool(), srcUUID, "exact-bot-"+suffix, "github.pull_request.labeled", map[string]any{"repository": repo, "actor": "dependabot[bot]"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "exact-alice-"+suffix, "github.pull_request.labeled", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "exact-opened-"+suffix, "github.pull_request.opened", map[string]any{"repository": repo, "actor": "alice"})
		claimed := ghClaim(t, baseURL, consumerID, key)
		m := ghClaimTypes(claimed)
		if len(claimed) != 1 || m["exact-alice-"+suffix] != "github.pull_request.labeled" {
			t.Fatalf("exact action + actor exclusion claim = %v, want only exact-alice", m)
		}
	})

	t.Run("star and empty types mean all; omitted PATCH filter unchanged; explicit empty means all", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo := "acme/filter-star-" + suffix
		src := createSource(t, map[string]any{"name": "filter-star-" + suffix, "kind": "webhook", "provider": "github", "external_id": repo})
		srcID := src["source"].(map[string]any)["id"].(string)
		srcUUID := uuid.MustParse(srcID)

		// "*" matches every type.
		starConsumer, starKey := createConsumer(t, "filter-star-"+suffix)
		starSub := ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": starConsumer, "source_id": srcID,
			"filter": map[string]any{"types": []string{"*"}},
		})
		ghAssertScope(t, starSub, ghScopeCurrent, "star subscription")
		ghInsertEvent(t, testApp.Pool(), srcUUID, "star-1-"+suffix, "github.push", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "star-2-"+suffix, "github.issue.opened", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "star-3-"+suffix, "github.release.published", map[string]any{"repository": repo, "actor": "alice"})
		if got := ghClaimTypes(ghClaim(t, baseURL, starConsumer, starKey)); len(got) != 3 {
			t.Fatalf("* subscription claim = %v, want 3 events", got)
		}

		// Omitted filter on creation means all.
		allConsumer, allKey := createConsumer(t, "filter-all-"+suffix)
		allSub := ghCreateSub(t, baseURL, adminToken, map[string]any{"consumer_id": allConsumer, "source_id": srcID})
		ghAssertScope(t, allSub, ghScopeCurrent, "omitted filter subscription")
		allSubID := allSub["id"].(string)
		ghInsertEvent(t, testApp.Pool(), srcUUID, "all-1-"+suffix, "github.issue.opened", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "all-2-"+suffix, "github.push", map[string]any{"repository": repo, "actor": "alice"})
		if got := ghClaimTypes(ghClaim(t, baseURL, allConsumer, allKey)); len(got) != 2 {
			t.Fatalf("omitted filter claim = %v, want 2 events", got)
		}

		// Narrow via PATCH.
		resp, patched := ghPatchSub(t, baseURL, adminToken, allSubID, map[string]any{"filter": map[string]any{"types": []string{"github.issue.opened"}}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("PATCH narrow filter: %d %v", resp.StatusCode, patched)
		}
		ghInsertEvent(t, testApp.Pool(), srcUUID, "all-push-"+suffix, "github.push", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "all-issue-"+suffix, "github.issue.opened", map[string]any{"repository": repo, "actor": "alice"})
		if got := ghClaimTypes(ghClaim(t, baseURL, allConsumer, allKey)); len(got) != 1 || got["all-issue-"+suffix] != "github.issue.opened" {
			t.Fatalf("narrowed filter claim = %v, want only all-issue", got)
		}

		// Omitted filter on PATCH means unchanged.
		resp, patched = ghPatchSub(t, baseURL, adminToken, allSubID, map[string]any{"enabled": true})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("PATCH without filter: %d %v", resp.StatusCode, patched)
		}
		ghInsertEvent(t, testApp.Pool(), srcUUID, "all-push-2-"+suffix, "github.push", map[string]any{"repository": repo, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "all-issue-2-"+suffix, "github.issue.opened", map[string]any{"repository": repo, "actor": "alice"})
		if got := ghClaimTypes(ghClaim(t, baseURL, allConsumer, allKey)); len(got) != 1 || got["all-issue-2-"+suffix] != "github.issue.opened" {
			t.Fatalf("PATCH with omitted filter changed filter: claim = %v", got)
		}

		// Explicit types: [] means all within effective scope.
		resp, patched = ghPatchSub(t, baseURL, adminToken, allSubID, map[string]any{"filter": map[string]any{"types": []string{}}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("PATCH explicit empty types: %d %v", resp.StatusCode, patched)
		}
		ghAssertScope(t, patched, ghScopeCurrent, "explicit empty types PATCH")
		ghInsertEvent(t, testApp.Pool(), srcUUID, "all-push-3-"+suffix, "github.push", map[string]any{"repository": repo, "actor": "alice"})
		if got := ghClaimTypes(ghClaim(t, baseURL, allConsumer, allKey)); len(got) != 1 || got["all-push-3-"+suffix] != "github.push" {
			t.Fatalf("explicit empty types claim = %v, want only all-push-3", got)
		}

		// Explicit empty on creation also means all.
		emptyConsumer, emptyKey := createConsumer(t, "filter-empty-"+suffix)
		ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": emptyConsumer, "source_id": srcID,
			"filter": map[string]any{"types": []string{}},
		})
		ghInsertEvent(t, testApp.Pool(), srcUUID, "empty-create-push-"+suffix, "github.push", map[string]any{"repository": repo, "actor": "alice"})
		if got := ghClaimTypes(ghClaim(t, baseURL, emptyConsumer, emptyKey)); len(got) != 1 || got["empty-create-push-"+suffix] != "github.push" {
			t.Fatalf("explicit empty types on creation claim = %v", got)
		}
	})

	t.Run("null and malformed wildcards are rejected with 400", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo := "acme/filter-invalid-" + suffix
		src := createSource(t, map[string]any{"name": "filter-invalid-" + suffix, "kind": "webhook", "provider": "github", "external_id": repo})
		srcID := src["source"].(map[string]any)["id"].(string)
		consumerID, _ := createConsumer(t, "filter-invalid-"+suffix)

		validFilters := []map[string]any{
			{"types": []string{"*"}},
			{"types": []string{"github.pull_request.*"}},
			{"types": []string{"github.issue.*"}},
			{"types": []string{"github.pull_request.labeled"}},
			{"types": []string{"github.push"}},
			{"types": []string{"github.pull_request.opened", "github.pull_request.*", "github.issue.opened"}},
		}
		for i, f := range validFilters {
			sub := ghCreateSub(t, baseURL, adminToken, map[string]any{"consumer_id": consumerID, "source_id": srcID, "filter": f})
			ghAssertScope(t, sub, ghScopeCurrent, fmt.Sprintf("valid filter %d", i))
		}

		// Count existing subscriptions so rejected creates do not add rows.
		beforeResp, beforeData := call(t, http.MethodGet, "/api/v1/subscriptions?source_id="+srcID+"&limit=100", adminToken, nil, nil)
		if beforeResp.StatusCode != http.StatusOK {
			t.Fatalf("list subscriptions before invalid: %d %s", beforeResp.StatusCode, beforeData)
		}
		beforeCount := len(decode(t, beforeData)["items"].([]any))

		invalidBodies := []struct {
			name  string
			extra map[string]any
		}{
			{"null filter", map[string]any{"filter": nil}},
			{"null types", map[string]any{"filter": map[string]any{"types": nil}}},
			{"wildcard not terminal", map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*.edited"}}}},
			{"wildcard in event segment", map[string]any{"filter": map[string]any{"types": []string{"github.*.opened"}}}},
			{"partial prefix segment", map[string]any{"filter": map[string]any{"types": []string{"github.pull*.opened"}}}},
			{"partial suffix segment", map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.open*"}}}},
			{"double wildcard", map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.**"}}}},
			{"multiple wildcards", map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*.*"}}}},
			{"bare wildcard segment mixed", map[string]any{"filter": map[string]any{"types": []string{"github..*"}}}},
		}
		for _, tc := range invalidBodies {
			body := map[string]any{"consumer_id": consumerID, "source_id": srcID, "title": "Invalid filter subscription"}
			for k, v := range tc.extra {
				body[k] = v
			}
			resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, body, nil)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST subscription with %s = %d, want 400: %s", tc.name, resp.StatusCode, data)
			}
		}
		afterResp, afterData := call(t, http.MethodGet, "/api/v1/subscriptions?source_id="+srcID+"&limit=100", adminToken, nil, nil)
		if afterResp.StatusCode != http.StatusOK {
			t.Fatalf("list subscriptions after invalid: %d %s", afterResp.StatusCode, afterData)
		}
		if afterCount := len(decode(t, afterData)["items"].([]any)); afterCount != beforeCount {
			t.Fatalf("rejected POST created subscriptions: before=%d after=%d", beforeCount, afterCount)
		}

		// PATCH rejects the same input shapes and leaves the stored filter intact.
		targetConsumer, _ := createConsumer(t, "filter-patch-invalid-"+suffix)
		target := ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": targetConsumer, "source_id": srcID,
			"filter": map[string]any{"types": []string{"github.issue.opened"}},
		})
		targetID := target["id"].(string)
		patchBodies := []struct {
			name string
			body map[string]any
		}{
			{"null filter", map[string]any{"filter": nil}},
			{"null types", map[string]any{"filter": map[string]any{"types": nil}}},
			{"wildcard not terminal", map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*.edited"}}}},
			{"partial prefix segment", map[string]any{"filter": map[string]any{"types": []string{"github.pull*.opened"}}}},
			{"double wildcard", map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.**"}}}},
		}
		for _, tc := range patchBodies {
			resp, data := call(t, http.MethodPatch, "/api/v1/subscriptions/"+targetID, adminToken, tc.body, nil)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("PATCH subscription with %s = %d, want 400: %s", tc.name, resp.StatusCode, data)
			}
		}
		got := ghGetSub(t, baseURL, adminToken, targetID)
		ghAssertScope(t, got, ghScopeCurrent, "PATCH rejected subscription")
		if types := ghFilterTypes(got); len(types) != 1 || types[0] != "github.issue.opened" {
			t.Fatalf("rejected PATCH mutated filter: %v", got["filter"])
		}
	})

	t.Run("two subscribers on one source disagree and sources are isolated", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo1 := "acme/filter-iso1-" + suffix
		repo2 := "acme/filter-iso2-" + suffix
		src1 := createSource(t, map[string]any{"name": "filter-iso1-" + suffix, "kind": "webhook", "provider": "github", "external_id": repo1})
		src2 := createSource(t, map[string]any{"name": "filter-iso2-" + suffix, "kind": "webhook", "provider": "github", "external_id": repo2})
		src1ID := src1["source"].(map[string]any)["id"].(string)
		src2ID := src2["source"].(map[string]any)["id"].(string)
		src1UUID := uuid.MustParse(src1ID)
		src2UUID := uuid.MustParse(src2ID)

		consumerA, keyA := createConsumer(t, "filter-iso-a-"+suffix) // wildcard PR, subscribed to both sources
		consumerB, keyB := createConsumer(t, "filter-iso-b-"+suffix) // exact issue on source 1
		consumerC, keyC := createConsumer(t, "filter-iso-c-"+suffix) // wildcard PR excluding bot on source 1

		ghCreateSub(t, baseURL, adminToken, map[string]any{"consumer_id": consumerA, "source_id": src1ID, "filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		ghCreateSub(t, baseURL, adminToken, map[string]any{"consumer_id": consumerA, "source_id": src2ID, "filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		ghCreateSub(t, baseURL, adminToken, map[string]any{"consumer_id": consumerB, "source_id": src1ID, "filter": map[string]any{"types": []string{"github.issue.opened"}}})
		ghCreateSub(t, baseURL, adminToken, map[string]any{"consumer_id": consumerC, "source_id": src1ID, "filter": map[string]any{"types": []string{"github.pull_request.*"}, "exclude_actors": []string{"dependabot[bot]"}}})

		ghInsertEvent(t, testApp.Pool(), src1UUID, "iso-pr-"+suffix, "github.pull_request.opened", map[string]any{"repository": repo1, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), src1UUID, "iso-issue-"+suffix, "github.issue.opened", map[string]any{"repository": repo1, "actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), src1UUID, "iso-bot-"+suffix, "github.pull_request.opened", map[string]any{"repository": repo1, "actor": "dependabot[bot]"})

		claimA := ghClaim(t, baseURL, consumerA, keyA)
		claimedA := ghClaimTypes(claimA)
		if len(claimA) != 2 || claimedA["iso-pr-"+suffix] != "github.pull_request.opened" || claimedA["iso-bot-"+suffix] != "github.pull_request.opened" {
			t.Fatalf("consumer A claim = %v, want source1 iso-pr and iso-bot", claimedA)
		}
		for _, it := range claimA {
			if it["event"].(map[string]any)["source_id"] != src1ID {
				t.Fatalf("consumer A source1 claim leaked another source: %v", it["event"])
			}
		}
		claimB := ghClaim(t, baseURL, consumerB, keyB)
		if len(claimB) != 1 || claimB[0]["event"].(map[string]any)["external_id"] != "iso-issue-"+suffix {
			t.Fatalf("consumer B claim = %v, want only iso-issue", ghClaimTypes(claimB))
		}
		claimC := ghClaim(t, baseURL, consumerC, keyC)
		if len(claimC) != 1 || claimC[0]["event"].(map[string]any)["external_id"] != "iso-pr-"+suffix {
			t.Fatalf("actor-excluded consumer C claim = %v, want only iso-pr (iso-bot excluded)", ghClaimTypes(claimC))
		}

		ghInsertEvent(t, testApp.Pool(), src2UUID, "iso2-pr-"+suffix, "github.pull_request.edited", map[string]any{"repository": repo2, "actor": "alice"})
		claimA = ghClaim(t, baseURL, consumerA, keyA)
		if len(claimA) != 1 || claimA[0]["event"].(map[string]any)["source_id"] != src2ID || claimA[0]["event"].(map[string]any)["external_id"] != "iso2-pr-"+suffix {
			t.Fatalf("consumer A claim after source2 event = %v, want only source2 iso2-pr", ghClaimTypes(claimA))
		}
		if got := ghClaim(t, baseURL, consumerB, keyB); len(got) != 0 {
			t.Fatalf("source2 event leaked into source1 subscriber B: %v", ghClaimTypes(got))
		}
	})

	t.Run("generic and watcher subscriptions keep literal exact matching", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		gen := createSource(t, map[string]any{"name": "filter-generic-" + suffix, "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
		genID := gen["source"].(map[string]any)["id"].(string)
		genUUID := uuid.MustParse(genID)

		consumerStar, keyStar := createConsumer(t, "filter-generic-star-"+suffix)
		starSub := ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": consumerStar, "source_id": genID,
			"filter": map[string]any{"types": []string{"*"}},
		})
		ghAssertScope(t, starSub, ghScopeCurrent, "generic star subscription")
		consumerPattern, keyPattern := createConsumer(t, "filter-generic-pattern-"+suffix)
		ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": consumerPattern, "source_id": genID,
			"filter": map[string]any{"types": []string{"github.pull_request.*"}},
		})

		ghInsertEvent(t, testApp.Pool(), genUUID, "gen-deploy-"+suffix, "deploy.finished", map[string]any{"actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), genUUID, "gen-star-"+suffix, "*", map[string]any{"actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), genUUID, "gen-pr-"+suffix, "github.pull_request.opened", map[string]any{"actor": "alice"})
		ghInsertEvent(t, testApp.Pool(), genUUID, "gen-literal-"+suffix, "github.pull_request.*", map[string]any{"actor": "alice"})

		if got := ghClaimTypes(ghClaim(t, baseURL, consumerStar, keyStar)); len(got) != 1 || got["gen-star-"+suffix] != "*" {
			t.Fatalf("generic literal * subscription claim = %v, want only literal * event", got)
		}
		if got := ghClaimTypes(ghClaim(t, baseURL, consumerPattern, keyPattern)); len(got) != 1 || got["gen-literal-"+suffix] != "github.pull_request.*" {
			t.Fatalf("generic literal pattern subscription claim = %v, want only literal pattern event", got)
		}

		// Watcher sources keep old exact matching too.
		watcherUUID := uuid.New()
		if _, err := testApp.Pool().Exec(context.Background(), `INSERT INTO sources(id,name,kind,provider,external_id,status) VALUES($1,$2,'watcher','github','','active')`, watcherUUID, "filter-watcher-"+suffix); err != nil {
			t.Fatalf("seed watcher source: %v", err)
		}
		consumerWatchExact, keyWatchExact := createConsumer(t, "filter-watch-exact-"+suffix)
		ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": consumerWatchExact, "source_id": watcherUUID.String(),
			"filter": map[string]any{"types": []string{"github.release.published"}},
		})
		consumerWatchPattern, keyWatchPattern := createConsumer(t, "filter-watch-pattern-"+suffix)
		watchPatternSub := ghCreateSub(t, baseURL, adminToken, map[string]any{
			"consumer_id": consumerWatchPattern, "source_id": watcherUUID.String(),
			"filter": map[string]any{"types": []string{"github.release.*"}},
		})
		ghAssertScope(t, watchPatternSub, ghScopeCurrent, "watcher pattern subscription")
		ghInsertEvent(t, testApp.Pool(), watcherUUID, "watch-rel-"+suffix, "github.release.published", map[string]any{"actor": "alice", "draft": false})
		if got := ghClaimTypes(ghClaim(t, baseURL, consumerWatchExact, keyWatchExact)); len(got) != 1 || got["watch-rel-"+suffix] != "github.release.published" {
			t.Fatalf("watcher exact subscription claim = %v", got)
		}
		if got := ghClaim(t, baseURL, consumerWatchPattern, keyWatchPattern); len(got) != 0 {
			t.Fatalf("watcher literal pattern subscription claimed %v, want none (old exact semantics)", ghClaimTypes(got))
		}
	})
}
