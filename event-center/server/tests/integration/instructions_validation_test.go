package integration

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/app"
	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/store"
)

func siStartTempApp(t *testing.T, dbName string, mutate func(*config.Config)) (*app.App, *httptest.Server, string) {
	t.Helper()
	cfg := ghTestConfig(ghDSNFor(t, dbName))
	if mutate != nil {
		mutate(&cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	inst, err := app.New(ctx, cfg, zap.NewNop())
	if err != nil {
		cancel()
		t.Fatalf("start instructions temp app on %s: %v", dbName, err)
	}
	srv := httptest.NewServer(inst.Handler())
	admin, _, err := auth.CreateKey(context.Background(), store.New(inst.Pool()), "si-temp-admin-"+uuid.NewString()[:8], auth.AllScopes)
	if err != nil {
		srv.Close()
		inst.Close()
		cancel()
		t.Fatalf("create instructions temp admin key: %v", err)
	}
	t.Cleanup(func() {
		srv.Close()
		inst.Close()
		cancel()
	})
	return inst, srv, admin
}

func siBindTemp(t *testing.T, base, admin, consumerID string) (connID, token string) {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", admin, nil, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create temp connection: %d %s", resp.StatusCode, data)
	}
	rawURL, _ := decode(t, data)["connection_url"].(string)
	u, err := url.Parse(rawURL)
	if err != nil || u.Fragment == "" {
		t.Fatalf("temp connection_url %q: %v", rawURL, err)
	}
	pairResp, pairData := ghCall(t, base, http.MethodPost, "/api/v1/receiver/pair", "", map[string]any{"code": u.Fragment}, nil)
	if pairResp.StatusCode != http.StatusOK {
		t.Fatalf("temp receiver pair: %d %s", pairResp.StatusCode, pairData)
	}
	paired := decode(t, pairData)
	connID, _ = paired["connection_id"].(string)
	token, _ = paired["token"].(string)
	if connID == "" || token == "" {
		t.Fatalf("temp receiver pair incomplete: %s", pairData)
	}
	return connID, token
}

func siDecodeProblem(t *testing.T, resp *http.Response, raw []byte) map[string]any {
	t.Helper()
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/problem+json") {
		t.Fatalf("Content-Type = %q, want application/problem+json; body: %s", ct, raw)
	}
	var problem map[string]any
	if err := json.Unmarshal(raw, &problem); err != nil {
		t.Fatalf("decode problem %s: %v", raw, err)
	}
	return problem
}

