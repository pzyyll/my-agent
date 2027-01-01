package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

const mcpTestJSONType = "application/json"

type mcpTestEnvelope struct {
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func mcpTestAcceptHeaders(extra map[string]string) map[string]string {
	h := map[string]string{
		"Accept":          "application/json, text/event-stream",
		"Content-Type":    mcpTestJSONType,
		"Accept-Encoding": "identity",
	}
	for k, v := range extra {
		h[k] = v
	}
	return h
}

func mcpTestRPCCall(t *testing.T, token string, body any, extra map[string]string) (*http.Response, mcpTestEnvelope, []byte) {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/mcp", token, body, mcpTestAcceptHeaders(extra))
	var env mcpTestEnvelope
	trimmed := bytes.TrimSpace(data)
	if resp.StatusCode == http.StatusOK || (len(trimmed) > 0 && trimmed[0] == '{') {
		if err := json.Unmarshal(trimmed, &env); err != nil && resp.StatusCode == http.StatusOK {
			t.Fatalf("decode MCP response: %v: %s", err, data)
		}
	}
	return resp, env, data
}

func mcpTestInitializeBody(version string) map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": "event-center-integration", "version": "1.0.0"},
		},
	}
}

func mcpTestToolsList(t *testing.T, token string) []map[string]any {
	t.Helper()
	body := map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": map[string]any{}}
	resp, env, data := mcpTestRPCCall(t, token, body, map[string]string{"MCP-Protocol-Version": "2025-06-18"})
	if resp.StatusCode != http.StatusOK || env.Error != nil {
		t.Fatalf("tools/list: HTTP %d error %+v body %s", resp.StatusCode, env.Error, data)
	}
	var result struct {
		Tools []map[string]any `json:"tools"`
	}
	if err := json.Unmarshal(env.Result, &result); err != nil {
		t.Fatalf("decode tools/list: %v: %s", err, env.Result)
	}
	if result.Tools == nil {
		t.Fatalf("tools/list returned null tools: %s", data)
	}
	return result.Tools
}

func mcpTestToolNames(tools []map[string]any) map[string]map[string]any {
	out := make(map[string]map[string]any, len(tools))
	for _, tool := range tools {
		name, _ := tool["name"].(string)
		out[name] = tool
	}
	return out
}

