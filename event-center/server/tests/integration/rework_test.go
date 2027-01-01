package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/store"
)

func newAdminKey(t *testing.T, name string) string {
	t.Helper()
	key, _, err := auth.CreateKey(context.Background(), store.New(testApp.Pool()), name, auth.AllScopes)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func TestReworkIdempotencyIsolationAndSecretSafety(t *testing.T) {
	ctx := context.Background()
	admin2 := newAdminKey(t, "admin-rework")
	// 1) Same Idempotency-Key from two principals must not share a cached response.
	h1 := map[string]string{"Idempotency-Key": "shared-key-rework-1"}
	resp, data := call(t, http.MethodPost, "/api/v1/consumers", adminToken, map[string]any{"name": "idem-owner-a"}, h1)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create A: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/consumers", admin2, map[string]any{"name": "idem-owner-b"}, h1)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("same key from another principal should run separately, got %d %s", resp.StatusCode, data)
	}
	if decode(t, data)["name"] != "idem-owner-b" {
		t.Fatalf("second principal got another principal's response: %s", data)
	}

	// 2) One-time secrets are neither cached nor replayed.
	h2 := map[string]string{"Idempotency-Key": "secret-source-key-rework"}
	resp, data = call(t, http.MethodPost, "/api/v1/sources", adminToken, map[string]any{"name": "idem secret source", "kind": "webhook", "provider": "generic"}, h2)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create generic source: %d %s", resp.StatusCode, data)
	}
	secret := decode(t, data)["webhook_secret"].(string)
	var count int
	if err := testApp.Pool().QueryRow(ctx, `SELECT count(*) FROM idempotency_keys WHERE key=$1`, "secret-source-key-rework").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("response carrying webhook_secret was cached in idempotency_keys (%d rows)", count)
	}
	var leaked int
	if err := testApp.Pool().QueryRow(ctx, `SELECT count(*) FROM idempotency_keys WHERE convert_from(response_body,'UTF8') LIKE '%'||$1||'%'`, secret).Scan(&leaked); err != nil {
		t.Fatal(err)
	}
	if leaked != 0 {
		t.Fatalf("plaintext webhook secret found in idempotency cache")
	}
	// API key creation with Idempotency-Key must issue a fresh key, not replay a cached one.
	h3 := map[string]string{"Idempotency-Key": "one-time-key-rework"}
	keyBody := map[string]any{"name": "one-time", "scopes": []string{"deliveries:consume"}}
	resp, data = call(t, http.MethodPost, "/api/v1/keys", adminToken, keyBody, h3)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create key 1: status %d, want 201", resp.StatusCode)
	}
	key1 := decode(t, data)["key"].(string)
	resp, data = call(t, http.MethodPost, "/api/v1/keys", adminToken, keyBody, h3)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create key 2: status %d, want 201", resp.StatusCode)
	}
	if decode(t, data)["key"].(string) == key1 {
		t.Fatalf("one-time API key was replayed from idempotency cache")
	}
	if err := testApp.Pool().QueryRow(ctx, `SELECT count(*) FROM idempotency_keys WHERE key=$1`, "one-time-key-rework").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("API key response was cached")
	}

	// 3) Consumer endpoints (claim/ack/nack) are excluded from idempotency replay.
	src := createSource(t, map[string]any{"name": "rework-idem-consume", "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
	srcID := src["source"].(map[string]any)["id"].(string)
	srcSecret := src["webhook_secret"].(string)
	path := strings.TrimPrefix(src["webhook"].(map[string]any)["url"].(string), "https://events.test")
	consumerA, keyA := createConsumer(t, "rework-claim-consumer")
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{"consumer_id": consumerA, "source_id": srcID, "title": "Rework claim subscription"}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("sub: %d %s", resp.StatusCode, data)
	}
	subID := decode(t, data)["id"].(string)
	body := []byte(`{"id":"idem-consume-evt","type":"generic.event"}`)
	resp, data = call(t, http.MethodPost, path, "", body, map[string]string{"Authorization": "Bearer " + srcSecret})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("send event: %d %s", resp.StatusCode, data)
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID, adminToken, nil, nil)
		if resp.StatusCode == http.StatusOK && len(decode(t, data)["items"].([]any)) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("dispatch timeout: %s", data)
		}
		time.Sleep(50 * time.Millisecond)
	}
	claimBody := map[string]any{"consumer_id": consumerA, "limit": 1, "wait_seconds": 0}
	h4 := map[string]string{"Idempotency-Key": "claim-key-rework"}
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/claim", keyA, claimBody, h4)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("first claim: %d %s", resp.StatusCode, data)
	}
	firstToken := decode(t, data)["items"].([]any)[0].(map[string]any)["lease_token"].(string)
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/claim", keyA, claimBody, h4)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("second claim: %d %s", resp.StatusCode, data)
	}
	if len(decode(t, data)["items"].([]any)) != 0 {
		t.Fatalf("consumer claim response was replayed from idempotency cache: %s", data)
	}
	_ = firstToken
}

