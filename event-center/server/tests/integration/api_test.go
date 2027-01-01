package integration

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/wait"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/app"
	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/store"
)

var (
	baseURL    string
	adminToken string
	testApp    *app.App
	testHTTP   *httptest.Server
	fakeGH     *httptest.Server
	ghReleases []map[string]any
	ghETag     = `"v1"`
)

func TestMain(m *testing.M) {
	ctx := context.Background()
	container, err := postgres.Run(ctx, "postgres:18-alpine",
		postgres.WithDatabase("eventcenter"),
		postgres.WithUsername("eventcenter"),
		postgres.WithPassword("eventcenter"),
		testcontainers.WithWaitStrategy(wait.ForLog("database system is ready to accept connections").WithOccurrence(2).WithStartupTimeout(90*time.Second)),
	)
	if err != nil {
		fmt.Fprintln(os.Stderr, "postgres container:", err)
		os.Exit(1)
	}
	dsn, err := container.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fakeGH = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/repos/") && strings.Contains(r.URL.Path, "/releases") {
			if r.Header.Get("If-None-Match") == ghETag {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", ghETag)
			_ = json.NewEncoder(w).Encode(ghReleases)
			return
		}
		http.NotFound(w, r)
	}))
	cfg := config.Config{
		Env: "test", HTTPAddr: "127.0.0.1:0", DatabaseURL: dsn, MasterKey: bytes.Repeat([]byte{7}, 32),
		PublicBaseURL: "https://events.test", LeaseTTL: 3 * time.Second, MaxAttempts: 2, RetryBase: 200 * time.Millisecond, RetryMax: 500 * time.Millisecond,
		ClaimDefaultWait: 500 * time.Millisecond, ClaimMaxWait: 5 * time.Second, ClaimDefaultLimit: 10, ClaimMaxLimit: 100, BodyLimitBytes: 4096,
		AcknowledgedRetention: 24 * time.Hour, GitHubAPIBaseURL: fakeGH.URL, WatcherPollInterval: 200 * time.Millisecond, CleanupInterval: time.Hour,
		ShutdownTimeout: 2 * time.Second, LogLevel: "error", RequestValidationEnabled: true,
	}
	runCtx, cancel := context.WithCancel(context.Background())
	a, err := app.New(runCtx, cfg, zap.NewNop())
	if err != nil {
		fmt.Fprintln(os.Stderr, "app:", err)
		os.Exit(1)
	}
	key, _, err := auth.CreateKey(ctx, store.New(a.Pool()), "admin", auth.AllScopes)
	if err != nil {
		fmt.Fprintln(os.Stderr, "admin key:", err)
		os.Exit(1)
	}
	adminToken = key
	testApp = a
	testHTTP = httptest.NewServer(a.Handler())
	baseURL = testHTTP.URL
	code := m.Run()
	testHTTP.Close()
	a.Close()
	cancel()
	_ = container.Terminate(context.Background())
	os.Exit(code)
}

func call(t *testing.T, method, path, token string, body any, headers map[string]string) (*http.Response, []byte) {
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
			raw, _ = json.Marshal(body)
		}
	}
	if raw != nil {
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, baseURL+path, reader)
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

func decode(t *testing.T, data []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("decode %s: %v", string(data), err)
	}
	return m
}

func signSecret(secret string, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write(body)
	return "sha256=" + hex.EncodeToString(m.Sum(nil))
}

func createSource(t *testing.T, body map[string]any) map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/sources", adminToken, body, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create source: status %d body %s", resp.StatusCode, data)
	}
	return decode(t, data)
}

func createConsumerResource(t *testing.T, name string) string {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/consumers", adminToken, map[string]any{"name": name}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create consumer: %d %s", resp.StatusCode, data)
	}
	return decode(t, data)["id"].(string)
}

