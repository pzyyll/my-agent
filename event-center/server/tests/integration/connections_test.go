package integration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/migrations"
)

func connectionCode(t *testing.T, url string) string {
	t.Helper()
	const prefix = "https://events.test/connect#"
	if !strings.HasPrefix(url, prefix) {
		t.Fatalf("connection_url = %q, want prefix %q", url, prefix)
	}
	code := strings.TrimPrefix(url, prefix)
	if code == "" || strings.ContainsAny(code, "/?#&= ") || !strings.HasPrefix(code, "ecl_") {
		t.Fatalf("bad code in connection_url %q", url)
	}
	return code
}

func createConnection(t *testing.T, consumerID, token string) (id, code string, body map[string]any) {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", token, nil, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create connection: %d %s", resp.StatusCode, data)
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("create connection Cache-Control = %q, want no-store", cc)
	}
	body = decode(t, data)
	if body["consumer_id"] != consumerID {
		t.Fatalf("connection consumer_id = %v, want %s", body["consumer_id"], consumerID)
	}
	id = body["id"].(string)
	code = connectionCode(t, body["connection_url"].(string))
	expiresAt, err := time.Parse(time.RFC3339Nano, body["expires_at"].(string))
	if err != nil {
		t.Fatalf("bad expires_at %v: %v", body["expires_at"], err)
	}
	if d := time.Until(expiresAt); d < 9*time.Minute || d > 11*time.Minute {
		t.Fatalf("connection expires in %v, want about 10 minutes", d)
	}
	return id, code, body
}

func pairConnection(t *testing.T, code string) (*http.Response, []byte) {
	t.Helper()
	return call(t, http.MethodPost, "/api/v1/receiver/pair", "", map[string]any{"code": code}, nil)
}

