package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/app"
	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/store"
)

func startValidationDisabledApp(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	dbName, _ := ghTempDB(t)
	cfg := ghTestConfig(ghDSNFor(t, dbName))
	cfg.RequestValidationEnabled = false
	ctx, cancel := context.WithCancel(context.Background())
	inst, err := app.New(ctx, cfg, zap.NewNop())
	if err != nil {
		cancel()
		t.Fatalf("start validation-disabled app: %v", err)
	}
	srv := httptest.NewServer(inst.Handler())
	admin, _, err := auth.CreateKey(context.Background(), store.New(inst.Pool()), "validation-off-admin", auth.AllScopes)
	if err != nil {
		srv.Close()
		inst.Close()
		cancel()
		t.Fatalf("create validation-disabled admin key: %v", err)
	}
	t.Cleanup(func() {
		srv.Close()
		inst.Close()
		cancel()
	})
	return srv, admin
}

func validationHTTP(t *testing.T, base, method, path, token string, body any, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var reader io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		reader = bytes.NewReader(b)
	case string:
		reader = strings.NewReader(b)
	default:
		raw, err := json.Marshal(b)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, base+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if reader != nil {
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

func TestReceiverStrictValidationWhenGlobalValidationDisabled(t *testing.T) {
	srv, admin := startValidationDisabledApp(t)
	base := srv.URL

	// Existing API endpoints keep honoring RequestValidationEnabled=false: unknown fields stay ignored as before.
	resp, data := validationHTTP(t, base, http.MethodPost, "/api/v1/consumers", admin, map[string]any{
		"name": "legacy-unknown-" + uuid.NewString()[:8], "unexpected_legacy_field": true,
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("old API with validation disabled = %d, want 201 (config semantics must not change): %s", resp.StatusCode, data)
	}
	consumerID := decode(t, data)["id"].(string)

	// Issue a connection with the old management API.
	resp, data = validationHTTP(t, base, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", admin, nil, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create connection: %d %s", resp.StatusCode, data)
	}
	created := decode(t, data)
	code := connectionCode(t, created["connection_url"].(string))

	// Pair request bodies are strictly validated even with the global toggle off, and rejected requests never consume
	// the code or echo it back.
	for _, tc := range []struct {
		name string
		body any
	}{
		{"unknown field", map[string]any{"code": code, "extra": true}},
		{"missing code", map[string]any{}},
		{"wrong type", map[string]any{"code": 42}},
		{"code over max length", map[string]any{"code": strings.Repeat("a", 513)}},
	} {
		resp, data := validationHTTP(t, base, http.MethodPost, "/api/v1/receiver/pair", "", tc.body, nil)
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
			t.Errorf("%s: pair status = %d content-type=%q, want 400 problem: %s", tc.name, resp.StatusCode, resp.Header.Get("Content-Type"), data)
		}
		if strings.Contains(string(data), code) || strings.Contains(string(data), strings.Repeat("a", 40)) {
			t.Errorf("%s: pair validation error echoed credential: %s", tc.name, data)
		}
	}

	// Oversized pair bodies are rejected with 413 before validation or handler, for known and unknown lengths, and do
	// not consume the pending code.
	big := []byte(`{"code":"` + code + `","padding":"` + strings.Repeat("x", 5000) + `"}`)
	resp, data = validationHTTP(t, base, http.MethodPost, "/api/v1/receiver/pair", "", big, nil)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized pair with content length = %d, want 413: %s", resp.StatusCode, data)
	}
	if strings.Contains(string(data), code) || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("oversized pair response leaked code or missed no-store: headers=%v body=%s", resp.Header, data)
	}
	// Unknown-length body (chunked) takes the streaming limit path.
	req, err := http.NewRequest(http.MethodPost, base+"/api/v1/receiver/pair", io.NopCloser(bytes.NewReader(big)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	chunkResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	chunkData, _ := io.ReadAll(chunkResp.Body)
	chunkResp.Body.Close()
	if chunkResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized chunked pair = %d, want 413: %s", chunkResp.StatusCode, chunkData)
	}

	resp, data = validationHTTP(t, base, http.MethodPost, "/api/v1/receiver/pair", "", map[string]any{"code": code}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pending code must survive rejected pair attempts: %d %s", resp.StatusCode, data)
	}
	token := decode(t, data)["token"].(string)

	// Prepare a subscription owned by this consumer through the management API.
	resp, data = validationHTTP(t, base, http.MethodPost, "/api/v1/sources", admin, map[string]any{
		"name": "val-src-" + uuid.NewString()[:8], "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "hmac_sha256"},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create source: %d %s", resp.StatusCode, data)
	}
	sourceID := decode(t, data)["source"].(map[string]any)["id"].(string)
	resp, data = validationHTTP(t, base, http.MethodPost, "/api/v1/subscriptions", admin, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Validation toggle subscription",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription: %d %s", resp.StatusCode, data)
	}
	sub := decode(t, data)
	subID := sub["id"].(string)
	if sub["enabled"] != true {
		t.Fatalf("new subscription enabled = %v, want true", sub["enabled"])
	}

	// Receiver PATCH requires exactly {enabled: bool}: an empty object must never pause the subscription.
	for _, tc := range []struct {
		name string
		body any
	}{
		{"empty object", map[string]any{}},
		{"unknown filter field", map[string]any{"enabled": true, "filter": map[string]any{"types": []string{"x"}}}},
		{"unknown scope field", map[string]any{"enabled": true, "scope_mode": "current"}},
		{"wrong type", map[string]any{"enabled": "false"}},
		{"null enabled", map[string]any{"enabled": nil}},
	} {
		resp, data := validationHTTP(t, base, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, token, tc.body, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: receiver PATCH status = %d, want 400: %s", tc.name, resp.StatusCode, data)
		}
		if strings.Contains(string(data), token) {
			t.Errorf("%s: receiver PATCH error echoed token: %s", tc.name, data)
		}
	}
	// Rejected patches leave the subscription enabled and otherwise unchanged.
	resp, data = validationHTTP(t, base, http.MethodGet, "/api/v1/receiver/subscriptions/"+subID, token, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("read subscription after rejected patches: %d %s", resp.StatusCode, data)
	}
	after := decode(t, data)
	if after["enabled"] != true || after["consumer_id"] != consumerID || after["source_id"] != sourceID {
		t.Fatalf("rejected receiver PATCH mutated subscription: %s", data)
	}
	// A valid strict body still works when the global toggle is off.
	resp, data = validationHTTP(t, base, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, token, map[string]any{"enabled": false}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["enabled"] != false {
		t.Fatalf("valid receiver pause: %d %s", resp.StatusCode, data)
	}
	resp, data = validationHTTP(t, base, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, token, map[string]any{"enabled": true}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["enabled"] != true {
		t.Fatalf("valid receiver resume: %d %s", resp.StatusCode, data)
	}
}