func issueAPIKey(t *testing.T, name string, scopes ...string) (id, key string) {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/keys", adminToken, map[string]any{"name": name, "scopes": scopes}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create key: status %d, want 201", resp.StatusCode)
	}
	created := decode(t, data)
	if _, ok := created["consumer_id"]; ok {
		t.Fatal("scope-only key creation returned consumer_id")
	}
	return created["id"].(string), created["key"].(string)
}

func createConsumer(t *testing.T, name string) (id, key string) {
	t.Helper()
	id = createConsumerResource(t, name)
	_, key = issueAPIKey(t, name+"-key", "deliveries:consume")
	return id, key
}

func streamPath(consumerID string) string {
	return "/api/v1/deliveries/stream?consumer_id=" + consumerID
}

func TestM2AuthSourcesAndWebhooks(t *testing.T) {
	// Unauthenticated management request is 401 Problem Details.
	resp, data := call(t, http.MethodGet, "/api/v1/sources", "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("missing auth: %d %s", resp.StatusCode, data)
	}
	// Admin creates a GitHub webhook source.
	gh := createSource(t, map[string]any{"name": "acme issues", "kind": "webhook", "provider": "github", "external_id": "acme/repo"})
	ghSource := gh["source"].(map[string]any)
	ghWebhook := gh["webhook"].(map[string]any)
	ghSecret := gh["webhook_secret"].(string)
	if ghSecret == "" || ghWebhook["verification_type"] != "hmac_sha256" || !strings.HasPrefix(ghWebhook["url"].(string), "https://events.test/hooks/") {
		t.Fatalf("unexpected webhook source response: %s", data)
	}
	// Duplicate monitored GitHub repo is refused.
	resp, _ = call(t, http.MethodPost, "/api/v1/sources", adminToken, map[string]any{"name": "dup", "kind": "webhook", "provider": "github", "external_id": "acme/repo"}, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate github source status = %d, want 409", resp.StatusCode)
	}
	// Source query, pause and resume.
	id := ghSource["id"].(string)
	resp, data = call(t, http.MethodPatch, "/api/v1/sources/"+id, adminToken, map[string]any{"status": "paused"}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["source"].(map[string]any)["status"] != "paused" {
		t.Fatalf("pause source: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPatch, "/api/v1/sources/"+id, adminToken, map[string]any{"status": "active"}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("resume source: %d %s", resp.StatusCode, data)
	}
	// Generic webhook source (HMAC) and its receive flow.
	gen := createSource(t, map[string]any{"name": "deploy", "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "hmac_sha256"}})
	genURL := gen["webhook"].(map[string]any)["url"].(string)
	genPath := strings.TrimPrefix(genURL, "https://events.test")
	genSecret := gen["webhook_secret"].(string)
	body := []byte(`{"id":"deploy-1","type":"deploy.finished","message":"ok"}`)
	resp, data = call(t, http.MethodPost, genPath, "", body, map[string]string{"X-Event-Center-Signature": signSecret(genSecret, body)})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("generic webhook: %d %s", resp.StatusCode, data)
	}
	eventID := decode(t, data)["event_id"].(string)
	// Duplicate external id returns success without creating a second event.
	resp, data = call(t, http.MethodPost, genPath, "", body, map[string]string{"X-Event-Center-Signature": signSecret(genSecret, body)})
	if resp.StatusCode != http.StatusOK || decode(t, data)["duplicate"] != true {
		t.Fatalf("duplicate generic webhook: %d %s", resp.StatusCode, data)
	}
	// Invalid signature never creates an event.
	bad := []byte(`{"id":"deploy-2","type":"deploy.finished"}`)
	resp, _ = call(t, http.MethodPost, genPath, "", bad, map[string]string{"X-Event-Center-Signature": "sha256=deadbeef"})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad signature status = %d, want 401", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodPost, genPath, "", bad, map[string]string{"X-Event-Center-Signature": signSecret(genSecret, bad)})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("second generic event: %d", resp.StatusCode)
	}
	// Body over limit is refused 413.
	big := bytes.Repeat([]byte("a"), 5000)
	resp, _ = call(t, http.MethodPost, genPath, "", big, map[string]string{"X-Event-Center-Signature": signSecret(genSecret, big)})
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized webhook status = %d, want 413", resp.StatusCode)
	}
	// Events history.
	resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+gen["source"].(map[string]any)["id"].(string), adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 2 {
		t.Fatalf("events list: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/events/"+eventID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["type"] != "deploy.finished" {
		t.Fatalf("get event: %d %s", resp.StatusCode, data)
	}

	// GitHub webhook: signature, ping verification, PR normalization, delivery replay and repo check.
	ghPath := strings.TrimPrefix(ghWebhook["url"].(string), "https://events.test")
	prBody := []byte(`{"action":"opened","number":128,"pull_request":{"number":128,"title":"Add feature","html_url":"https://github.com/acme/repo/pull/128","created_at":"2026-12-28T08:00:00Z"},"repository":{"full_name":"acme/repo","html_url":"https://github.com/acme/repo"},"sender":{"login":"alice"}}`)
	resp, data = call(t, http.MethodPost, ghPath, "", prBody, map[string]string{"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "del-1", "X-Hub-Signature-256": signSecret(ghSecret, prBody)})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("github pr: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPost, ghPath, "", prBody, map[string]string{"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "del-1", "X-Hub-Signature-256": signSecret(ghSecret, prBody)})
	if resp.StatusCode != http.StatusOK || decode(t, data)["duplicate"] != true {
		t.Fatalf("github duplicate delivery: %d %s", resp.StatusCode, data)
	}
	// Pull request update actions are stored as formal events instead of dropped as ignored.
	for _, update := range []struct {
		action, delivery, occurredAt string
	}{
		{"synchronize", "del-pr-synchronize", "2026-12-28T09:00:00Z"},
		{"edited", "del-pr-edited", "2026-12-28T09:05:00Z"},
	} {
		updateBody := []byte(`{"action":"` + update.action + `","number":128,"pull_request":{"number":128,"title":"Add feature","html_url":"https://github.com/acme/repo/pull/128","created_at":"2026-12-28T08:00:00Z","updated_at":"` + update.occurredAt + `"},"repository":{"full_name":"acme/repo","html_url":"https://github.com/acme/repo"},"sender":{"login":"alice"}}`)
		resp, data = call(t, http.MethodPost, ghPath, "", updateBody, map[string]string{"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": update.delivery, "X-Hub-Signature-256": signSecret(ghSecret, updateBody)})
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("github pr %s: %d %s", update.action, resp.StatusCode, data)
		}
		wantType := "github.pull_request." + update.action
		resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+id+"&type="+wantType, adminToken, nil, nil)
		var items []any
		if resp.StatusCode == http.StatusOK {
			items, _ = decode(t, data)["items"].([]any)
		}
		if len(items) != 1 {
			t.Fatalf("events list for %s: %d %s", wantType, resp.StatusCode, data)
		}
		stored := items[0].(map[string]any)
		occurred, _ := time.Parse(time.RFC3339, fmt.Sprint(stored["occurred_at"]))
		wantOccurred, _ := time.Parse(time.RFC3339, update.occurredAt)
		if stored["type"] != wantType || stored["subject"] != "pull/128" || !occurred.Equal(wantOccurred) {
			t.Fatalf("stored event for %s = %v", update.action, stored)
		}
	}
	resp, _ = call(t, http.MethodPost, ghPath, "", prBody, map[string]string{"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "del-bad", "X-Hub-Signature-256": "sha256=nope"})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("github bad signature = %d, want 401", resp.StatusCode)
	}
	pingBody := []byte(`{"zen":"Keep it logically awesome.","hook_id":1}`)
	resp, data = call(t, http.MethodPost, ghPath, "", pingBody, map[string]string{"X-GitHub-Event": "ping", "X-GitHub-Delivery": "del-ping", "X-Hub-Signature-256": signSecret(ghSecret, pingBody)})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("github ping: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/sources/"+id+"/webhook", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["verified_at"] == nil {
		t.Fatalf("webhook not marked verified after ping: %d %s", resp.StatusCode, data)
	}
	issueBody := []byte(`{"action":"opened","issue":{"number":12,"title":"Bug","html_url":"https://github.com/acme/repo/issues/12","created_at":"2026-12-28T08:01:00Z"},"repository":{"full_name":"acme/other"},"sender":{"login":"bob"}}`)
	resp, _ = call(t, http.MethodPost, ghPath, "", issueBody, map[string]string{"X-GitHub-Event": "issues", "X-GitHub-Delivery": "del-2", "X-Hub-Signature-256": signSecret(ghSecret, issueBody)})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("repo mismatch status = %d, want 400", resp.StatusCode)
	}
	// Rotate secret: old secret stops working, new one works.
	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+id+"/webhook/rotate-secret", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rotate secret: %d %s", resp.StatusCode, data)
	}
	newSecret := decode(t, data)["secret"].(string)
	resp, _ = call(t, http.MethodPost, ghPath, "", prBody, map[string]string{"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "del-3", "X-Hub-Signature-256": signSecret(ghSecret, prBody)})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old secret after rotate = %d, want 401", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodPost, ghPath, "", prBody, map[string]string{"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "del-4", "X-Hub-Signature-256": signSecret(newSecret, prBody)})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("new secret after rotate = %d", resp.StatusCode)
	}
	// Delete source: the row is removed, not retained with status archived.
	resp, _ = call(t, http.MethodDelete, "/api/v1/sources/"+id, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete source: %d", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/sources/"+id, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("deleted source detail = %d, want 404", resp.StatusCode)
	}
}

func TestM3SubscriptionsAndDeliveries(t *testing.T) {
	src := createSource(t, map[string]any{"name": "m3-generic", "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
	srcID := src["source"].(map[string]any)["id"].(string)
	token := src["webhook_secret"].(string)
	path := strings.TrimPrefix(src["webhook"].(map[string]any)["url"].(string), "https://events.test")
	consumerA, keyA := createConsumer(t, "roam-home")
	consumerB, keyB := createConsumer(t, "dsh-desktop")
	// Two consumers subscribe to the same source; A excludes bot actors, B filters types.
	mkSub := func(body map[string]any) string {
		resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, body, nil)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create subscription: %d %s", resp.StatusCode, data)
		}
		return decode(t, data)["id"].(string)
	}
	mkSub(map[string]any{"consumer_id": consumerA, "source_id": srcID, "title": "M3 subscription A", "filter": map[string]any{"exclude_actors": []string{"dependabot[bot]"}}})
	subB := mkSub(map[string]any{"consumer_id": consumerB, "source_id": srcID, "title": "M3 subscription B", "filter": map[string]any{"types": []string{"deploy.finished"}}})
	// Send an event from an excluded actor; only B's type filter matches.
	post := func(id, typ, actor string) {
		body := []byte(fmt.Sprintf(`{"id":%q,"type":%q,"actor":%q,"message":"hi"}`, id, typ, actor))
		resp, data := call(t, http.MethodPost, path, "", body, map[string]string{"Authorization": "Bearer " + token})
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("webhook %s: %d %s", id, resp.StatusCode, data)
		}
	}
	post("e1", "deploy.finished", "alice")
	// Wait for River dispatch jobs to create deliveries (asynchronous).
	deadline := time.Now().Add(10 * time.Second)
	var deliveriesB []any
	for time.Now().Before(deadline) {
		resp, data := call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subB, adminToken, nil, nil)
		if resp.StatusCode == http.StatusOK {
			deliveriesB = decode(t, data)["items"].([]any)
			if len(deliveriesB) == 1 {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(deliveriesB) != 1 {
		t.Fatalf("dispatch did not create delivery for subscription B (got %d)", len(deliveriesB))
	}
	// Consumer B claims the delivery; empty claim eventually times out quickly.
	resp, data := call(t, http.MethodPost, "/api/v1/deliveries/claim", keyB, map[string]any{"consumer_id": consumerB, "limit": 5, "wait_seconds": 1}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("claim: %d %s", resp.StatusCode, data)
	}
	claimed := decode(t, data)["items"].([]any)
	if len(claimed) != 1 {
		t.Fatalf("claimed = %d, want 1: %s", len(claimed), data)
	}
	item := claimed[0].(map[string]any)
	deliveryID := item["delivery_id"].(string)
	lease := item["lease_token"].(string)
	if item["event"].(map[string]any)["type"] != "deploy.finished" {
		t.Fatalf("claimed event type: %v", item["event"])
	}
	// Selecting consumer A cannot ACK a delivery owned by consumer B.
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/ack", keyA, map[string]any{"consumer_id": consumerA, "lease_token": lease}, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-consumer ack = %d, want 404", resp.StatusCode)
	}
	// Wrong token is 409; correct ACK succeeds and is idempotent.
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/ack", keyB, map[string]any{"consumer_id": consumerB, "lease_token": "wrong"}, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("wrong lease ack = %d, want 409", resp.StatusCode)
	}
	for i := 0; i < 2; i++ {
		resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/ack", keyB, map[string]any{"consumer_id": consumerB, "lease_token": lease}, nil)
		if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "acknowledged" {
			t.Fatalf("ack #%d: %d %s", i, resp.StatusCode, data)
		}
	}
	// NACK retry -> dead letter after max attempts (MaxAttempts=2), then manual replay.
	post("e2", "deploy.finished", "bob")
	time.Sleep(800 * time.Millisecond)
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/claim", keyB, map[string]any{"consumer_id": consumerB, "limit": 5, "wait_seconds": 2}, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("claim e2: %d %s", resp.StatusCode, data)
	}
	it2 := decode(t, data)["items"].([]any)[0].(map[string]any)
	id2, lease2 := it2["delivery_id"].(string), it2["lease_token"].(string)
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+id2+"/nack", keyB, map[string]any{"consumer_id": consumerB, "lease_token": lease2, "error": "busy"}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "retry" {
		t.Fatalf("nack e2: %d %s", resp.StatusCode, data)
	}
	time.Sleep(300 * time.Millisecond)
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/claim", keyB, map[string]any{"consumer_id": consumerB, "limit": 5, "wait_seconds": 2}, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("re-claim e2: %d %s", resp.StatusCode, data)
	}
	it2 = decode(t, data)["items"].([]any)[0].(map[string]any)
	id2, lease2 = it2["delivery_id"].(string), it2["lease_token"].(string)
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+id2+"/nack", keyB, map[string]any{"consumer_id": consumerB, "lease_token": lease2, "error": "still busy"}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "dead_letter" {
		t.Fatalf("dead letter e2: %d %s", resp.StatusCode, data)
	}
	// Consumer key cannot replay (403 without deliveries:replay), admin can.
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/"+id2+"/replay", keyB, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumer replay = %d, want 403", resp.StatusCode)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+id2+"/replay", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "pending" {
		t.Fatalf("admin replay: %d %s", resp.StatusCode, data)
	}
	// Lease expiry: claim a replayed delivery, wait past lease TTL, another claim recovers it.
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/claim", keyB, map[string]any{"consumer_id": consumerB, "limit": 5, "wait_seconds": 1}, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("claim replayed: %d %s", resp.StatusCode, data)
	}
	time.Sleep(3200 * time.Millisecond)
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/claim", keyB, map[string]any{"consumer_id": consumerB, "limit": 5, "wait_seconds": 1}, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("claim after lease expiry: %d %s", resp.StatusCode, data)
	}
	// Disabled subscription receives no new events.
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subB, adminToken, map[string]any{"enabled": false}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("disable subscription: %d %s", resp.StatusCode, data)
	}
	post("e3", "deploy.finished", "carol")
	time.Sleep(800 * time.Millisecond)
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subB, adminToken, nil, nil)
	if len(decode(t, data)["items"].([]any)) != 2 {
		t.Fatalf("disabled subscription received a delivery: %s", data)
	}
	// Revoked key fails immediately (401).
	tempKeyID, tempKey := issueAPIKey(t, "temp", "deliveries:consume")
	resp, _ = call(t, http.MethodDelete, "/api/v1/keys/"+tempKeyID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke key: %d", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/claim", tempKey, map[string]any{"consumer_id": consumerA, "limit": 1, "wait_seconds": 0}, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked key claim = %d, want 401", resp.StatusCode)
	}
	// Two consumers never steal each other's deliveries: A gets e1? A excluded only bots; e1/e2/e3 from alice/bob/carol all match A, check A's claim only returns A's events.
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/claim", keyA, map[string]any{"consumer_id": consumerA, "limit": 10, "wait_seconds": 2}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("claim A: %d %s", resp.StatusCode, data)
	}
	for _, it := range decode(t, data)["items"].([]any) {
		if it.(map[string]any)["delivery_id"] == deliveryID {
			t.Fatalf("consumer A claimed consumer B's delivery")
		}
	}
}