// TestInstructionsValidationDisabledStrictness verifies that disabling the global OpenAPI validator never lets
// malformed management or receiver instruction requests through: explicit null, missing pairs, mixed receiver shapes,
// bad types, NUL and over-limit bodies are rejected without writes or echoed instruction bodies, while valid
// management and receiver updates still work. The receiver accepts the 16000-code-point boundary with a large body.
func TestInstructionsValidationDisabledStrictness(t *testing.T) {
	dbName, _ := ghTempDB(t)
	_, srv, admin := siStartTempApp(t, dbName, func(cfg *config.Config) {
		cfg.RequestValidationEnabled = false
		cfg.BodyLimitBytes = 1 << 20
		cfg.ManagementBodyLimitBytes = 1 << 20
	})
	suffix := uuid.NewString()[:8]

	srcResp, srcData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/sources", admin, map[string]any{
		"name": "si-off-" + suffix, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	}, nil)
	if srcResp.StatusCode != http.StatusCreated {
		t.Fatalf("temp create source: %d %s", srcResp.StatusCode, srcData)
	}
	sourceID := decode(t, srcData)["source"].(map[string]any)["id"].(string)

	consumerResp, consumerData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/consumers", admin, map[string]any{"name": "si-off-" + suffix}, nil)
	if consumerResp.StatusCode != http.StatusCreated {
		t.Fatalf("temp create consumer: %d %s", consumerResp.StatusCode, consumerData)
	}
	consumerID := decode(t, consumerData)["id"].(string)
	_, receiverToken := siBindTemp(t, srv.URL, admin, consumerID)

	// Management create without the OpenAPI validator still stores valid instructions and rejects explicit null and
	// invalid bodies without echoing content.
	createResp, createData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/subscriptions", admin, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": "first instructions",
		"filter": map[string]any{"types": []string{"deploy.finished"}},
	}, nil)
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription with validation disabled: %d %s", createResp.StatusCode, createData)
	}
	created := decode(t, createData)
	subID := created["id"].(string)
	siAssertSubFields(t, created, "first instructions", 1, "management")

	for _, tc := range []struct {
		name string
		body any
	}{
		{"create null instructions", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": nil}},
		{"create NUL instructions", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": "secret-create\x00"}},
		{"create over-limit instructions", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": "secret-create" + strings.Repeat("a", 16001)}},
		{"create wrong type", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": 12345}},
	} {
		resp, data := ghCall(t, srv.URL, http.MethodPost, "/api/v1/subscriptions", admin, tc.body, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: status %d, want 400: %s", tc.name, resp.StatusCode, data)
		}
		siDecodeProblem(t, resp, data)
		if strings.Contains(string(data), "secret-create") {
			t.Fatalf("%s echoed instructions content: %s", tc.name, data)
		}
	}

	before := siGetTempSub(t, srv.URL, admin, subID)
	invalidMgmt := []struct {
		name string
		body any
	}{
		{"null instructions", map[string]any{"instructions": nil, "expected_revision": 1}},
		{"null expected_revision", map[string]any{"instructions": "secret-mgmt", "expected_revision": nil}},
		{"null enabled", map[string]any{"enabled": nil}},
		{"null filter", map[string]any{"filter": nil}},
		{"null upgrade_scope", map[string]any{"upgrade_scope": nil}},
		{"missing expected_revision", map[string]any{"instructions": "secret-mgmt"}},
		{"missing instructions", map[string]any{"expected_revision": 1}},
		{"negative expected_revision", map[string]any{"instructions": "secret-mgmt", "expected_revision": -1}},
		{"string expected_revision", map[string]any{"instructions": "secret-mgmt", "expected_revision": "1"}},
		{"fractional expected_revision", map[string]any{"instructions": "secret-mgmt", "expected_revision": 1.5}},
		{"NUL instructions", map[string]any{"instructions": "secret-mgmt\x00", "expected_revision": 1}},
		{"over-limit instructions", map[string]any{"instructions": "secret-mgmt" + strings.Repeat("a", 16001), "expected_revision": 1}},
	}
	for _, tc := range invalidMgmt {
		resp, data := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/subscriptions/"+subID, admin, tc.body, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: status %d, want 400: %s", tc.name, resp.StatusCode, data)
		}
		siDecodeProblem(t, resp, data)
		if strings.Contains(string(data), "secret-mgmt") {
			t.Fatalf("%s echoed instructions content: %s", tc.name, data)
		}
		if after := siGetTempSub(t, srv.URL, admin, subID); siStateJSON(t, after) != siStateJSON(t, before) {
			t.Fatalf("%s changed subscription state: %s", tc.name, siStateJSON(t, after))
		}
	}

	// Valid combined management update still works with validation disabled.
	comboResp, comboData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/subscriptions/"+subID, admin, map[string]any{
		"instructions": "management updated while validation is off", "expected_revision": 1,
		"enabled": false, "filter": map[string]any{"types": []string{"deploy.failed"}},
	}, nil)
	if comboResp.StatusCode != http.StatusOK {
		t.Fatalf("valid management patch with validation disabled: %d %s", comboResp.StatusCode, comboData)
	}
	combo := decode(t, comboData)
	siAssertSubFields(t, combo, "management updated while validation is off", 2, "management")
	if combo["enabled"] != false {
		t.Fatalf("combined patch did not disable: %v", combo)
	}
	siAssertFilterTypes(t, combo, "deploy.failed")

	// Receiver strict shapes: mixed, partial, null, extra fields and invalid values are all 400 sanitized problems.
	beforeRx := siGetTempSub(t, srv.URL, admin, subID)
	invalidRx := []struct {
		name string
		body any
	}{
		{"empty object", map[string]any{}},
		{"instructions without expected", map[string]any{"instructions": "secret-rx"}},
		{"expected without instructions", map[string]any{"expected_revision": 2}},
		{"mixed all three", map[string]any{"enabled": true, "instructions": "secret-rx", "expected_revision": 2}},
		{"mixed enabled instructions", map[string]any{"enabled": true, "instructions": "secret-rx"}},
		{"mixed enabled expected", map[string]any{"enabled": true, "expected_revision": 2}},
		{"null instructions", map[string]any{"instructions": nil, "expected_revision": 2}},
		{"null expected_revision", map[string]any{"instructions": "secret-rx", "expected_revision": nil}},
		{"null enabled", map[string]any{"enabled": nil}},
		{"negative expected_revision", map[string]any{"instructions": "secret-rx", "expected_revision": -1}},
		{"string expected_revision", map[string]any{"instructions": "secret-rx", "expected_revision": "2"}},
		{"fractional expected_revision", map[string]any{"instructions": "secret-rx", "expected_revision": 1.5}},
		{"NUL instructions", map[string]any{"instructions": "secret-rx\x00", "expected_revision": 2}},
		{"extra consumer_id", map[string]any{"instructions": "secret-rx", "expected_revision": 2, "consumer_id": consumerID}},
		{"extra filter", map[string]any{"enabled": false, "filter": map[string]any{"types": []string{"deploy.failed"}}}},
		{"extra scope", map[string]any{"instructions": "secret-rx", "expected_revision": 2, "scope_mode": "current"}},
		{"enabled wrong type", map[string]any{"enabled": "false"}},
	}
	for _, tc := range invalidRx {
		resp, data := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, tc.body, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("receiver %s: status %d, want 400: %s", tc.name, resp.StatusCode, data)
		}
		problem := siDecodeProblem(t, resp, data)
		if problem["type"] != "about:blank#invalid_request" {
			t.Fatalf("receiver %s problem type = %v, want about:blank#invalid_request: %s", tc.name, problem["type"], data)
		}
		if problem["detail"] != "invalid request" {
			t.Fatalf("receiver %s problem detail = %v, want sanitized invalid request: %s", tc.name, problem["detail"], data)
		}
		if strings.Contains(string(data), "secret-rx") || strings.Contains(string(data), consumerID) || strings.Contains(string(data), "deploy.failed") {
			t.Fatalf("receiver %s echoed request content: %s", tc.name, data)
		}
		if after := siGetTempSub(t, srv.URL, admin, subID); siStateJSON(t, after) != siStateJSON(t, beforeRx) {
			t.Fatalf("receiver %s changed state: %s", tc.name, siStateJSON(t, after))
		}
	}

	// Receiver enabled-only and instructions updates still work with validation disabled.
	enabledResp, enabledData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, map[string]any{"enabled": true}, nil)
	if enabledResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver enabled patch with validation disabled: %d %s", enabledResp.StatusCode, enabledData)
	}
	if enabled := decode(t, enabledData); enabled["enabled"] != true {
		t.Fatalf("receiver enabled patch = %s", enabledData)
	}
	rxResp, rxData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, map[string]any{
		"instructions": "receiver update with validation disabled", "expected_revision": 2,
	}, nil)
	if rxResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver instructions patch with validation disabled: %d %s", rxResp.StatusCode, rxData)
	}
	siAssertSubFields(t, decode(t, rxData), "receiver update with validation disabled", 3, "receiver")

	// Stale revision still conflicts with validation disabled and does not echo the submitted body.
	conflictResp, conflictData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, map[string]any{
		"instructions": "stale-secret-rx", "expected_revision": 2,
	}, nil)
	if conflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("stale receiver patch with validation disabled: %d %s", conflictResp.StatusCode, conflictData)
	}
	conflictProblem := siDecodeProblem(t, conflictResp, conflictData)
	siAssertProblemType(t, conflictProblem, "instructions_conflict")
	if strings.Contains(string(conflictData), "stale-secret-rx") {
		t.Fatalf("receiver conflict echoed instructions: %s", conflictData)
	}

	// Code-point boundary over the receiver with a large body limit: 16000 four-byte emoji code points accepted
	// (about 64 KB of body, above the shared test app's 4096-byte limit), 16001 rejected sanitized.
	maxText := strings.Repeat("😀", 16000)
	if len(maxText) <= 4096 {
		t.Fatalf("boundary fixture must exceed the shared app body limit to isolate the contract limit: %d bytes", len(maxText))
	}
	maxResp, maxData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, map[string]any{
		"instructions": maxText, "expected_revision": 3,
	}, nil)
	if maxResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver 16000-code-point instructions: %d %.300s", maxResp.StatusCode, maxData)
	}
	if strings.Contains(string(maxData), "\x00") {
		t.Fatalf("receiver 16000 response contains NUL")
	}
	maxUpdated := decode(t, maxData)
	if got := maxUpdated["instructions"].(string); utf8.RuneCountInString(got) != 16000 || got != maxText {
		t.Fatalf("receiver stored instructions length = %d, want 16000 code points", utf8.RuneCountInString(got))
	}
	if maxUpdated["instructions_revision"] != float64(4) || maxUpdated["instructions_updated_by"] != "receiver" {
		t.Fatalf("receiver 16000 update metadata = %v", maxUpdated)
	}
	overText := strings.Repeat("😀", 16001)
	overResp, overData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, map[string]any{
		"instructions": overText, "expected_revision": 4,
	}, nil)
	if overResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("receiver 16001-code-point instructions: status %d, want 400: %.300s", overResp.StatusCode, overData)
	}
	overProblem := siDecodeProblem(t, overResp, overData)
	if overProblem["type"] != "about:blank#invalid_request" || overProblem["detail"] != "invalid request" || len(overData) > 1024 {
		t.Fatalf("receiver over-limit problem is not sanitized: status=%d body=%.300s", overResp.StatusCode, overData)
	}
	if strings.Contains(string(overData), "😀") || strings.Contains(string(overData), overText[:64]) {
		t.Fatalf("receiver over-limit problem echoed instructions content: %.300s", overData)
	}
	if after := siGetTempSub(t, srv.URL, admin, subID); after["instructions_revision"] != float64(4) {
		t.Fatalf("rejected over-limit receiver patch changed revision: %v", after["instructions_revision"])
	}
}