func TestConsumerConnectionLifecycle(t *testing.T) {
	consumerID := createConsumerResource(t, "conn-lifecycle-"+uuid.NewString()[:8])
	connID, code, created := createConnection(t, consumerID, adminToken)
	if created["connection_url"] == code {
		t.Fatal("connection_url must contain the fragment code")
	}
	if strings.Contains(mustJSON(t, created), "token") {
		t.Fatalf("create response must not contain a receiver token: %s", mustJSON(t, created))
	}

	// List shows metadata only.
	resp, data := call(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list connections: %d %s", resp.StatusCode, data)
	}
	if strings.Contains(string(data), code) || strings.Contains(string(data), "code_hash") || strings.Contains(string(data), "token_hash") {
		t.Fatalf("list leaked secret material: %s", data)
	}
	items := decode(t, data)["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("list items = %d, want 1: %s", len(items), data)
	}
	item := items[0].(map[string]any)
	if item["id"] != connID || item["status"] != "pending" || item["paired_at"] != nil || item["revoked_at"] != nil {
		t.Fatalf("unexpected pending item: %v", item)
	}

	// Pair exchanges the code once for the long-lived receiver token.
	resp, data = pairConnection(t, code)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pair: %d %s", resp.StatusCode, data)
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("pair Cache-Control = %q, want no-store", cc)
	}
	paired := decode(t, data)
	token, _ := paired["token"].(string)
	if paired["connection_id"] != connID || paired["consumer_id"] != consumerID || !strings.HasPrefix(token, "rcv_") || token == code {
		t.Fatalf("unexpected pair response: %s", data)
	}

	// Only SHA-256 digests are stored; no plaintext code or token exists in the row.
	var stored string
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT row_to_json(c)::text FROM consumer_connections c WHERE id=$1`, connID).Scan(&stored); err != nil {
		t.Fatalf("read connection row: %v", err)
	}
	if strings.Contains(stored, code) || strings.Contains(stored, token) {
		t.Fatalf("plaintext credential persisted: %s", stored)
	}
	codeSum := sha256.Sum256([]byte(code))
	tokenSum := sha256.Sum256([]byte(token))
	var codeHash, tokenHash, status string
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT code_hash, token_hash, status FROM consumer_connections WHERE id=$1`, connID).Scan(&codeHash, &tokenHash, &status); err != nil {
		t.Fatalf("read connection hashes: %v", err)
	}
	if codeHash != hex.EncodeToString(codeSum[:]) || tokenHash != hex.EncodeToString(tokenSum[:]) || status != "active" {
		t.Fatalf("stored hashes/status mismatch: code_hash=%q token_hash=%q status=%q", codeHash, tokenHash, status)
	}

	// Active connection is accepted by the receiver surface.
	resp, data = call(t, http.MethodGet, "/api/v1/receiver", token, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("get receiver with paired token: %d %s", resp.StatusCode, data)
	}
	receiver := decode(t, data)
	if receiver["connection_id"] != connID || receiver["consumer_id"] != consumerID || receiver["status"] != "active" {
		t.Fatalf("unexpected receiver identity: %s", data)
	}

	// List now reports active with paired_at and still no secrets.
	resp, data = call(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list active connections: %d %s", resp.StatusCode, data)
	}
	if strings.Contains(string(data), token) || strings.Contains(string(data), code) {
		t.Fatalf("list leaked credential: %s", data)
	}
	active := decode(t, data)["items"].([]any)[0].(map[string]any)
	if active["status"] != "active" || active["paired_at"] == nil || active["revoked_at"] != nil {
		t.Fatalf("unexpected active item: %v", active)
	}

	// The same code cannot be redeemed again.
	resp, data = pairConnection(t, code)
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("reused code succeeded: %s", data)
	}
	if strings.Contains(string(data), code) {
		t.Fatalf("pair rejection echoed the code: %s", data)
	}

	// Revoke invalidates the token and reports revoked_at.
	resp, data = call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID+"/connections/"+connID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke connection: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/receiver", token, nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked token get receiver: %d %s, want 401", resp.StatusCode, data)
	}
	if strings.Contains(string(data), token) {
		t.Fatalf("rejection echoed the token: %s", data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list revoked connections: %d %s", resp.StatusCode, data)
	}
	revoked := decode(t, data)["items"].([]any)[0].(map[string]any)
	if revoked["status"] != "revoked" || revoked["revoked_at"] == nil {
		t.Fatalf("unexpected revoked item: %v", revoked)
	}
	resp, data = pairConnection(t, code)
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("revoked connection code redeemed: %s", data)
	}

	// Revoke is idempotent for the same consumer but scoped by both ids.
	resp, _ = call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID+"/connections/"+connID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("repeat revoke = %d, want 204", resp.StatusCode)
	}
	other := createConsumerResource(t, "conn-other-"+uuid.NewString()[:8])
	resp, _ = call(t, http.MethodDelete, "/api/v1/consumers/"+other+"/connections/"+connID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-consumer revoke = %d, want 404", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/consumers/"+uuid.NewString()+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("list connections for missing consumer = %d, want 404", resp.StatusCode)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestConsumerConnectionConcurrentRedeem(t *testing.T) {
	consumerID := createConsumerResource(t, "conn-race-"+uuid.NewString()[:8])
	connID, code, _ := createConnection(t, consumerID, adminToken)

	const workers = 12
	start := make(chan struct{})
	var wg sync.WaitGroup
	statuses := make([]int, workers)
	bodies := make([]map[string]any, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			resp, data := pairConnection(t, code)
			statuses[i] = resp.StatusCode
			var m map[string]any
			_ = json.Unmarshal(data, &m)
			bodies[i] = m
		}(i)
	}
	close(start)
	wg.Wait()

	succeeded := 0
	var token string
	for i, status := range statuses {
		if status == http.StatusOK {
			succeeded++
			token, _ = bodies[i]["token"].(string)
			continue
		}
		if status < 400 || status >= 500 {
			t.Fatalf("loser %d status = %d, want 4xx; body=%v", i, status, bodies[i])
		}
	}
	if succeeded != 1 || token == "" {
		t.Fatalf("successful redeems = %d (token present=%v), want exactly 1", succeeded, token != "")
	}
	var active int
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT count(*) FROM consumer_connections WHERE consumer_id=$1 AND status='active'`, consumerID).Scan(&active); err != nil || active != 1 {
		t.Fatalf("active connections = %d (err=%v), want 1", active, err)
	}
	var storedHash string
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT token_hash FROM consumer_connections WHERE id=$1`, connID).Scan(&storedHash); err != nil {
		t.Fatalf("read token hash: %v", err)
	}
	sum := sha256.Sum256([]byte(token))
	if storedHash != hex.EncodeToString(sum[:]) {
		t.Fatalf("stored token_hash does not match the sole winning token")
	}
	resp, data := call(t, http.MethodGet, "/api/v1/receiver", token, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("winning token rejected: %d %s", resp.StatusCode, data)
	}
}

