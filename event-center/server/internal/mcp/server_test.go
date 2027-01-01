package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

func objSchema(properties map[string]any, required ...string) map[string]any {
	schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

func mustCatalog(t *testing.T, tools ...Tool) *Catalog {
	t.Helper()
	catalog, err := CompileCatalog(tools)
	if err != nil {
		t.Fatalf("CompileCatalog: %v", err)
	}
	return catalog
}

func newTestServer(t *testing.T, handler *Handler) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)
	return ts
}

func connectSDK(t *testing.T, ts *httptest.Server, version string) *sdk.ClientSession {
	t.Helper()
	client := sdk.NewClient(&sdk.Implementation{Name: "mcp-unit-test", Version: "1.0"}, nil)
	transport := &sdk.StreamableClientTransport{Endpoint: ts.URL, DisableStandaloneSSE: true}
	var opts *sdk.ClientSessionOptions
	if version != "" {
		opts = &sdk.ClientSessionOptions{ProtocolVersion: version}
	}
	session, err := client.Connect(context.Background(), transport, opts)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

func callResultMap(t *testing.T, res *sdk.CallToolResult) map[string]any {
	t.Helper()
	if res == nil {
		t.Fatal("nil CallToolResult")
	}
	raw, err := json.Marshal(res.StructuredContent)
	if err != nil {
		t.Fatalf("marshal structuredContent: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("structuredContent is not an object: %s (%v)", raw, err)
	}
	return out
}

func TestCompileCatalogRejectsInvalidDefinitions(t *testing.T) {
	valid := Tool{Name: "ok", Description: "ok", InputSchema: objSchema(nil), Call: func(context.Context, json.RawMessage) (any, error) { return map[string]any{}, nil }}
	cases := []struct {
		name  string
		tools []Tool
	}{
		{"missing name", []Tool{{Description: "d", InputSchema: objSchema(nil), Call: valid.Call}}},
		{"missing description", []Tool{{Name: "x", InputSchema: objSchema(nil), Call: valid.Call}}},
		{"missing call", []Tool{{Name: "x", Description: "d", InputSchema: objSchema(nil)}}},
		{"missing schema", []Tool{{Name: "x", Description: "d", Call: valid.Call}}},
		{"loose additional properties", []Tool{{Name: "x", Description: "d", InputSchema: map[string]any{"type": "object", "properties": map[string]any{}}, Call: valid.Call}}},
		{"additional properties true", []Tool{{Name: "x", Description: "d", InputSchema: map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": true}, Call: valid.Call}}},
		{"non-object root", []Tool{{Name: "x", Description: "d", InputSchema: map[string]any{"type": "string", "additionalProperties": false}, Call: valid.Call}}},
		{"invalid required", []Tool{{Name: "x", Description: "d", InputSchema: map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false, "required": 7}, Call: valid.Call}}},
		{"duplicate names", []Tool{valid, valid}},
	}
	for _, tc := range cases {
		if _, err := CompileCatalog(tc.tools); err == nil {
			t.Errorf("%s: expected error", tc.name)
		}
	}
	if _, err := CompileCatalog([]Tool{valid}); err != nil {
		t.Fatalf("valid catalog rejected: %v", err)
	}
}

func TestCallValidationAndResultEnvelope(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	calls := 0
	catalog := mustCatalog(t,
		Tool{
			Name:        "echo",
			Description: "Echo arguments",
			ReadOnly:    true,
			InputSchema: objSchema(map[string]any{
				"name":  map[string]any{"type": "string"},
				"count": map[string]any{"type": "integer"},
			}, "name"),
			Call: func(_ context.Context, args json.RawMessage) (any, error) {
				mu.Lock()
				defer mu.Unlock()
				calls++
				seen = append(seen, string(args))
				var in map[string]any
				if err := json.Unmarshal(args, &in); err != nil {
					return nil, err
				}
				return map[string]any{"echo": in}, nil
			},
		},
		Tool{
			Name:        "touch",
			Description: "Mutating tool",
			InputSchema: objSchema(nil),
			Call: func(context.Context, json.RawMessage) (any, error) {
				return map[string]any{"changed": true}, nil
			},
		},
	)
	handler := NewHandler(catalog, Options{Version: "9.9.9"})
	ts := newTestServer(t, handler)
	session := connectSDK(t, ts, "2025-06-18")

	list, err := session.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	if len(list.Tools) != 2 {
		t.Fatalf("tools = %d, want 2", len(list.Tools))
	}
	byName := map[string]*sdk.Tool{}
	for _, tool := range list.Tools {
		byName[tool.Name] = tool
	}
	if byName["echo"] == nil || byName["echo"].Annotations == nil || !byName["echo"].Annotations.ReadOnlyHint {
		t.Fatalf("echo annotations = %#v, want ReadOnlyHint true", byName["echo"])
	}
	if byName["touch"] == nil || byName["touch"].Annotations == nil || byName["touch"].Annotations.ReadOnlyHint {
		t.Fatalf("touch annotations = %#v, want ReadOnlyHint false", byName["touch"])
	}
	if byName["echo"].InputSchema == nil {
		t.Fatal("echo input schema missing")
	}

	res, err := session.CallTool(context.Background(), &sdk.CallToolParams{
		Name:      "echo",
		Arguments: map[string]any{"name": "alpha", "count": 2},
	})
	if err != nil {
		t.Fatalf("CallTool echo: %v", err)
	}
	if res.IsError {
		t.Fatalf("echo unexpected error: %#v", res)
	}
	out := callResultMap(t, res)
	echoed, ok := out["echo"].(map[string]any)
	if !ok || echoed["name"] != "alpha" || echoed["count"] != float64(2) {
		t.Fatalf("echo result = %#v", out)
	}
	if len(res.Content) != 1 {
		t.Fatalf("content blocks = %d, want 1", len(res.Content))
	}
	text, ok := res.Content[0].(*sdk.TextContent)
	if !ok {
		t.Fatalf("content type = %T, want *TextContent", res.Content[0])
	}
	if text.Text != string(mustJSON(t, res.StructuredContent)) {
		t.Fatalf("text content = %q, want JSON matching structuredContent %s", text.Text, mustJSON(t, res.StructuredContent))
	}

	// Omitted arguments normalize to {} and validate for an empty schema.
	emptyRes, err := session.CallTool(context.Background(), &sdk.CallToolParams{Name: "touch"})
	if err != nil || emptyRes.IsError {
		t.Fatalf("touch no-args call = %#v, %v", emptyRes, err)
	}

	mu.Lock()
	before := calls
	mu.Unlock()
	const sentinel = "SENSITIVE_SCHEMA_VALUE_123"
	invalidCases := []struct {
		label string
		args  any
	}{
		{"missing required", map[string]any{"count": 1}},
		{"unknown field", map[string]any{"name": sentinel, "extra": sentinel}},
		{"wrong type", map[string]any{"name": 7}},
		{"non-integer", map[string]any{"name": sentinel, "count": 1.5}},
	}
	for _, tc := range invalidCases {
		res, err := session.CallTool(context.Background(), &sdk.CallToolParams{Name: "echo", Arguments: tc.args})
		if err != nil {
			t.Fatalf("%s: protocol error %v", tc.label, err)
		}
		if !res.IsError {
			t.Fatalf("%s: expected tool error result, got %#v", tc.label, res)
		}
		out := callResultMap(t, res)
		if out["code"] != "invalid_request" {
			t.Fatalf("%s: code = %v, want invalid_request (%#v)", tc.label, out["code"], out)
		}
		if out["message"] != "invalid arguments" {
			t.Fatalf("%s: message = %v, want fixed invalid arguments", tc.label, out["message"])
		}
		raw, _ := json.Marshal(res)
		if strings.Contains(string(raw), sentinel) || strings.Contains(string(raw), "extra") {
			t.Fatalf("%s: validation error echoed schema details or caller values: %s", tc.label, raw)
		}
	}
	mu.Lock()
	after := calls
	mu.Unlock()
	if after != before {
		t.Fatalf("invalid arguments invoked tool handler %d times", after-before)
	}

	// Direct handler test: null arguments are treated as an empty object.
	handler2 := NewHandler(mustCatalog(t, Tool{
		Name: "noargs", Description: "No args", InputSchema: objSchema(nil),
		Call: func(_ context.Context, args json.RawMessage) (any, error) {
			return map[string]any{"raw": string(args)}, nil
		},
	}), Options{})
	ts2 := newTestServer(t, handler2)
	session2 := connectSDK(t, ts2, "2025-06-18")
	nullRes, err := session2.CallTool(context.Background(), &sdk.CallToolParams{Name: "noargs"})
	if err != nil || nullRes.IsError {
		t.Fatalf("noargs call = %#v, %v", nullRes, err)
	}
	if got := callResultMap(t, nullRes)["raw"]; got != "{}" {
		t.Fatalf("normalized args = %q, want {}", got)
	}
	_ = seen
}

func TestErrorHidingAndPublicErrors(t *testing.T) {
	var logged []string
	var mu sync.Mutex
	catalog := mustCatalog(t,
		Tool{Name: "biz", Description: "biz", InputSchema: objSchema(nil), Call: func(context.Context, json.RawMessage) (any, error) {
			return nil, &PublicError{Code: "conflict", Message: "already exists"}
		}},
		Tool{Name: "wrapped", Description: "wrapped", InputSchema: objSchema(nil), Call: func(context.Context, json.RawMessage) (any, error) {
			return nil, fmt.Errorf("context: %w", &PublicError{Code: "not_found", Message: "missing resource"})
		}},
		Tool{Name: "secret", Description: "secret", InputSchema: objSchema(nil), Call: func(context.Context, json.RawMessage) (any, error) {
			return nil, errors.New("password=hunter2 raw payload")
		}},
		Tool{Name: "nonobject", Description: "nonobject", InputSchema: objSchema(nil), Call: func(context.Context, json.RawMessage) (any, error) {
			return []string{"nope"}, nil
		}},
		Tool{Name: "nilresult", Description: "nilresult", InputSchema: objSchema(nil), Call: func(context.Context, json.RawMessage) (any, error) {
			return nil, nil
		}},
		Tool{Name: "panic", Description: "panic", InputSchema: objSchema(nil), Call: func(context.Context, json.RawMessage) (any, error) {
			panic("raw secret in panic")
		}},
	)
	handler := NewHandler(catalog, Options{LogError: func(_ context.Context, tool string, err error) {
		mu.Lock()
		logged = append(logged, tool+": "+err.Error())
		mu.Unlock()
	}})
	ts := newTestServer(t, handler)
	session := connectSDK(t, ts, "2025-06-18")

	check := func(tool, wantCode, wantMessage string) {
		t.Helper()
		res, err := session.CallTool(context.Background(), &sdk.CallToolParams{Name: tool})
		if err != nil {
			t.Fatalf("%s: unexpected protocol error %v", tool, err)
		}
		if !res.IsError {
			t.Fatalf("%s: expected error result, got %#v", tool, res)
		}
		out := callResultMap(t, res)
		if out["code"] != wantCode || out["message"] != wantMessage {
			t.Fatalf("%s: error = %#v, want %s/%s", tool, out, wantCode, wantMessage)
		}
		text := res.Content[0].(*sdk.TextContent).Text
		if strings.Contains(text, "hunter2") || strings.Contains(text, "raw secret") {
			t.Fatalf("%s: response leaked internal detail: %s", tool, text)
		}
	}
	check("biz", "conflict", "already exists")
	check("wrapped", "not_found", "missing resource")
	check("secret", "internal_error", "internal error")
	check("nonobject", "internal_error", "internal error")
	check("nilresult", "internal_error", "internal error")
	check("panic", "internal_error", "internal error")

	mu.Lock()
	defer mu.Unlock()
	joined := strings.Join(logged, "\n")
	for _, want := range []string{"secret:", "nonobject:", "nilresult:", "panic:"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected server-side log containing %q, got %q", want, joined)
		}
	}
	for _, mustNot := range []string{"hunter2", "password=", "raw secret", "already exists", "missing resource"} {
		if strings.Contains(joined, mustNot) {
			t.Fatalf("server-side log leaked sensitive or public error detail %q: %q", mustNot, joined)
		}
	}
	if !strings.Contains(joined, "tool panic (string)") || !strings.Contains(joined, "tool error (*errors.errorString)") {
		t.Fatalf("expected sanitized error type summaries in logs, got %q", joined)
	}
}

func TestVisibleFilterHidesToolsFromList(t *testing.T) {
	noop := func(context.Context, json.RawMessage) (any, error) { return map[string]any{"ok": true}, nil }
	catalog := mustCatalog(t,
		Tool{Name: "visible", Description: "visible", InputSchema: objSchema(nil), Call: noop},
		Tool{Name: "hidden", Description: "hidden", InputSchema: objSchema(nil), Call: noop},
	)
	handler := NewHandler(catalog, Options{Visible: func(_ context.Context, name string) bool { return name == "visible" }})
	ts := newTestServer(t, handler)
	session := connectSDK(t, ts, "2025-06-18")
	list, err := session.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	if len(list.Tools) != 1 || list.Tools[0].Name != "visible" {
		t.Fatalf("tools/list = %#v, want only visible", list.Tools)
	}
	// Discovery filtering alone is not authorization: the real Server wraps Call with a scope check.
	res, err := session.CallTool(context.Background(), &sdk.CallToolParams{Name: "hidden"})
	if err != nil {
		t.Fatalf("hidden CallTool: %v", err)
	}
	if res.IsError || callResultMap(t, res)["ok"] != true {
		t.Fatalf("hidden direct call = %#v", res)
	}
}

func TestRequestCancellationPropagatesToTool(t *testing.T) {
	started := make(chan struct{})
	canceled := make(chan struct{})
	var once sync.Once
	catalog := mustCatalog(t, Tool{
		Name: "block", Description: "block until ctx cancel", InputSchema: objSchema(nil),
		Call: func(ctx context.Context, _ json.RawMessage) (any, error) {
			once.Do(func() { close(started) })
			<-ctx.Done()
			close(canceled)
			return nil, ctx.Err()
		},
	})
	handler := NewHandler(catalog, Options{})
	ts := newTestServer(t, handler)

	payload := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"block","arguments":{},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"unit","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}`
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL, strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("MCP-Protocol-Version", "2026-07-28")
	req.Header.Set("Mcp-Method", "tools/call")
	req.Header.Set("Mcp-Name", "block")

	done := make(chan error, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("tool handler did not start")
	}
	cancel()
	select {
	case <-canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("cancelling the HTTP request did not cancel the tool handler context")
	}
	<-done
}

func TestUnsupportedMethodReturnsMethodNotFound(t *testing.T) {
	catalog := mustCatalog(t, Tool{
		Name: "noop", Description: "noop", InputSchema: objSchema(nil),
		Call: func(context.Context, json.RawMessage) (any, error) { return map[string]any{}, nil },
	})
	ts := newTestServer(t, NewHandler(catalog, Options{}))
	body := `{"jsonrpc":"2.0","id":7,"method":"admin/github_hook","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`
	req, err := http.NewRequest(http.MethodPost, ts.URL, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("MCP-Protocol-Version", "2026-07-28")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unsupported method HTTP %d: %s, want 404 JSON-RPC method not found", resp.StatusCode, raw)
	}
	var env struct {
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("decode: %v: %s", err, raw)
	}
	if env.Error == nil || env.Error.Code != -32601 {
		t.Fatalf("unsupported method response = %s, want JSON-RPC -32601", raw)
	}
}

func TestModernAndLegacyInitialize(t *testing.T) {
	catalog := mustCatalog(t, Tool{
		Name: "noop", Description: "noop", InputSchema: objSchema(nil),
		Call: func(context.Context, json.RawMessage) (any, error) { return map[string]any{}, nil },
	})
	handler := NewHandler(catalog, Options{Version: "1.2.3"})
	ts := newTestServer(t, handler)

	// Legacy initialize negotiates a known version and falls back to the latest legacy version.
	for _, tc := range []struct{ requested, want string }{
		{"2025-06-18", "2025-06-18"},
		{"2025-11-25", "2025-11-25"},
		{"2099-01-01", "2025-11-25"},
	} {
		body := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":%q,"capabilities":{},"clientInfo":{"name":"raw","version":"1"}}}`, tc.requested)
		status, env := rawRPC(t, ts.URL, body, nil)
		if status != http.StatusOK || env.Error != nil {
			t.Fatalf("initialize %s: status %d err %+v", tc.requested, status, env.Error)
		}
		var result map[string]any
		if err := json.Unmarshal(env.Result, &result); err != nil {
			t.Fatal(err)
		}
		if result["protocolVersion"] != tc.want {
			t.Fatalf("initialize %s negotiated %v, want %s", tc.requested, result["protocolVersion"], tc.want)
		}
		info, _ := result["serverInfo"].(map[string]any)
		if info["name"] != "event-center" || info["version"] != "1.2.3" {
			t.Fatalf("serverInfo = %v", info)
		}
		caps, _ := result["capabilities"].(map[string]any)
		if _, ok := caps["tools"]; !ok {
			t.Fatalf("capabilities missing tools: %v", caps)
		}
		for _, unsupported := range []string{"prompts", "resources", "logging"} {
			if _, ok := caps[unsupported]; ok {
				t.Fatalf("capabilities unexpectedly advertise %s: %v", unsupported, caps)
			}
		}
	}

	// Unsupported MCP-Protocol-Version header is rejected by the transport.
	status, _ := rawRPC(t, ts.URL, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`, map[string]string{"MCP-Protocol-Version": "1999-01-01"})
	if status != http.StatusBadRequest {
		t.Fatalf("bad MCP-Protocol-Version header status = %d, want 400", status)
	}

	// The SDK's modern (2026-07-28) client negotiates via server/discover and lists tools.
	modern := connectSDK(t, ts, "2026-07-28")
	list, err := modern.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatalf("modern ListTools: %v", err)
	}
	if len(list.Tools) != 1 || list.Tools[0].Name != "noop" {
		t.Fatalf("modern tools = %#v", list.Tools)
	}
}

type rpcEnvelope struct {
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func rawRPC(t *testing.T, url, body string, headers map[string]string) (int, rpcEnvelope) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var env rpcEnvelope
	if resp.StatusCode == http.StatusOK {
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("decode rpc response: %v: %s", err, raw)
		}
	}
	return resp.StatusCode, env
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestLocalhostHostProtectionAllowsOnlyConfiguredProxyHost(t *testing.T) {
	catalog := mustCatalog(t, Tool{
		Name: "noop", Description: "noop", InputSchema: objSchema(nil),
		Call: func(context.Context, json.RawMessage) (any, error) { return map[string]any{}, nil },
	})
	ts := newTestServer(t, NewHandler(catalog, Options{Version: "1", ProxyHosts: []string{"events.test"}}))
	initialize := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"raw","version":"1"}}}`
	send := func(host string, headers map[string]string) (int, string) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, ts.URL, strings.NewReader(initialize))
		if err != nil {
			t.Fatal(err)
		}
		req.Host = host
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(raw)
	}
	if status, body := send("events.test", nil); status != http.StatusOK {
		t.Fatalf("configured proxy Host = %d %s, want 200", status, body)
	}
	if status, body := send(strings.TrimPrefix(ts.URL, "http://"), nil); status != http.StatusOK {
		t.Fatalf("loopback Host = %d %s, want 200", status, body)
	}
	for name, headers := range map[string]map[string]string{
		"unconfigured Host":          nil,
		"untrusted X-Forwarded-Host": {"X-Forwarded-Host": "events.test"},
		"untrusted Forwarded header": {"Forwarded": "host=events.test"},
	} {
		status, body := send("events.example.com", headers)
		if status != http.StatusForbidden || !strings.Contains(body, "invalid Host header") {
			t.Fatalf("%s = %d %s, want 403 invalid Host header", name, status, body)
		}
	}
}