// TestInstructionsSmallBodyLimitAndUnknownLength configures small bounded body limits for management and receiver
// subscription mutations. It verifies 413 for known and unknown-length over-limit requests without echoes or state
// changes, explicit-null rejection through the bounded-body guard, and successful within-limit updates.
func TestInstructionsSmallBodyLimitAndUnknownLength(t *testing.T) {
	dbName, _ := ghTempDB(t)
	_, srv, admin := siStartTempApp(t, dbName, func(cfg *config.Config) {
		cfg.BodyLimitBytes = 512
		cfg.ManagementBodyLimitBytes = 512
	})
	suffix := uuid.NewString()[:8]
	srcResp, srcData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/sources", admin, map[string]any{
		"name": "si-small-" + suffix, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	}, nil)
	if srcResp.StatusCode != http.StatusCreated {
		t.Fatalf("small-limit create source: %d %s", srcResp.StatusCode, srcData)
	}
	sourceID := decode(t, srcData)["source"].(map[string]any)["id"].(string)
	consumerResp, consumerData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/consumers", admin, map[string]any{"name": "si-small-" + suffix}, nil)
	if consumerResp.StatusCode != http.StatusCreated {
		t.Fatalf("small-limit create consumer: %d %s", consumerResp.StatusCode, consumerData)
	}
	consumerID := decode(t, consumerData)["id"].(string)
	_, receiverToken := siBindTemp(t, srv.URL, admin, consumerID)

	createResp, createData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/subscriptions", admin, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": "ok",
	}, nil)
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("small-limit create subscription: %d %s", createResp.StatusCode, createData)
	}
	created := decode(t, createData)
	subID := created["id"].(string)
	siAssertSubFields(t, created, "ok", 1, "management")
	before := siGetTempSub(t, srv.URL, admin, subID)

	// Management body over the configured 512-byte limit: 413, no body echo, no write.
	marker := "mgmt-small-secret-" + strings.Repeat("a", 600)
	overBody, _ := json.Marshal(map[string]any{"instructions": marker, "expected_revision": 1})
	resp, data := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/subscriptions/"+subID, admin, overBody, nil)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("small-limit management patch: status %d, want 413: %s", resp.StatusCode, data)
	}
	problem := siDecodeProblem(t, resp, data)
	if problem["type"] != "about:blank#payload_too_large" || problem["detail"] != "request body exceeds limit" {
		t.Fatalf("small-limit management problem = %s", data)
	}
	if strings.Contains(string(data), "mgmt-small-secret") {
		t.Fatalf("small-limit management 413 echoed body: %s", data)
	}
	if after := siGetTempSub(t, srv.URL, admin, subID); siStateJSON(t, after) != siStateJSON(t, before) {
		t.Fatalf("small-limit management 413 changed state: %s", siStateJSON(t, after))
	}

	// Unknown-length (chunked) over-limit management body: bounded read returns 413.
	req, err := http.NewRequest(http.MethodPatch, srv.URL+"/api/v1/subscriptions/"+subID, io.NopCloser(strings.NewReader(string(overBody))))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+admin)
	req.ContentLength = -1
	chunkResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("chunked small-limit management patch: %v", err)
	}
	chunkData, _ := io.ReadAll(chunkResp.Body)
	_ = chunkResp.Body.Close()
	if chunkResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("chunked small-limit management status = %d, want 413: %s", chunkResp.StatusCode, chunkData)
	}
	if strings.Contains(string(chunkData), "mgmt-small-secret") {
		t.Fatalf("chunked small-limit 413 echoed body: %s", chunkData)
	}
	if after := siGetTempSub(t, srv.URL, admin, subID); siStateJSON(t, after) != siStateJSON(t, before) {
		t.Fatalf("chunked small-limit 413 changed state: %s", siStateJSON(t, after))
	}

	// Unknown-length within limit still reaches the handler and updates instructions.
	smallChunk := `{"instructions":"chunked small","expected_revision":1}`
	req, err = http.NewRequest(http.MethodPatch, srv.URL+"/api/v1/subscriptions/"+subID, io.NopCloser(strings.NewReader(smallChunk)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+admin)
	req.ContentLength = -1
	chunkResp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("chunked small valid management patch: %v", err)
	}
	chunkData, _ = io.ReadAll(chunkResp.Body)
	_ = chunkResp.Body.Close()
	if chunkResp.StatusCode != http.StatusOK {
		t.Fatalf("chunked small valid management status = %d, want 200: %s", chunkResp.StatusCode, chunkData)
	}
	siAssertSubFields(t, decode(t, chunkData), "chunked small", 2, "management")

	// Explicit null on management is still rejected via the bounded-body guard, with no write.
	beforeNull := siGetTempSub(t, srv.URL, admin, subID)
	resp, data = ghCall(t, srv.URL, http.MethodPatch, "/api/v1/subscriptions/"+subID, admin, map[string]any{"instructions": nil}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("small-limit management null: status %d, want 400: %s", resp.StatusCode, data)
	}
	problem = siDecodeProblem(t, resp, data)
	if problem["type"] != "about:blank#invalid_request" || problem["detail"] != "invalid request" {
		t.Fatalf("small-limit management null problem = %s", data)
	}
	if after := siGetTempSub(t, srv.URL, admin, subID); siStateJSON(t, after) != siStateJSON(t, beforeNull) {
		t.Fatalf("small-limit management null changed state: %s", siStateJSON(t, after))
	}

	// Receiver still uses the exact configured 512-byte limit.
	rxOver, _ := json.Marshal(map[string]any{"instructions": marker, "expected_revision": 2})
	resp, data = ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, rxOver, nil)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("small-limit receiver patch: status %d, want 413: %s", resp.StatusCode, data)
	}
	siDecodeProblem(t, resp, data)
	if strings.Contains(string(data), "mgmt-small-secret") {
		t.Fatalf("small-limit receiver 413 echoed body: %s", data)
	}
	if after := siGetTempSub(t, srv.URL, admin, subID); siStateJSON(t, after) != siStateJSON(t, beforeNull) {
		t.Fatalf("small-limit receiver 413 changed state: %s", siStateJSON(t, after))
	}

	// Receiver NUL instruction is rejected as a sanitized problem and does not change state.
	resp, data = ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, map[string]any{
		"instructions": "rx-small-secret\x00", "expected_revision": 2,
	}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("small-limit receiver NUL: status %d, want 400: %s", resp.StatusCode, data)
	}
	problem = siDecodeProblem(t, resp, data)
	if problem["type"] != "about:blank#invalid_request" || problem["detail"] != "invalid request" || strings.Contains(string(data), "rx-small-secret") {
		t.Fatalf("small-limit receiver NUL problem = %s", data)
	}
	if after := siGetTempSub(t, srv.URL, admin, subID); siStateJSON(t, after) != siStateJSON(t, beforeNull) {
		t.Fatalf("small-limit receiver NUL changed state: %s", siStateJSON(t, after))
	}

	// Small valid receiver enabled-only patch still works.
	enabledResp, enabledData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subID, receiverToken, map[string]any{"enabled": false}, nil)
	if enabledResp.StatusCode != http.StatusOK {
		t.Fatalf("small-limit receiver enabled patch: %d %s", enabledResp.StatusCode, enabledData)
	}
	enabled := decode(t, enabledData)
	if enabled["enabled"] != false {
		t.Fatalf("small-limit receiver enabled patch response = %s", enabledData)
	}
	siAssertSubFields(t, enabled, "chunked small", 2, "management")
}