func TestConsumerConnectionRevokeRedeemRace(t *testing.T) {
	for round := 0; round < 5; round++ {
		consumerID := createConsumerResource(t, "conn-race-revoke-"+uuid.NewString()[:8])
		connID, code, _ := createConnection(t, consumerID, adminToken)
		var wg sync.WaitGroup
		var pairResp *http.Response
		var pairBody []byte
		wg.Add(2)
		go func() {
			defer wg.Done()
			pairResp, pairBody = pairConnection(t, code)
		}()
		go func() {
			defer wg.Done()
			resp, _ := call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID+"/connections/"+connID, adminToken, nil, nil)
			if resp.StatusCode != http.StatusNoContent {
				t.Errorf("concurrent revoke status = %d", resp.StatusCode)
			}
		}()
		wg.Wait()

		var status string
		var tokenHash *string
		if err := testApp.Pool().QueryRow(context.Background(), `SELECT status, token_hash FROM consumer_connections WHERE id=$1`, connID).Scan(&status, &tokenHash); err != nil {
			t.Fatalf("read raced connection: %v", err)
		}
		if status != "revoked" || tokenHash != nil {
			t.Fatalf("round %d: after revoke race status=%q token_hash=%v, want revoked/nil", round, status, tokenHash)
		}
		if pairResp.StatusCode == http.StatusOK {
			var m map[string]any
			_ = json.Unmarshal(pairBody, &m)
			token, _ := m["token"].(string)
			resp, _ := call(t, http.MethodGet, "/api/v1/receiver", token, nil, nil)
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("round %d: token from racing pair still works: %d", round, resp.StatusCode)
			}
		} else if pairResp.StatusCode < 400 || pairResp.StatusCode >= 500 {
			t.Fatalf("round %d: racing pair status = %d, want 200 or 4xx: %s", round, pairResp.StatusCode, pairBody)
		}
	}
}