func TestMCPTransport(t *testing.T) {
	// Legacy initialize succeeds over real HTTP and negotiates the requested supported version.
	resp, env, data := mcpTestRPCCall(t, adminToken, mcpTestInitializeBody("2025-06-18"), map[string]string{"X-Request-ID": "mcp-transport-init"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initialize status = %d: %s", resp.StatusCode, data)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("initialize Content-Type = %q, want application/json", ct)
	}
	if resp.Header.Get("X-Request-ID") != "mcp-transport-init" {
		t.Fatalf("initialize X-Request-ID = %q, want echoed request id", resp.Header.Get("X-Request-ID"))
	}
	if env.Error != nil {
		t.Fatalf("initialize JSON-RPC error: %+v", env.Error)
	}
	var initResult map[string]any
	if err := json.Unmarshal(env.Result, &initResult); err != nil {
		t.Fatal(err)
	}
	if initResult["protocolVersion"] != "2025-06-18" {
		t.Fatalf("negotiated version = %v, want 2025-06-18", initResult["protocolVersion"])
	}
	info, _ := initResult["serverInfo"].(map[string]any)
	if info["name"] != "event-center" || info["version"] != "dev" {
		t.Fatalf("serverInfo = %v, want event-center dev", info)
	}
	caps, _ := initResult["capabilities"].(map[string]any)
	if _, ok := caps["tools"]; !ok {
		t.Fatalf("initialize capabilities missing tools: %v", caps)
	}
	for _, unsupported := range []string{"prompts", "resources", "logging"} {
		if _, ok := caps[unsupported]; ok {
			t.Fatalf("initialize capabilities unexpectedly advertise %s: %v", unsupported, caps)
		}
	}

	// Version negotiation falls back to the latest legacy version for an unknown requested version.
	for _, tc := range []struct{ requested, want string }{
		{"2025-11-25", "2025-11-25"},
		{"2025-06-18", "2025-06-18"},
		{"2099-01-01", "2025-11-25"},
	} {
		r, e, raw := mcpTestRPCCall(t, adminToken, mcpTestInitializeBody(tc.requested), nil)
		if r.StatusCode != http.StatusOK || e.Error != nil {
			t.Fatalf("initialize %s: HTTP %d err %+v body %s", tc.requested, r.StatusCode, e.Error, raw)
		}
		var result map[string]any
		if err := json.Unmarshal(e.Result, &result); err != nil {
			t.Fatal(err)
		}
		if result["protocolVersion"] != tc.want {
			t.Fatalf("initialize %s negotiated %v, want %s", tc.requested, result["protocolVersion"], tc.want)
		}
	}

	// An unsupported MCP-Protocol-Version header is rejected by the transport.
	resp, _, data = mcpTestRPCCall(t, adminToken,
		map[string]any{"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": map[string]any{}},
		map[string]string{"MCP-Protocol-Version": "2099-01-01"})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsupported protocol header status = %d, want 400: %s", resp.StatusCode, data)
	}

	// tools/list returns a JSON-RPC result, not the SPA or a REST validation problem.
	body := map[string]any{"jsonrpc": "2.0", "id": 4, "method": "tools/list", "params": map[string]any{}}
	resp, env, data = mcpTestRPCCall(t, adminToken, body, map[string]string{"MCP-Protocol-Version": "2025-06-18"})
	if resp.StatusCode != http.StatusOK || env.Error != nil {
		t.Fatalf("tools/list: HTTP %d err %+v body %s", resp.StatusCode, env.Error, data)
	}
	var listResult struct {
		Tools []map[string]any `json:"tools"`
	}
	if err := json.Unmarshal(env.Result, &listResult); err != nil {
		t.Fatalf("decode tools/list: %v: %s", err, env.Result)
	}
	if len(listResult.Tools) == 0 {
		t.Fatalf("tools/list returned no tools: %s", data)
	}
	if ct := resp.Header.Get("Content-Type"); strings.Contains(ct, "text/html") {
		t.Fatalf("tools/list returned HTML/SPA content type %q", ct)
	}

	// Unknown tool calls are rejected as JSON-RPC errors.
	unknownBody := map[string]any{
		"jsonrpc": "2.0", "id": 5, "method": "tools/call",
		"params": map[string]any{"name": "does_not_exist", "arguments": map[string]any{}},
	}
	resp, env, data = mcpTestRPCCall(t, adminToken, unknownBody, map[string]string{"MCP-Protocol-Version": "2025-06-18"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unknown tool HTTP status = %d: %s", resp.StatusCode, data)
	}
	if env.Error == nil || env.Error.Code != -32602 || !strings.Contains(env.Error.Message, "unknown tool") {
		t.Fatalf("unknown tool response = %s, want JSON-RPC -32602 unknown tool", data)
	}

	// Unsupported HTTP methods return 405 Allow: POST, never SPA.
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		reqResp, reqData := call(t, method, "/mcp", adminToken, nil, map[string]string{"Accept": "application/json, text/event-stream"})
		if reqResp.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("%s /mcp = %d %s, want 405", method, reqResp.StatusCode, reqData)
		}
		if allow := reqResp.Header.Get("Allow"); allow != "POST" {
			t.Fatalf("%s /mcp Allow = %q, want POST", method, allow)
		}
		if strings.Contains(string(reqData), "EventCenterSPA") || strings.Contains(string(reqResp.Header.Get("Content-Type")), "text/html") {
			t.Fatalf("%s /mcp returned SPA/HTML: %s", method, reqData)
		}
	}

	// Unsupported JSON-RPC methods return method-not-found, not a REST problem.
	unsupportedMethod := map[string]any{
		"jsonrpc": "2.0", "id": 6, "method": "admin/github_hook",
		"params": map[string]any{"_meta": map[string]any{
			"io.modelcontextprotocol/protocolVersion":    "2026-07-28",
			"io.modelcontextprotocol/clientCapabilities": map[string]any{},
		}},
	}
	resp, env, data = mcpTestRPCCall(t, adminToken, unsupportedMethod, map[string]string{
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method":           "admin/github_hook",
	})
	if resp.StatusCode != http.StatusNotFound || env.Error == nil || env.Error.Code != -32601 {
		t.Fatalf("unsupported JSON-RPC method = HTTP %d body %s, want 404 JSON-RPC -32601", resp.StatusCode, data)
	}

	// Request cancellation propagates to the tool handler and its database query.
	// Locking sources blocks get_source until the request context is cancelled.
	cancelSource := createSource(t, map[string]any{
		"name": "mcp-cancel-" + uuid.NewString()[:8], "kind": "webhook", "provider": "generic",
	})
	cancelSourceID := cancelSource["source"].(map[string]any)["id"].(string)
	tx, err := testApp.Pool().Begin(context.Background())
	if err != nil {
		t.Fatalf("begin lock tx: %v", err)
	}
	if _, err := tx.Exec(context.Background(), "LOCK TABLE sources IN ACCESS EXCLUSIVE MODE"); err != nil {
		_ = tx.Rollback(context.Background())
		t.Fatalf("lock sources: %v", err)
	}
	lockReleased := false
	defer func() {
		if !lockReleased {
			_ = tx.Rollback(context.Background())
		}
	}()
	ctxCancel, cancel := context.WithCancel(context.Background())
	defer cancel()
	cancelBody := map[string]any{
		"jsonrpc": "2.0", "id": 7, "method": "tools/call",
		"params": map[string]any{
			"name":      "get_source",
			"arguments": map[string]any{"source_id": cancelSourceID},
			"_meta": map[string]any{
				"io.modelcontextprotocol/protocolVersion":    "2026-07-28",
				"io.modelcontextprotocol/clientInfo":         map[string]any{"name": "cancel-test", "version": "1"},
				"io.modelcontextprotocol/clientCapabilities": map[string]any{},
			},
		},
	}
	rawCancel, _ := json.Marshal(cancelBody)
	req, err := http.NewRequestWithContext(ctxCancel, http.MethodPost, baseURL+"/mcp", bytes.NewReader(rawCancel))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mcpTestJSONType)
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", "Bearer "+adminToken)
	req.Header.Set("MCP-Protocol-Version", "2026-07-28")
	req.Header.Set("Mcp-Method", "tools/call")
	req.Header.Set("Mcp-Name", "get_source")
	done := make(chan struct{})
	go func() {
		defer close(done)
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
	}()
	waitForBlockedGetSource := func(want bool) bool {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var count int
			err := testApp.Pool().QueryRow(context.Background(), `
				SELECT count(*) FROM pg_stat_activity
				WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'
				  AND query LIKE '%WHERE id = $1%'`).Scan(&count)
			if err == nil && ((want && count > 0) || (!want && count == 0)) {
				return true
			}
			time.Sleep(25 * time.Millisecond)
		}
		return false
	}
	if !waitForBlockedGetSource(true) {
		cancel()
		_ = tx.Rollback(context.Background())
		lockReleased = true
		<-done
		t.Fatal("get_source tool call did not reach the blocked query before cancellation")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled MCP HTTP request did not return")
	}
	if !waitForBlockedGetSource(false) {
		_ = tx.Rollback(context.Background())
		lockReleased = true
		t.Fatal("cancelled MCP tool request left its database query running")
	}
	_ = tx.Rollback(context.Background())
	lockReleased = true

	// The service remains healthy after cancellation.
	resp, env, data = mcpTestRPCCall(t, adminToken, mcpTestInitializeBody("2025-06-18"), nil)
	if resp.StatusCode != http.StatusOK || env.Error != nil {
		t.Fatalf("MCP after cancellation: HTTP %d %s", resp.StatusCode, data)
	}

	// Official SDK clients work with both the modern stateless protocol and legacy initialize.
	for _, version := range []string{"2026-07-28", "2025-06-18"} {
		session := mcpTestSDKConnect(t, adminToken, version)
		tools, err := session.ListTools(context.Background(), nil)
		if err != nil {
			t.Fatalf("SDK %s ListTools: %v", version, err)
		}
		if len(tools.Tools) == 0 {
			t.Fatalf("SDK %s tools/list returned no tools", version)
		}
		callRes, err := session.CallTool(context.Background(), &sdk.CallToolParams{
			Name: "list_sources", Arguments: map[string]any{},
		})
		if err != nil {
			t.Fatalf("SDK %s list_sources: %v", version, err)
		}
		if callRes.IsError {
			t.Fatalf("SDK %s list_sources returned error: %#v", version, callRes)
		}
		structured, ok := callRes.StructuredContent.(map[string]any)
		if !ok {
			t.Fatalf("SDK %s structuredContent type = %T: %#v", version, callRes.StructuredContent, callRes.StructuredContent)
		}
		if _, ok := structured["items"].([]any); !ok {
			t.Fatalf("SDK %s list_sources structuredContent missing items: %#v", version, structured)
		}
	}
}