func TestScopeOnlyKeyClaimsMultipleConsumers(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := createSource(t, map[string]any{
		"name": "shared-key-" + suffix, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	})
	srcID := src["source"].(map[string]any)["id"].(string)
	token := src["webhook_secret"].(string)
	path := strings.TrimPrefix(src["webhook"].(map[string]any)["url"].(string), "https://events.test")

	consumerA := createConsumerResource(t, "shared-key-a-"+suffix)
	consumerB := createConsumerResource(t, "shared-key-b-"+suffix)
	mkSub := func(consumerID string) string {
		resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
			"consumer_id": consumerID, "source_id": srcID, "title": "Shared key subscription",
		}, nil)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create subscription: %d %s", resp.StatusCode, data)
		}
		return decode(t, data)["id"].(string)
	}
	subA := mkSub(consumerA)
	subB := mkSub(consumerB)
	_, sharedKey := issueAPIKey(t, "shared-key-"+suffix, "deliveries:consume")

	body := []byte(fmt.Sprintf(`{"id":%q,"type":"deploy.finished","actor":"alice"}`, "shared-key-ev-"+suffix))
	resp, data := call(t, http.MethodPost, path, "", body, map[string]string{"Authorization": "Bearer " + token})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("deliver webhook: %d %s", resp.StatusCode, data)
	}
	eventID := decode(t, data)["event_id"].(string)
	deliveryFor := func(subID string) string {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for {
			resp, data := call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID+"&event_id="+eventID, adminToken, nil, nil)
			if resp.StatusCode == http.StatusOK {
				items := decode(t, data)["items"].([]any)
				if len(items) == 1 {
					return items[0].(map[string]any)["id"].(string)
				}
			}
			if time.Now().After(deadline) {
				t.Fatalf("delivery for subscription %s not created: %d %s", subID, resp.StatusCode, data)
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	deliveryA := deliveryFor(subA)
	deliveryB := deliveryFor(subB)

	claim := func(consumerID, wantDelivery string) string {
		t.Helper()
		resp, data := call(t, http.MethodPost, "/api/v1/deliveries/claim", sharedKey, map[string]any{
			"consumer_id": consumerID, "limit": 10, "wait_seconds": 1,
		}, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("claim consumer %s: %d %s", consumerID, resp.StatusCode, data)
		}
		items := decode(t, data)["items"].([]any)
		if len(items) != 1 {
			t.Fatalf("claim consumer %s returned %d deliveries, want 1: %s", consumerID, len(items), data)
		}
		item := items[0].(map[string]any)
		if item["delivery_id"] != wantDelivery {
			t.Fatalf("claim consumer %s returned delivery %v, want %s", consumerID, item["delivery_id"], wantDelivery)
		}
		return item["lease_token"].(string)
	}
	leaseA := claim(consumerA, deliveryA)
	leaseB := claim(consumerB, deliveryB)
	if leaseA == "" || leaseB == "" {
		t.Fatal("claimed delivery returned an empty lease token")
	}

	// consumer_id is required by claim, ack and nack even with a valid consume key.
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/claim", sharedKey, map[string]any{"limit": 1, "wait_seconds": 0}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("claim without consumer_id = %d, want 400", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryA+"/ack", sharedKey, map[string]any{"lease_token": leaseA}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("ack without consumer_id = %d, want 400", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryB+"/nack", sharedKey, map[string]any{"lease_token": leaseB}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("nack without consumer_id = %d, want 400", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/claim", sharedKey, map[string]any{
		"consumer_id": uuid.NewString(), "limit": 1, "wait_seconds": 0,
	}, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("claim for unknown consumer = %d, want 403", resp.StatusCode)
	}

	// The same key acts on each queue only through the selected active consumer.
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryA+"/ack", sharedKey, map[string]any{
		"consumer_id": consumerB, "lease_token": leaseA,
	}, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("ack delivery A as consumer B = %d, want 404", resp.StatusCode)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryA+"/ack", sharedKey, map[string]any{
		"consumer_id": consumerA, "lease_token": leaseA,
	}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "acknowledged" {
		t.Fatalf("ack delivery A as consumer A: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryB+"/nack", sharedKey, map[string]any{
		"consumer_id": consumerB, "lease_token": leaseB, "error": "retry",
	}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "retry" {
		t.Fatalf("nack delivery B as consumer B: %d %s", resp.StatusCode, data)
	}
}

func TestDeleteRevokedAPIKey(t *testing.T) {
	id, _ := issueAPIKey(t, "delete-me-"+uuid.NewString()[:8], "events:read")
	resp, _ := call(t, http.MethodDelete, "/api/v1/keys/"+id+"/permanent", adminToken, nil, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("delete active key = %d, want 409", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/keys/"+id, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke key = %d, want 204", resp.StatusCode)
	}
	if !apiKeyListed(t, id) {
		t.Fatal("revoked key disappeared from the list")
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/keys/"+id+"/permanent", adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete revoked key = %d, want 204", resp.StatusCode)
	}
	if apiKeyListed(t, id) {
		t.Fatal("deleted key is still listed")
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/keys/"+id+"/permanent", adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("delete missing key = %d, want 404", resp.StatusCode)
	}
}