func TestConsumerConnectionRejectionScopingAndValidation(t *testing.T) {
	// Invalid, malformed and unknown-field pair requests are rejected without echoing secrets.
	sentinel := "ecl_SENTINEL_CODE_MUST_NOT_ECHO_0123456789abcdef"
	for _, tc := range []struct {
		name string
		body any
	}{
		{"unknown code", map[string]any{"code": sentinel}},
		{"extra field", map[string]any{"code": sentinel, "extra": true}},
		{"wrong type", map[string]any{"code": 12345}},
		{"empty code", map[string]any{"code": ""}},
	} {
		resp, data := call(t, http.MethodPost, "/api/v1/receiver/pair", "", tc.body, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400; body=%s", tc.name, resp.StatusCode, data)
		}
		if strings.Contains(string(data), sentinel) || strings.Contains(string(data), "12345") {
			t.Errorf("%s: validation error echoed input: %s", tc.name, data)
		}
		if !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
			t.Errorf("%s: Content-Type = %q, want problem+json", tc.name, resp.Header.Get("Content-Type"))
		}
	}

	// Pair bodies over the configured body limit are rejected as 413 even with validation enabled.
	oversized := []byte(`{"code":"` + strings.Repeat("a", 5000) + `"}`)
	resp, data := call(t, http.MethodPost, "/api/v1/receiver/pair", "", oversized, nil)
	if resp.StatusCode != http.StatusRequestEntityTooLarge || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("oversized pair = %d %s, want 413 problem", resp.StatusCode, data)
	}
	if strings.Contains(string(data), strings.Repeat("a", 40)) {
		t.Fatalf("oversized pair problem echoed input: %s", data)
	}

	consumerID := createConsumerResource(t, "conn-reject-"+uuid.NewString()[:8])

	// Only full administrators may issue, list or revoke; scoped keys are refused.
	_, writeOnly := issueAPIKey(t, "cc-write-only-"+uuid.NewString()[:8], "consumers:write")
	_, readOnly := issueAPIKey(t, "cc-read-only-"+uuid.NewString()[:8], "consumers:read")
	_, fullAdmin := issueAPIKey(t, "cc-full-admin-"+uuid.NewString()[:8], auth.AdminManagementScopes...)

	resp, data = call(t, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", writeOnly, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumers:write-only create = %d, want 403: %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", writeOnly, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumers:write-only list = %d, want 403: %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", readOnly, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumers:read-only list = %d, want 403: %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", readOnly, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumers:read-only create = %d, want 403: %s", resp.StatusCode, data)
	}
	connID, _, _ := createConnection(t, consumerID, fullAdmin)
	resp, data = call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID+"/connections/"+connID, writeOnly, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumers:write-only revoke = %d, want 403: %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPatch, "/api/v1/consumers/"+consumerID+"/connections/"+connID, fullAdmin, map[string]any{}, nil)
	if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusNoContent {
		t.Fatalf("unsupported method on connections succeeded: %d %s", resp.StatusCode, data)
	}
	_, _ = call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID+"/connections/"+connID, fullAdmin, nil, nil)

	// Disabled consumer cannot be paired.
	disabledID := createConsumerResource(t, "conn-disabled-"+uuid.NewString()[:8])
	_, disabledCode, _ := createConnection(t, disabledID, adminToken)
	resp, data = call(t, http.MethodPatch, "/api/v1/consumers/"+disabledID, adminToken, map[string]any{"status": "disabled"}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("disable consumer: %d %s", resp.StatusCode, data)
	}
	resp, data = pairConnection(t, disabledCode)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("pair disabled consumer = %d, want 403: %s", resp.StatusCode, data)
	}
	if strings.Contains(string(data), disabledCode) {
		t.Fatalf("disabled pair rejection echoed code: %s", data)
	}

	// Expired connection is rejected and listed as expired.
	expiredID := createConsumerResource(t, "conn-expired-"+uuid.NewString()[:8])
	expiredConn, expiredCode, _ := createConnection(t, expiredID, adminToken)
	if _, err := testApp.Pool().Exec(context.Background(), `UPDATE consumer_connections SET expires_at = now() - interval '1 minute' WHERE id=$1`, expiredConn); err != nil {
		t.Fatalf("expire connection: %v", err)
	}
	resp, data = pairConnection(t, expiredCode)
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("expired code paired: %s", data)
	}
	if strings.Contains(string(data), expiredCode) {
		t.Fatalf("expired pair rejection echoed code: %s", data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/consumers/"+expiredID+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list expired: %d %s", resp.StatusCode, data)
	}
	if st := decode(t, data)["items"].([]any)[0].(map[string]any)["status"]; st != "expired" {
		t.Fatalf("expired connection status = %v, want expired", st)
	}
	resp, _ = call(t, http.MethodPost, "/api/v1/consumers/"+expiredID+"/connections", adminToken, map[string]any{"unexpected": true}, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("create with unexpected body = %d, want 400", resp.StatusCode)
	}

	// Receiver credentials and management credentials are isolated across surfaces.
	_, freshCode, _ := createConnection(t, consumerID, adminToken)
	_, token := pairAPI(t, freshCode)
	requireStatus(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", token, nil, http.StatusUnauthorized)
	requireStatus(t, http.MethodGet, "/api/v1/consumers", token, nil, http.StatusUnauthorized)
	requireStatus(t, http.MethodPost, "/api/v1/deliveries/claim", token, map[string]any{"consumer_id": consumerID, "wait_seconds": 0}, http.StatusUnauthorized)
	requireStatus(t, http.MethodGet, "/api/v1/receiver", adminToken, nil, http.StatusUnauthorized)
	_, consumeKey := issueAPIKey(t, "cc-old-consume-"+uuid.NewString()[:8], "deliveries:consume")
	requireStatus(t, http.MethodGet, "/api/v1/receiver", consumeKey, nil, http.StatusUnauthorized)
	requireStatus(t, http.MethodGet, "/api/v1/receiver", "", nil, http.StatusUnauthorized)
	resp, _ = call(t, http.MethodGet, "/api/v1/receiver", "", nil, map[string]string{"Cookie": "ec_admin_session=forged"})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("cookie-only receiver request = %d, want 401", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodPost, "/mcp", token, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("receiver token on /mcp = %d, want 401", resp.StatusCode)
	}
	// A receiver token in the query string is never accepted as a credential.
	resp, _ = call(t, http.MethodGet, "/api/v1/receiver?access_token="+token, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("query-string receiver token = %d, want 401", resp.StatusCode)
	}
}