type mcpTestBearerTransport struct {
	base  http.RoundTripper
	token string
}

func (t *mcpTestBearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.Header.Set("Authorization", "Bearer "+t.token)
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(clone)
}

func mcpTestSDKConnect(t *testing.T, token, version string) *sdk.ClientSession {
	t.Helper()
	client := sdk.NewClient(&sdk.Implementation{Name: "event-center-mcp-m1-test", Version: "1.0.0"}, nil)
	transport := &sdk.StreamableClientTransport{
		Endpoint:             baseURL + "/mcp",
		HTTPClient:           &http.Client{Transport: &mcpTestBearerTransport{token: token}},
		DisableStandaloneSSE: true,
	}
	opts := &sdk.ClientSessionOptions{ProtocolVersion: version}
	session, err := client.Connect(context.Background(), transport, opts)
	if err != nil {
		t.Fatalf("SDK connect %s: %v", version, err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

func TestMCPAuth(t *testing.T) {
	// Anonymous access is rejected as RFC 9457 401, never reaching MCP or SPA.
	resp, data := call(t, http.MethodPost, "/mcp", "", mcpTestInitializeBody("2025-06-18"), mcpTestAcceptHeaders(nil))
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("anonymous /mcp = %d %s, want 401 problem+json", resp.StatusCode, data)
	}
	if resp.Header.Get("WWW-Authenticate") != "Bearer" {
		t.Fatalf("anonymous /mcp WWW-Authenticate = %q, want Bearer", resp.Header.Get("WWW-Authenticate"))
	}
	if resp.Header.Get("X-Request-ID") == "" {
		t.Fatal("anonymous /mcp response missing X-Request-ID")
	}
	if strings.Contains(string(data), "jsonrpc") || strings.Contains(string(data), "EventCenterSPA") {
		t.Fatalf("anonymous /mcp body leaked MCP/SPA content: %s", data)
	}

	// Invalid API keys are rejected with 401 and echo a caller request id.
	resp, data = call(t, http.MethodPost, "/mcp", "ec_not_a_real_key", mcpTestInitializeBody("2025-06-18"),
		mcpTestAcceptHeaders(map[string]string{"X-Request-ID": "mcp-auth-invalid"}))
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("invalid key /mcp = %d %s, want 401 problem+json", resp.StatusCode, data)
	}
	if resp.Header.Get("X-Request-ID") != "mcp-auth-invalid" {
		t.Fatalf("invalid key X-Request-ID = %q, want echoed id", resp.Header.Get("X-Request-ID"))
	}

	// A valid key works, then revocation takes effect on the very next MCP request.
	keyID, key := issueAPIKey(t, "mcp-auth-revoke-"+uuid.NewString()[:8], "sources:read")
	resp, _, data = mcpTestRPCCall(t, key, mcpTestInitializeBody("2025-06-18"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid key initialize = %d %s, want 200", resp.StatusCode, data)
	}
	revokeResp, revokeData := call(t, http.MethodDelete, "/api/v1/keys/"+keyID, adminToken, nil, nil)
	if revokeResp.StatusCode != http.StatusNoContent && revokeResp.StatusCode != http.StatusOK {
		t.Fatalf("revoke key = %d %s", revokeResp.StatusCode, revokeData)
	}
	resp, data = call(t, http.MethodPost, "/mcp", key, mcpTestInitializeBody("2025-06-18"), mcpTestAcceptHeaders(nil))
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("revoked key /mcp = %d %s, want 401 problem+json", resp.StatusCode, data)
	}

	// A valid Web Admin session cookie is not accepted in place of a Bearer API key.
	password := "Correct-Horse-Battery-Staple-99!"
	cookies := setupAdminForTest(t, "mcp-admin", password)
	cookieHeaders := map[string]string{
		"Accept": "application/json, text/event-stream",
		"Origin": "https://events.test",
	}
	if ch := cookieHeader(cookies); ch != "" {
		cookieHeaders["Cookie"] = ch
	}
	resp, data = call(t, http.MethodPost, "/mcp", "", mcpTestInitializeBody("2025-06-18"), cookieHeaders)
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("web cookie /mcp = %d %s, want 401 problem+json", resp.StatusCode, data)
	}
	if strings.Contains(string(data), "EventCenterSPA") {
		t.Fatalf("web cookie /mcp returned SPA: %s", data)
	}

	// Browser Origins are restricted to configured origins; allowed and absent Origin work.
	for _, badOrigin := range []string{"https://evil.example", "null", "http://events.test"} {
		resp, data = call(t, http.MethodPost, "/mcp", adminToken, mcpTestInitializeBody("2025-06-18"),
			mcpTestAcceptHeaders(map[string]string{"Origin": badOrigin}))
		if resp.StatusCode != http.StatusForbidden || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
			t.Fatalf("bad origin %q /mcp = %d %s, want 403 problem+json", badOrigin, resp.StatusCode, data)
		}
	}
	resp, _, data = mcpTestRPCCall(t, adminToken, mcpTestInitializeBody("2025-06-18"),
		map[string]string{"Origin": "https://events.test"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("allowed origin /mcp = %d %s, want 200", resp.StatusCode, data)
	}
	resp, _, data = mcpTestRPCCall(t, adminToken, mcpTestInitializeBody("2025-06-18"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("no-origin /mcp = %d %s, want 200", resp.StatusCode, data)
	}
	// A reverse-proxied server client may keep the configured PublicBaseURL Host while
	// connecting to a loopback listener; Origin stays absent, so the request must pass.
	mcpTestHostRequest := func(host string, extra map[string]string) (int, []byte) {
		t.Helper()
		proxyBody, _ := json.Marshal(mcpTestInitializeBody("2025-06-18"))
		proxyReq, err := http.NewRequest(http.MethodPost, baseURL+"/mcp", bytes.NewReader(proxyBody))
		if err != nil {
			t.Fatal(err)
		}
		proxyReq.Host = host
		proxyReq.Header.Set("Content-Type", mcpTestJSONType)
		proxyReq.Header.Set("Accept", "application/json, text/event-stream")
		proxyReq.Header.Set("Authorization", "Bearer "+adminToken)
		for k, v := range extra {
			proxyReq.Header.Set(k, v)
		}
		proxyResp, err := http.DefaultClient.Do(proxyReq)
		if err != nil {
			t.Fatalf("proxied Host %q /mcp request: %v", host, err)
		}
		proxyData, _ := io.ReadAll(proxyResp.Body)
		_ = proxyResp.Body.Close()
		return proxyResp.StatusCode, proxyData
	}
	if status, body := mcpTestHostRequest("events.test", nil); status != http.StatusOK {
		t.Fatalf("configured PublicBaseURL Host /mcp = %d %s, want 200", status, body)
	}
	// A loopback listener rejects any other non-loopback Host, and never trusts forwarding headers.
	for name, headers := range map[string]map[string]string{
		"unconfigured Host":         nil,
		"X-Forwarded-Host spoofing": {"X-Forwarded-Host": "events.test"},
		"Forwarded header spoofing": {"Forwarded": "host=events.test"},
	} {
		status, body := mcpTestHostRequest("events.example.com", headers)
		if status != http.StatusForbidden || !strings.Contains(string(body), "invalid Host header") {
			t.Fatalf("%s /mcp = %d %s, want 403 invalid Host header", name, status, body)
		}
	}

	// Oversized MCP request bodies are rejected with 413 Problem Details before parsing.
	huge := mcpTestInitializeBody("2025-06-18")
	huge["params"].(map[string]any)["pad"] = strings.Repeat("x", 8192)
	resp, data = call(t, http.MethodPost, "/mcp", adminToken, huge, mcpTestAcceptHeaders(nil))
	if resp.StatusCode != http.StatusRequestEntityTooLarge || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("oversized /mcp = %d %s, want 413 problem+json", resp.StatusCode, data)
	}
	if !strings.Contains(string(data), "payload_too_large") {
		t.Fatalf("oversized /mcp problem missing payload_too_large type: %s", data)
	}
}