func TestReworkAckNackValidLeaseAtomic(t *testing.T) {
	ctx := context.Background()
	src := createSource(t, map[string]any{"name": "rework-lease", "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
	srcID := src["source"].(map[string]any)["id"].(string)
	srcSecret := src["webhook_secret"].(string)
	path := strings.TrimPrefix(src["webhook"].(map[string]any)["url"].(string), "https://events.test")
	consumerID, key := createConsumer(t, "rework-lease-consumer")
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{"consumer_id": consumerID, "source_id": srcID, "title": "Rework lease subscription"}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("sub: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPost, path, "", []byte(`{"id":"lease-e1","type":"generic.event"}`), map[string]string{"Authorization": "Bearer " + srcSecret})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("send: %d %s", resp.StatusCode, data)
	}
	claim := func() (string, string) {
		resp, data := call(t, http.MethodPost, "/api/v1/deliveries/claim", key, map[string]any{"consumer_id": consumerID, "limit": 1, "wait_seconds": 2}, nil)
		if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
			t.Fatalf("claim: %d %s", resp.StatusCode, data)
		}
		it := decode(t, data)["items"].([]any)[0].(map[string]any)
		return it["delivery_id"].(string), it["lease_token"].(string)
	}
	id, lease := claim()
	// Expire the lease without reclaiming yet: ACK and NACK must both reject the invalid lease.
	if _, err := testApp.Pool().Exec(ctx, `UPDATE deliveries SET lease_expires_at = now() - interval '1 second' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+id+"/ack", key, map[string]any{"consumer_id": consumerID, "lease_token": lease}, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("ACK on expired lease = %d, want 409: %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+id+"/nack", key, map[string]any{"consumer_id": consumerID, "lease_token": lease, "error": "late"}, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("NACK on expired lease = %d, want 409: %s", resp.StatusCode, data)
	}
	// Re-claim yields a new lease; stale NACK must not overwrite the new lease/state.
	id2, lease2 := claim()
	if id2 != id || lease2 == lease {
		t.Fatalf("re-claim expected new lease for same delivery, id=%s/%s lease same=%v", id, id2, lease2 == lease)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+id+"/nack", key, map[string]any{"consumer_id": consumerID, "lease_token": lease, "error": "stale"}, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("stale NACK = %d, want 409: %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+srcID, adminToken, nil, nil)
	_ = data
	// New lease is still valid and can be ACKed.
	resp, data = call(t, http.MethodPost, "/api/v1/deliveries/"+id+"/ack", key, map[string]any{"consumer_id": consumerID, "lease_token": lease2}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("ACK new lease = %d: %s", resp.StatusCode, data)
	}
}

func TestReworkWatcherPrereleaseCollectedThenPromoted(t *testing.T) {
	ghETag = `"pre-rework-1"`
	ghReleases = []map[string]any{
		{"id": 20, "tag_name": "v9.0.0-beta.1", "name": "v9 beta", "draft": false, "prerelease": true, "html_url": "https://github.com/acme/promo/releases/tag/v9.0.0-beta.1", "published_at": "2026-06-01T00:00:00Z", "created_at": "2026-06-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
	}
	resp, data := call(t, http.MethodPost, "/api/v1/sources", adminToken, map[string]any{"name": "promo watcher", "kind": "watcher", "provider": "github", "config": map[string]any{"repository": "acme/promo", "interval_seconds": 60, "include_prereleases": true}}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create promo watcher: %d %s", resp.StatusCode, data)
	}
	srcID := decode(t, data)["source"].(map[string]any)["id"].(string)
	// The prerelease existed at baseline: no historical event.
	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+srcID+"/watcher/check", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["new_events"].(float64) != 0 {
		t.Fatalf("baseline check: %d %s", resp.StatusCode, data)
	}
	// Same release promoted to stable after having been collected as prerelease: must emit one stable release event.
	ghETag = `"pre-rework-2"`
	ghReleases = []map[string]any{
		{"id": 20, "tag_name": "v9.0.0", "name": "v9", "draft": false, "prerelease": false, "html_url": "https://github.com/acme/promo/releases/tag/v9.0.0", "published_at": "2026-06-02T00:00:00Z", "created_at": "2026-06-01T00:00:00Z", "author": map[string]any{"login": "maintainer"}},
	}
	resp, data = call(t, http.MethodPost, "/api/v1/sources/"+srcID+"/watcher/check", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("promotion check: %d %s", resp.StatusCode, data)
	}
	if got := decode(t, data)["new_events"].(float64); got != 1 {
		t.Fatalf("prerelease already collected then promoted to stable: new_events = %v, want 1: %s", got, data)
	}
	time.Sleep(500 * time.Millisecond)
	resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+srcID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("promoted stable event missing: %s", data)
	}
}

func TestReworkDefaultDenyUnmappedRoutes(t *testing.T) {
	resp, data := call(t, http.MethodGet, "/api/v1/not-a-mapped-route", adminToken, nil, nil)
	if resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unmapped API route with valid key = %d, want 403/404: %s", resp.StatusCode, data)
	}
	if !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("unmapped API route did not answer Problem Details: %q %s", resp.Header.Get("Content-Type"), data)
	}
	resp, data = call(t, http.MethodGet, "/not-a-route", adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("unmapped public route = %d %q %s", resp.StatusCode, resp.Header.Get("Content-Type"), data)
	}
	var body map[string]any
	_ = json.Unmarshal(data, &body)
	if body["status"] == nil {
		t.Fatalf("Problem Details missing status field: %s", data)
	}
	_ = bytes.Buffer{}
}