func TestConsumerConnectionWebAdminSessionAndNoSecretCaching(t *testing.T) {
	pw := "Correct-Horse-Battery-Staple-99!"
	cookies := setupAdminForTest(t, "conn-admin-"+uuid.NewString()[:8], pw)
	consumerID := createConsumerResource(t, "conn-websession-"+uuid.NewString()[:8])
	idemKey := "conn-idem-" + uuid.NewString()[:8]
	headers := webHeaders(cookies, map[string]string{"Idempotency-Key": idemKey})
	resp, data := call(t, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", "", nil, headers)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("web admin create connection: %d %s", resp.StatusCode, data)
	}
	first := decode(t, data)
	resp, data = call(t, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", "", nil, headers)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("web admin second create connection: %d %s", resp.StatusCode, data)
	}
	second := decode(t, data)
	if first["id"] == second["id"] || first["connection_url"] == second["connection_url"] {
		t.Fatal("connection issuance with Idempotency-Key must not replay a cached one-time link")
	}
	var cached int
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT count(*) FROM idempotency_keys WHERE key=$1`, idemKey).Scan(&cached); err != nil || cached != 0 {
		t.Fatalf("connection issuance cached idempotency rows = %d (err=%v), want 0", cached, err)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK || strings.Contains(string(data), connectionCode(t, first["connection_url"].(string))) {
		t.Fatalf("web admin list connections: %d %s", resp.StatusCode, data)
	}
	// A valid admin session cookie alone cannot authenticate the receiver surface.
	resp, _ = call(t, http.MethodGet, "/api/v1/receiver", "", nil, map[string]string{"Cookie": cookieHeader(cookies)})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("valid admin cookie on receiver = %d, want 401", resp.StatusCode)
	}
}

func pairAPI(t *testing.T, code string) (map[string]any, string) {
	t.Helper()
	resp, data := pairConnection(t, code)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pair: %d %s", resp.StatusCode, data)
	}
	m := decode(t, data)
	token, _ := m["token"].(string)
	return m, token
}

func requireStatus(t *testing.T, method, path, token string, body any, want int) {
	t.Helper()
	resp, data := call(t, method, path, token, body, nil)
	if resp.StatusCode != want {
		t.Fatalf("%s %s = %d, want %d; body=%s", method, path, resp.StatusCode, want, data)
	}
}

func TestConsumerConnectionMigrationFromV8(t *testing.T) {
	_, pool := ghTempDB(t)
	ghMigrateTo(t, pool, 8)
	ctx := context.Background()

	consumerID := uuid.New()
	sourceID := uuid.New()
	subID := uuid.New()
	eventID := uuid.New()
	deliveryID := uuid.New()
	keyID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO consumers(id,name,status) VALUES($1,'existing-queue','active')`, consumerID); err != nil {
		t.Fatalf("seed consumer: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO sources(id,name,kind,provider,external_id,status) VALUES($1,'existing-source','webhook','github','acme/repo','active')`, sourceID); err != nil {
		t.Fatalf("seed source: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO subscriptions(id,consumer_id,source_id,enabled,filter,scope_mode) VALUES($1,$2,$3,true,'{"types":["github.issues.opened"]}'::jsonb,'legacy_v1')`, subID, consumerID, sourceID); err != nil {
		t.Fatalf("seed subscription: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO events(id,source_id,external_id,type,payload,source_uri,occurred_at) VALUES($1,$2,'evt-1','github.issues.opened','{}'::jsonb,'https://github.com/acme/repo',now())`, eventID, sourceID); err != nil {
		t.Fatalf("seed event: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO deliveries(id,subscription_id,consumer_id,event_id,status,max_attempts) VALUES($1,$2,$3,$4,'pending',2)`, deliveryID, subID, consumerID, eventID); err != nil {
		t.Fatalf("seed delivery: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO api_keys(id,name,prefix,key_hash,scopes) VALUES($1,'existing-admin','ec_existing','hash-existing',$2)`, keyID, auth.AdminManagementScopes); err != nil {
		t.Fatalf("seed api key: %v", err)
	}

	ghMigrateTo(t, pool, 9)

	var exists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='consumer_connections')`).Scan(&exists); err != nil || !exists {
		t.Fatalf("consumer_connections table missing after v8->v9 upgrade (exists=%v err=%v)", exists, err)
	}
	var connCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM consumer_connections`).Scan(&connCount); err != nil || connCount != 0 {
		t.Fatalf("consumer_connections rows after upgrade = %d (err=%v), want 0", connCount, err)
	}
	var consumerName, subScope, deliveryStatus, keyName string
	var enabled bool
	if err := pool.QueryRow(ctx, `SELECT name FROM consumers WHERE id=$1`, consumerID).Scan(&consumerName); err != nil || consumerName != "existing-queue" {
		t.Fatalf("consumer changed by upgrade: %q err=%v", consumerName, err)
	}
	if err := pool.QueryRow(ctx, `SELECT enabled, scope_mode FROM subscriptions WHERE id=$1`, subID).Scan(&enabled, &subScope); err != nil || !enabled || subScope != "legacy_v1" {
		t.Fatalf("subscription changed by upgrade: enabled=%v scope=%q err=%v", enabled, subScope, err)
	}
	if err := pool.QueryRow(ctx, `SELECT status, consumer_id, subscription_id FROM deliveries WHERE id=$1`, deliveryID).Scan(&deliveryStatus, new(uuid.UUID), new(uuid.UUID)); err != nil || deliveryStatus != "pending" {
		t.Fatalf("delivery changed by upgrade: %q err=%v", deliveryStatus, err)
	}
	if err := pool.QueryRow(ctx, `SELECT name, revoked_at FROM api_keys WHERE id=$1`, keyID).Scan(&keyName, new(*time.Time)); err != nil || keyName != "existing-admin" {
		t.Fatalf("api key changed by upgrade: %q err=%v", keyName, err)
	}

	// The new table enforces a single active token shape and cascades with the consumer.
	if _, err := pool.Exec(ctx, `INSERT INTO consumer_connections(id,consumer_id,code_hash,status,expires_at) VALUES($1,$2,'ch-active-without-token','active',now() + interval '10 minutes')`, uuid.New(), consumerID); err == nil {
		t.Fatal("active connection without token_hash was accepted")
	}
	connID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO consumer_connections(id,consumer_id,code_hash,expires_at) VALUES($1,$2,'ch-cascade',now() + interval '10 minutes')`, connID, consumerID); err != nil {
		t.Fatalf("insert valid pending connection: %v", err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM consumers WHERE id=$1`, consumerID); err != nil {
		t.Fatalf("delete consumer: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM consumer_connections WHERE id=$1`, connID).Scan(&connCount); err != nil || connCount != 0 {
		t.Fatalf("connection not cascaded with consumer: count=%d err=%v", connCount, err)
	}

	// Rollback to v8 drops only the new table and re-applying v9 is safe.
	db := stdlib.OpenDBFromPool(pool)
	defer db.Close()
	if err := goose.SetDialect("postgres"); err != nil {
		t.Fatal(err)
	}
	goose.SetBaseFS(migrations.FS)
	if err := goose.DownToContext(ctx, db, ".", 8); err != nil {
		t.Fatalf("down to 8: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='consumer_connections')`).Scan(&exists); err != nil || exists {
		t.Fatalf("consumer_connections still present after down (exists=%v err=%v)", exists, err)
	}
	ghMigrateTo(t, pool, 9)
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM consumer_connections`).Scan(&connCount); err != nil {
		t.Fatalf("re-applied 9 unreadable: %v", err)
	}
}
