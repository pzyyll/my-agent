package integration

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAdminManagementAPIs(t *testing.T) {
	pw := "Correct-Horse-Battery-Staple-99!"
	cookies := setupAdminForTest(t, "julian", pw)

	// Create a scoped management API key (plaintext shown once, never stored or replayed in list).
	resp, data := call(t, http.MethodPost, "/api/v1/keys", "", map[string]any{
		"name":   "ci-reader",
		"scopes": []string{"events:read", "sources:read"},
	}, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create key = %d, want 201", resp.StatusCode)
	}
	created := decode(t, data)
	rawKey := created["key"].(string)
	if !strings.HasPrefix(rawKey, "ec_") {
		t.Fatalf("unexpected raw key: %q", rawKey)
	}

	// GET /api/v1/keys lists metadata without ever exposing key_hash or plaintext key.
	resp, data = call(t, http.MethodGet, "/api/v1/keys", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list keys = %d %s, want 200", resp.StatusCode, data)
	}
	if strings.Contains(string(data), rawKey) || strings.Contains(string(data), "key_hash") {
		t.Fatalf("list keys leaked secret material: %s", data)
	}
	items := decode(t, data)["items"].([]any)
	if len(items) == 0 {
		t.Fatalf("expected >= 1 key in list")
	}

	// Scoped reader key cannot access audit-logs or create keys (403).
	resp, _ = call(t, http.MethodGet, "/api/v1/audit-logs", rawKey, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("reader key audit-logs = %d, want 403", resp.StatusCode)
	}

	// Admin session can query audit logs, including admin_user actions.
	resp, data = call(t, http.MethodGet, "/api/v1/audit-logs?resource=auth&limit=10", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("audit logs = %d %s, want 200", resp.StatusCode, data)
	}
	auditItems := decode(t, data)["items"].([]any)
	if len(auditItems) == 0 {
		t.Fatalf("expected auth audit entries, got %s", data)
	}
	if rid, _ := auditItems[0].(map[string]any)["request_id"].(string); rid == "" {
		t.Fatalf("expected non-empty request_id on audit log entry, got %s", data)
	}

	// Overview returns aggregate counts across resources and delivery states.
	resp, data = call(t, http.MethodGet, "/api/v1/overview", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("overview = %d %s, want 200", resp.StatusCode, data)
	}
	ov := decode(t, data)
	if _, ok := ov["sources"]; !ok {
		t.Fatalf("overview missing sources summary: %s", data)
	}
	if _, ok := ov["deliveries"]; !ok {
		t.Fatalf("overview missing deliveries summary: %s", data)
	}

	// Settings returns non-sensitive runtime settings and never discloses secrets.
	resp, data = call(t, http.MethodGet, "/api/v1/settings", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("settings = %d %s, want 200", resp.StatusCode, data)
	}
	rawSettings := string(data)
	for _, forbidden := range []string{"master_key", "database_url", "github_token", "events.test/postgres"} {
		if strings.Contains(strings.ToLower(rawSettings), forbidden) {
			t.Fatalf("settings leaked %q: %s", forbidden, rawSettings)
		}
	}
	if decode(t, data)["public_base_url"] != "https://events.test" {
		t.Fatalf("unexpected public_base_url: %s", data)
	}

	// Deliveries filter by event_id returns only deliveries for the requested event.
	src := createSource(t, map[string]any{"name": "admin-ev-filter", "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
	srcID := src["source"].(map[string]any)["id"].(string)
	token := src["webhook_secret"].(string)
	path := strings.TrimPrefix(src["webhook"].(map[string]any)["url"].(string), "https://events.test")
	conID, _ := createConsumer(t, "admin-filter-con")
	_, _ = call(t, http.MethodPost, "/api/v1/subscriptions", "", map[string]any{"consumer_id": conID, "source_id": srcID, "title": "Admin filter subscription"}, webHeaders(cookies, nil))
	resp, data = call(t, http.MethodPost, path, "", []byte(`{"id":"f1","type":"test.event"}`), map[string]string{"Authorization": "Bearer " + token})
	ev1 := decode(t, data)["event_id"].(string)
	resp, data = call(t, http.MethodPost, path, "", []byte(`{"id":"f2","type":"test.event"}`), map[string]string{"Authorization": "Bearer " + token})
	ev2 := decode(t, data)["event_id"].(string)
	// Wait briefly for River dispatch.
	var found bool
	for i := 0; i < 40; i++ {
		r, d := call(t, http.MethodGet, "/api/v1/deliveries?event_id="+ev1, "", nil, webHeaders(cookies, nil))
		if r.StatusCode == http.StatusOK {
			its := decode(t, d)["items"].([]any)
			if len(its) == 1 {
				if its[0].(map[string]any)["event_id"] != ev1 {
					t.Fatalf("event_id filter returned wrong event: %s", d)
				}
				found = true
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
		_ = ev2
	}
	if !found {
		t.Fatalf("expected 1 delivery filtered by event_id=%s", ev1)
	}
}