// TestInstructionsLargeBodyRouteBoundaryAndRedaction exercises the 16000-code-point management boundary on a route
// with a large body limit and validation enabled: 16000 emoji/code points are stored, 16001 are rejected 400 with a
// sanitized problem that never echoes submitted instructions.
func TestInstructionsLargeBodyRouteBoundaryAndRedaction(t *testing.T) {
	dbName, _ := ghTempDB(t)
	_, srv, admin := siStartTempApp(t, dbName, func(cfg *config.Config) {
		cfg.BodyLimitBytes = 1 << 20
		cfg.ManagementBodyLimitBytes = 1 << 20
	})
	suffix := uuid.NewString()[:8]
	srcResp, srcData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/sources", admin, map[string]any{
		"name": "si-large-" + suffix, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	}, nil)
	if srcResp.StatusCode != http.StatusCreated {
		t.Fatalf("large-limit create source: %d %s", srcResp.StatusCode, srcData)
	}
	sourceID := decode(t, srcData)["source"].(map[string]any)["id"].(string)
	consumerResp, consumerData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/consumers", admin, map[string]any{"name": "si-large-" + suffix}, nil)
	if consumerResp.StatusCode != http.StatusCreated {
		t.Fatalf("large-limit create consumer: %d %s", consumerResp.StatusCode, consumerData)
	}
	consumerID := decode(t, consumerData)["id"].(string)

	maxEmoji := strings.Repeat("😀", 16000)
	if len(maxEmoji) != 64000 {
		t.Fatalf("emoji fixture bytes = %d, want 64000", len(maxEmoji))
	}
	createResp, createData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/subscriptions", admin, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": maxEmoji,
	}, nil)
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("large-limit create with 16000 emoji: %d %.300s", createResp.StatusCode, createData)
	}
	created := decode(t, createData)
	siAssertSubFields(t, created, maxEmoji, 1, "management")

	overEmoji := strings.Repeat("😀", 16001)
	overResp, overData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/subscriptions", admin, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation subscription", "instructions": overEmoji,
	}, nil)
	if overResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("large-limit create with 16001 emoji: status %d, want 400: %.300s", overResp.StatusCode, overData)
	}
	problem := siDecodeProblem(t, overResp, overData)
	if problem["type"] != "about:blank#invalid_request" || len(overData) > 1024 || strings.Contains(string(overData), "😀") {
		t.Fatalf("large-limit over-limit problem is not sanitized: status=%d body=%.300s", overResp.StatusCode, overData)
	}

	// Patch boundary on a fresh subscription: 16000 accepted, over-limit marker rejected without echo or write.
	plainResp, plainData := ghCall(t, srv.URL, http.MethodPost, "/api/v1/subscriptions", admin, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions validation plain",
	}, nil)
	if plainResp.StatusCode != http.StatusCreated {
		t.Fatalf("large-limit create plain: %d %s", plainResp.StatusCode, plainData)
	}
	plain := decode(t, plainData)
	plainID := plain["id"].(string)
	siAssertSubFields(t, plain, "", 0, "management")
	maxCJK := strings.Repeat("界", 16000)
	patchResp, patchData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/subscriptions/"+plainID, admin, map[string]any{
		"instructions": maxCJK, "expected_revision": 0,
	}, nil)
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("large-limit patch with 16000 CJK: %d %.300s", patchResp.StatusCode, patchData)
	}
	siAssertSubFields(t, decode(t, patchData), maxCJK, 1, "management")

	overMarker := "mgmt-large-secret" + strings.Repeat("😀", 16000)
	overPatchResp, overPatchData := ghCall(t, srv.URL, http.MethodPatch, "/api/v1/subscriptions/"+plainID, admin, map[string]any{
		"instructions": overMarker, "expected_revision": 1,
	}, nil)
	if overPatchResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("large-limit over-limit patch: status %d, want 400: %.300s", overPatchResp.StatusCode, overPatchData)
	}
	problem = siDecodeProblem(t, overPatchResp, overPatchData)
	if problem["type"] != "about:blank#invalid_request" || len(overPatchData) > 1024 || strings.Contains(string(overPatchData), "mgmt-large-secret") {
		t.Fatalf("large-limit patch problem leaked body: status=%d body=%.300s", overPatchResp.StatusCode, overPatchData)
	}
	if after := siGetTempSub(t, srv.URL, admin, plainID); after["instructions_revision"] != float64(1) || after["instructions"] != maxCJK {
		t.Fatalf("rejected large-limit patch changed subscription: rev=%v len=%d", after["instructions_revision"], len(after["instructions"].(string)))
	}
}