func TestMCPScopes(t *testing.T) {
	expectedTools := []string{
		"list_sources", "get_source", "create_webhook", "pause_source", "resume_source",
		"list_consumers", "get_consumer", "create_consumer",
		"list_subscriptions", "get_subscription", "manage_subscription", "preview_subscription", "unsubscribe",
		"list_events", "get_event", "list_deliveries", "replay_event",
		"manage_consumer_connection",
	}
	expectedReadOnly := map[string]bool{
		"list_sources": true, "get_source": true,
		"list_consumers": true, "get_consumer": true,
		"list_subscriptions": true, "get_subscription": true, "preview_subscription": true,
		"list_events": true, "get_event": true, "list_deliveries": true,
		"create_webhook": false, "pause_source": false, "resume_source": false, "create_consumer": false,
		"manage_subscription": false, "unsubscribe": false, "replay_event": false,
		"manage_consumer_connection": false,
	}

	// A full management key sees exactly the 18 catalog tools and no other tools.
	adminTools := mcpTestToolsList(t, adminToken)
	if len(adminTools) != len(expectedTools) {
		t.Fatalf("admin tools/list returned %d tools, want %d: %v", len(adminTools), len(expectedTools), mcpTestToolNames(adminTools))
	}
	byName := mcpTestToolNames(adminTools)
	for _, name := range expectedTools {
		tool, ok := byName[name]
		if !ok {
			t.Fatalf("admin tools/list missing tool %q", name)
		}
		desc, _ := tool["description"].(string)
		if strings.TrimSpace(desc) == "" {
			t.Fatalf("tool %q has empty description", name)
		}
		schema, ok := tool["inputSchema"].(map[string]any)
		if !ok {
			t.Fatalf("tool %q missing inputSchema object: %v", name, tool)
		}
		if schema["type"] != "object" {
			t.Fatalf("tool %q inputSchema type = %v, want object", name, schema["type"])
		}
		if ap, ok := schema["additionalProperties"].(bool); !ok || ap {
			t.Fatalf("tool %q inputSchema additionalProperties = %v, want false", name, schema["additionalProperties"])
		}
		if _, ok := schema["properties"].(map[string]any); !ok {
			t.Fatalf("tool %q inputSchema properties is not an object: %v", name, schema["properties"])
		}
		if req, exists := schema["required"]; exists {
			if _, ok := req.([]any); !ok {
				t.Fatalf("tool %q inputSchema required is not an array: %v", name, req)
			}
		}
		ann, ok := tool["annotations"].(map[string]any)
		if !ok {
			t.Fatalf("tool %q missing annotations: %v", name, tool)
		}
		readOnly, ok := ann["readOnlyHint"].(bool)
		if !ok {
			t.Fatalf("tool %q annotations missing readOnlyHint: %v", name, ann)
		}
		if readOnly != expectedReadOnly[name] {
			t.Fatalf("tool %q readOnlyHint = %v, want %v", name, readOnly, expectedReadOnly[name])
		}
	}
	for name := range byName {
		if _, ok := expectedReadOnly[name]; !ok {
			t.Fatalf("admin tools/list exposed unexpected tool %q", name)
		}
	}

	// Scoped keys see only tools whose scopes they hold; two keys alternate without catalog caching.
	suffix := uuid.NewString()[:8]
	_, sourcesReadKey := issueAPIKey(t, "mcp-scope-sources-read-"+suffix, "sources:read")
	_, eventsReadKey := issueAPIKey(t, "mcp-scope-events-read-"+suffix, "events:read")
	checkToolSet := func(token string, want ...string) {
		t.Helper()
		got := mcpTestToolNames(mcpTestToolsList(t, token))
		if len(got) != len(want) {
			t.Fatalf("scoped tools = %v, want %v", got, want)
		}
		for _, name := range want {
			if _, ok := got[name]; !ok {
				t.Fatalf("scoped tools missing %q: %v", name, got)
			}
		}
	}
	checkToolSet(sourcesReadKey, "list_sources", "get_source")
	checkToolSet(eventsReadKey, "list_events", "get_event", "list_deliveries")
	checkToolSet(sourcesReadKey, "list_sources", "get_source")

	// list_sources works for a sources:read key and returns the shared list envelope.
	created := createSource(t, map[string]any{
		"name": "mcp-scope-source-" + suffix, "kind": "webhook", "provider": "generic",
	})
	createdID := created["source"].(map[string]any)["id"].(string)
	listResult, isErr := callMCP(t, sourcesReadKey, "list_sources", map[string]any{"limit": 100})
	if isErr {
		t.Fatalf("list_sources with sources:read failed: %v", listResult)
	}
	items, ok := listResult["items"].([]any)
	if !ok {
		t.Fatalf("list_sources result missing items array: %v", listResult)
	}
	found := false
	for _, raw := range items {
		item, _ := raw.(map[string]any)
		source, _ := item["source"].(map[string]any)
		if item["id"] == createdID || (source != nil && source["id"] == createdID) {
			found = true
		}
	}
	if !found {
		t.Fatalf("list_sources with sources:read did not return created source %s: %v", createdID, listResult)
	}
	if _, ok := listResult["next_cursor"]; ok {
		if next, _ := listResult["next_cursor"].(string); next == "" {
			t.Fatalf("list_sources returned empty next_cursor: %v", listResult)
		}
	}

	// Unexpected fields are rejected by the M1 schema validator without echoing schema or caller details.
	schemaSentinel := "mcp-schema-sentinel-" + suffix
	unknownResult, unknownErr := callMCP(t, adminToken, "list_sources", map[string]any{"unknown_field": schemaSentinel})
	if !unknownErr || unknownResult["code"] != "invalid_request" || unknownResult["message"] != "invalid arguments" {
		t.Fatalf("unknown field result = %v isError=%v, want fixed invalid_request error", unknownResult, unknownErr)
	}
	if raw, _ := json.Marshal(unknownResult); strings.Contains(string(raw), schemaSentinel) || strings.Contains(string(raw), "unknown_field") {
		t.Fatalf("schema validation error echoed caller details: %s", raw)
	}

	// Direct calls to tools outside the key's scopes are rejected and cause no side effects.
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"list_sources", map[string]any{}},
		{"get_source", map[string]any{"source_id": createdID}},
		{"create_webhook", map[string]any{"name": "mcp-forbidden-" + suffix, "provider": "generic"}},
	} {
		result, isErr := callMCP(t, eventsReadKey, tc.name, tc.args)
		if !isErr {
			t.Fatalf("events:read key calling %s succeeded: %v", tc.name, result)
		}
		if code, _ := result["code"].(string); code != "forbidden" {
			t.Fatalf("%s unauthorized code = %v, want forbidden: %v", tc.name, code, result)
		}
	}
	forbiddenName := "mcp-forbidden-" + suffix
	resp, data := call(t, http.MethodGet, "/api/v1/sources?limit=100", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list sources REST: %d %s", resp.StatusCode, data)
	}
	if strings.Contains(string(data), forbiddenName) {
		t.Fatalf("unauthorized create_webhook created a source: %s", data)
	}

	// Write scopes alone do not grant read visibility or calls.
	_, writeOnlyKey := issueAPIKey(t, "mcp-scope-write-only-"+suffix, "sources:write")
	checkToolSet(writeOnlyKey, "create_webhook", "pause_source", "resume_source")
	result, isErr := callMCP(t, writeOnlyKey, "list_sources", map[string]any{})
	if !isErr || result["code"] != "forbidden" {
		t.Fatalf("sources:write listing sources = %v isError=%v, want forbidden", result, isErr)
	}

	// replay_event requires the existing full administrator check, not just deliveries:replay.
	adminScopeList := []string{
		"sources:read", "sources:write", "subscriptions:read", "subscriptions:write",
		"consumers:read", "consumers:write", "events:read", "deliveries:replay", "audit:read", "settings:read",
	}
	_, almostAdminKey := issueAPIKey(t, "mcp-scope-almost-admin-"+suffix, adminScopeList...)
	almostTools := mcpTestToolNames(mcpTestToolsList(t, almostAdminKey))
	if _, ok := almostTools["replay_event"]; ok {
		t.Fatalf("key missing keys:manage must not see replay_event: %v", almostTools)
	}
	_, replayOnlyKey := issueAPIKey(t, "mcp-scope-replay-only-"+suffix, "deliveries:replay")
	replayOnlyTools := mcpTestToolNames(mcpTestToolsList(t, replayOnlyKey))
	if len(replayOnlyTools) != 0 {
		t.Fatalf("deliveries:replay only key tools = %v, want none", replayOnlyTools)
	}

	// Build schema-valid replay_event arguments from the admin catalog so authorization is what rejects the call.
	replaySchema := byName["replay_event"]["inputSchema"].(map[string]any)
	sampleArgs := mcpTestSampleArgs(replaySchema)
	for _, key := range []string{almostAdminKey, replayOnlyKey} {
		result, isErr := callMCP(t, key, "replay_event", sampleArgs)
		if !isErr || result["code"] != "forbidden" {
			t.Fatalf("replay_event with non-admin key = %v isError=%v, want forbidden", result, isErr)
		}
	}

	// Revoking a key invalidates its next MCP request immediately.
	keyID, expiringKey := issueAPIKey(t, "mcp-scope-revoked-"+suffix, "sources:read")
	if r, d := call(t, http.MethodDelete, "/api/v1/keys/"+keyID, adminToken, nil, nil); r.StatusCode != http.StatusNoContent && r.StatusCode != http.StatusOK {
		t.Fatalf("revoke scoped key = %d %s", r.StatusCode, d)
	}
	revokedResult, revokedErr := callMCP(t, expiringKey, "list_sources", map[string]any{})
	if !revokedErr || revokedResult["code"] != "unauthorized" {
		t.Fatalf("revoked key call = %v isError=%v, want unauthorized", revokedResult, revokedErr)
	}
}

func mcpTestSampleArgs(schema map[string]any) map[string]any {
	out := map[string]any{}
	props, _ := schema["properties"].(map[string]any)
	required, _ := schema["required"].([]any)
	for _, rawName := range required {
		name, _ := rawName.(string)
		prop, _ := props[name].(map[string]any)
		out[name] = mcpTestSampleValue(prop)
	}
	return out
}

func mcpTestSampleValue(prop map[string]any) any {
	if prop == nil {
		return "sample"
	}
	if enum, ok := prop["enum"].([]any); ok && len(enum) > 0 {
		return enum[0]
	}
	switch prop["type"] {
	case "integer", "number":
		if v, ok := prop["minimum"].(float64); ok {
			return int(v)
		}
		return 1
	case "boolean":
		return false
	case "array":
		return []any{}
	case "object":
		return map[string]any{}
	default:
		return uuid.NewString()
	}
}