func apiKeyListed(t *testing.T, id string) bool {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/keys?limit=100", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list keys: %d", resp.StatusCode)
	}
	for _, item := range decode(t, data)["items"].([]any) {
		if item.(map[string]any)["id"] == id {
			return true
		}
	}
	return false
}

func TestM4GitHubReleaseWatcher(t *testing.T) {
	published := func(s string) *string { return &s }
	ghReleases = []map[string]any{
		{"id": 1, "tag_name": "v1.0.0", "name": "v1.0.0", "draft": false, "prerelease": false, "html_url": "https://github.com/acme/widgets/releases/tag/v1.0.0", "published_at": "2026-01-01T00:00:00Z", "created_at": "2026-01-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
		{"id": 2, "tag_name": "v1.1.0-beta.1", "name": "beta", "draft": false, "prerelease": true, "html_url": "https://github.com/acme/widgets/releases/tag/v1.1.0-beta.1", "published_at": "2026-02-01T00:00:00Z", "created_at": "2026-02-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
	}
	resp, data := call(t, http.MethodPost, "/api/v1/sources", adminToken, map[string]any{"name": "Bun-ish releases", "kind": "watcher", "provider": "github", "config": map[string]any{"repository": "acme/widgets", "interval_seconds": 60, "include_prereleases": false}}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create watcher: %d %s", resp.StatusCode, data)
	}
	created := decode(t, data)
	srcID := created["source"].(map[string]any)["id"].(string)
	if created["watcher"].(map[string]any)["known_count"].(float64) != 1 {
		t.Fatalf("baseline should know only the stable release: %v", created["watcher"])
	}
	// Manual check with no new eligible release: 0 new events, ETag request returns 304 (no duplicate).
	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+srcID+"/watcher/check", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["new_events"].(float64) != 0 {
		t.Fatalf("first check: %d %s", resp.StatusCode, data)
	}
	// Publish a new stable release and promote the prerelease to stable -> two new events, oldest first.
	ghETag = `"v2"`
	ghReleases = []map[string]any{
		{"id": 3, "tag_name": "v1.2.0", "name": "v1.2.0", "draft": false, "prerelease": false, "html_url": "https://github.com/acme/widgets/releases/tag/v1.2.0", "published_at": "2026-03-01T00:00:00Z", "created_at": "2026-03-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
		{"id": 2, "tag_name": "v1.1.0", "name": "v1.1.0", "draft": false, "prerelease": false, "html_url": "https://github.com/acme/widgets/releases/tag/v1.1.0", "published_at": "2026-02-15T00:00:00Z", "created_at": "2026-02-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
		{"id": 1, "tag_name": "v1.0.0", "name": "v1.0.0", "draft": false, "prerelease": false, "html_url": "https://github.com/acme/widgets/releases/tag/v1.0.0", "published_at": "2026-01-01T00:00:00Z", "created_at": "2026-01-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
		{"id": 4, "tag_name": "v1.3.0-beta", "name": "beta2", "draft": false, "prerelease": true, "html_url": "https://github.com/acme/widgets/releases/tag/v1.3.0-beta", "published_at": "2026-04-01T00:00:00Z", "created_at": "2026-04-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
	}
	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+srcID+"/watcher/check", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["new_events"].(float64) != 2 {
		t.Fatalf("promotion check: %d %s", resp.StatusCode, data)
	}
	time.Sleep(800 * time.Millisecond)
	// Both events stored; prerelease v1.3.0-beta is not.
	resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+srcID, adminToken, nil, nil)
	items := decode(t, data)["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("release events count = %d, want 2: %s", len(items), data)
	}
	// Second check with same ETag: no duplicates.
	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+srcID+"/watcher/check", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["new_events"].(float64) != 0 {
		t.Fatalf("duplicate release check: %d %s", resp.StatusCode, data)
	}
	// Subscribe consumer to release source; dispatch produces deliveries.
	consumerID, _ := createConsumer(t, "release-watcher-consumer")
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{"consumer_id": consumerID, "source_id": srcID, "title": "Release watcher subscription", "filter": map[string]any{"types": []string{"github.release.published"}}}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("release subscription: %d %s", resp.StatusCode, data)
	}
	subID := decode(t, data)["id"].(string)
	ghETag = `"v3"`
	ghReleases = append([]map[string]any{{"id": 5, "tag_name": "v1.4.0", "name": "v1.4.0", "draft": false, "prerelease": false, "html_url": "https://github.com/acme/widgets/releases/tag/v1.4.0", "published_at": "2026-05-01T00:00:00Z", "created_at": "2026-05-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}}}, ghReleases...)
	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+srcID+"/watcher/check", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["new_events"].(float64) != 1 {
		t.Fatalf("new release check: %d %s", resp.StatusCode, data)
	}
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID, adminToken, nil, nil)
		if all := decode(t, data)["items"].([]any); len(all) >= 1 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID, adminToken, nil, nil)
	if len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("release delivery missing: %s", data)
	}
	_ = published
}