func siGetTempSub(t *testing.T, base, admin, id string) map[string]any {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodGet, "/api/v1/subscriptions/"+id, admin, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("temp GET subscription %s: %d %s", id, resp.StatusCode, data)
	}
	return decode(t, data)
}

// TestInstructionsErrorsNeverEchoBody verifies management and receiver error responses never include submitted
// instruction text, including when the management OpenAPI validator is enabled and rejects schema violations.
func TestInstructionsErrorsNeverEchoBody(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "si-redact-"+suffix)
	consumer := createConsumerResource(t, "si-redact-"+suffix)
	_, token := rxBind(t, consumer)
	created := siCreateSub(t, consumer, src.sourceID, map[string]any{"instructions": "original body"})
	id := created["id"].(string)
	siAssertSubFields(t, created, "original body", 1, "management")

	mgmtCases := []struct {
		name   string
		method string
		path   string
		body   any
		status int
	}{
		{"create NUL", http.MethodPost, "/api/v1/subscriptions", map[string]any{"consumer_id": consumer, "source_id": src.sourceID, "title": "Instructions validation subscription", "instructions": "mgmt-create-secret\x00"}, http.StatusBadRequest},
		{"create over limit", http.MethodPost, "/api/v1/subscriptions", map[string]any{"consumer_id": consumer, "source_id": src.sourceID, "title": "Instructions validation subscription", "instructions": "mgmt-create-secret" + strings.Repeat("a", 16000)}, http.StatusBadRequest},
		{"patch NUL", http.MethodPatch, "/api/v1/subscriptions/" + id, map[string]any{"instructions": "mgmt-patch-secret\x00", "expected_revision": 1}, http.StatusBadRequest},
		{"patch over limit", http.MethodPatch, "/api/v1/subscriptions/" + id, map[string]any{"instructions": "mgmt-patch-secret" + strings.Repeat("a", 16000), "expected_revision": 1}, http.StatusBadRequest},
		{"patch stale", http.MethodPatch, "/api/v1/subscriptions/" + id, map[string]any{"instructions": "mgmt-stale-secret", "expected_revision": 0}, http.StatusConflict},
	}
	for _, tc := range mgmtCases {
		resp, data := call(t, tc.method, tc.path, adminToken, tc.body, nil)
		if resp.StatusCode != tc.status {
			t.Fatalf("%s: status %d, want %d: %.300s", tc.name, resp.StatusCode, tc.status, data)
		}
		siDecodeProblem(t, resp, data)
		for _, marker := range []string{"mgmt-create-secret", "mgmt-patch-secret", "mgmt-stale-secret"} {
			if strings.Contains(string(data), marker) {
				t.Fatalf("%s echoed instructions content %q: %.300s", tc.name, marker, data)
			}
		}
	}

	rxCases := []struct {
		name   string
		body   any
		status int
	}{
		{"receiver NUL", map[string]any{"instructions": "rx-patch-secret\x00", "expected_revision": 1}, http.StatusBadRequest},
		{"receiver over body limit", map[string]any{"instructions": "rx-patch-secret" + strings.Repeat("a", 16000), "expected_revision": 1}, http.StatusRequestEntityTooLarge},
		{"receiver stale", map[string]any{"instructions": "rx-stale-secret", "expected_revision": 0}, http.StatusConflict},
	}
	for _, tc := range rxCases {
		resp, data := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, token, tc.body, nil)
		if resp.StatusCode != tc.status {
			t.Fatalf("%s: status %d, want %d: %.300s", tc.name, resp.StatusCode, tc.status, data)
		}
		siDecodeProblem(t, resp, data)
		for _, marker := range []string{"rx-patch-secret", "rx-stale-secret"} {
			if strings.Contains(string(data), marker) {
				t.Fatalf("%s echoed instructions content %q: %.300s", tc.name, marker, data)
			}
		}
	}

	if after := siGetSub(t, id); siStateJSON(t, after) != siStateJSON(t, created) {
		t.Fatalf("rejected requests changed the subscription: %s", siStateJSON(t, after))
	}
}
