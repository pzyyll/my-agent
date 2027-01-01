package integration

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Independent Streamable HTTP MCP client helpers. Nothing here calls server internals: every
// interaction is a real HTTP request against baseURL+/mcp.

const mcpHarnessEndpointPath = "/mcp"

var mcpHarnessProtocolVersions = []string{"2025-06-18", "2025-11-25", "2025-03-26", "2024-11-05"}

type mcpHarnessRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type mcpHarnessRPCResponse struct {
	ID     json.RawMessage     `json:"id"`
	Result json.RawMessage     `json:"result"`
	Error  *mcpHarnessRPCError `json:"error"`
}

type mcpHarnessClient struct {
	endpoint        string
	token           string
	httpClient      *http.Client
	sessionID       string
	protocolVersion string
	nextID          int64
}

func newMCPHarnessClient(base, token string) *mcpHarnessClient {
	return &mcpHarnessClient{
		endpoint:   strings.TrimRight(base, "/") + mcpHarnessEndpointPath,
		token:      token,
		httpClient: &http.Client{Timeout: 20 * time.Second},
	}
}

// callMCP calls an MCP tool through a fresh independent Streamable HTTP client and returns
// the structuredContent object and isError flag. Business error codes are exposed as
// result["code"]. HTTP authentication failures (401/403) are returned as isError results
// with code "unauthorized"/"forbidden". Transport, handshake, and protocol failures fail
// the test because the MCP endpoint or client behavior is broken.
func callMCP(t *testing.T, token, name string, args any) (map[string]any, bool) {
	t.Helper()
	client := newMCPHarnessClient(baseURL, token)
	defer client.close()
	if authErr, failed := client.initialize(t); failed {
		return authErr, true
	}
	return client.callTool(t, name, args)
}

func (c *mcpHarnessClient) initialize(t *testing.T) (map[string]any, bool) {
	t.Helper()
	lastErr := ""
	for _, version := range mcpHarnessProtocolVersions {
		c.sessionID = ""
		c.protocolVersion = ""
		status, rpc, body := c.send(t, "initialize", map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": "event-center-go-integration", "version": "1.0.0"},
		}, false)
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			return mcpHarnessAuthFailure(status, body), true
		}
		if status == http.StatusNotFound || status == http.StatusMethodNotAllowed {
			t.Fatalf("MCP initialize unavailable: HTTP %d: %s", status, body)
		}
		if status < 200 || status >= 300 {
			lastErr = fmt.Sprintf("HTTP %d: %s", status, strings.TrimSpace(string(body)))
			continue
		}
		if rpc == nil {
			lastErr = "empty response"
			continue
		}
		if rpc.Error != nil {
			lastErr = fmt.Sprintf("JSON-RPC error %d: %s", rpc.Error.Code, rpc.Error.Message)
			continue
		}
		var result map[string]any
		if err := json.Unmarshal(rpc.Result, &result); err != nil {
			t.Fatalf("MCP initialize: decode result: %v (raw %s)", err, rpc.Result)
		}
		negotiated, _ := result["protocolVersion"].(string)
		if negotiated == "" {
			negotiated = version
		}
		c.protocolVersion = negotiated
		status, _, body = c.send(t, "notifications/initialized", nil, true)
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			return mcpHarnessAuthFailure(status, body), true
		}
		if status < 200 || status >= 300 {
			t.Fatalf("MCP notifications/initialized: HTTP %d: %s", status, body)
		}
		return nil, false
	}
	t.Fatalf("MCP initialize failed: %s", lastErr)
	return nil, false
}

func (c *mcpHarnessClient) callTool(t *testing.T, name string, args any) (map[string]any, bool) {
	t.Helper()
	rawArgs := json.RawMessage(`{}`)
	if args != nil {
		encoded, err := json.Marshal(args)
		if err != nil {
			t.Fatalf("MCP tools/call %s: encode arguments: %v", name, err)
		}
		trimmed := bytes.TrimSpace(encoded)
		if len(trimmed) > 0 && string(trimmed) != "null" {
			rawArgs = trimmed
		}
	}
	status, rpc, body := c.send(t, "tools/call", map[string]any{"name": name, "arguments": rawArgs}, false)
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return mcpHarnessAuthFailure(status, body), true
	}
	if status < 200 || status >= 300 {
		t.Fatalf("MCP tools/call %s: HTTP %d: %s", name, status, body)
	}
	if rpc == nil {
		t.Fatalf("MCP tools/call %s: empty response", name)
	}
	if rpc.Error != nil {
		return map[string]any{
			"code":     "rpc_error",
			"message":  rpc.Error.Message,
			"rpc_code": rpc.Error.Code,
		}, true
	}
	return decodeMCPHarnessToolResult(t, name, rpc.Result)
}

func (c *mcpHarnessClient) send(t *testing.T, method string, params any, notification bool) (int, *mcpHarnessRPCResponse, []byte) {
	t.Helper()
	payload := map[string]any{"jsonrpc": "2.0", "method": method}
	if params != nil {
		payload["params"] = params
	}
	var wantID int64
	if !notification {
		c.nextID++
		wantID = c.nextID
		payload["id"] = wantID
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("MCP %s: encode request: %v", method, err)
	}
	req, err := http.NewRequest(http.MethodPost, c.endpoint, bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("MCP %s: build request: %v", method, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	if c.sessionID != "" {
		req.Header.Set("Mcp-Session-Id", c.sessionID)
	}
	if c.protocolVersion != "" {
		req.Header.Set("MCP-Protocol-Version", c.protocolVersion)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		t.Fatalf("MCP %s: request to %s failed: %v", method, c.endpoint, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if sid := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id")); sid != "" {
			c.sessionID = sid
		}
	}
	if notification || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return resp.StatusCode, nil, body
	}
	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(contentType, "text/event-stream") {
		return resp.StatusCode, readMCPHarnessSSE(t, resp.Body, wantID, method), []byte("text/event-stream")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		t.Fatalf("MCP %s: read response: %v", method, err)
	}
	if len(bytes.TrimSpace(body)) == 0 {
		t.Fatalf("MCP %s: HTTP %d with empty body", method, resp.StatusCode)
	}
	return resp.StatusCode, decodeMCPHarnessRPC(t, body, wantID, method), body
}

func (c *mcpHarnessClient) close() {
	if c.sessionID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, c.endpoint, nil)
	if err != nil {
		return
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	req.Header.Set("Mcp-Session-Id", c.sessionID)
	if c.protocolVersion != "" {
		req.Header.Set("MCP-Protocol-Version", c.protocolVersion)
	}
	resp, err := c.httpClient.Do(req)
	if err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
	}
	c.sessionID = ""
}

func decodeMCPHarnessRPC(t *testing.T, data []byte, wantID int64, method string) *mcpHarnessRPCResponse {
	t.Helper()
	trimmed := bytes.TrimSpace(data)
	var env mcpHarnessRPCResponse
	if err := json.Unmarshal(trimmed, &env); err != nil {
		var batch []mcpHarnessRPCResponse
		if batchErr := json.Unmarshal(trimmed, &batch); batchErr == nil {
			for i := range batch {
				if mcpHarnessIDMatches(batch[i].ID, wantID) {
					return &batch[i]
				}
			}
			t.Fatalf("MCP %s: batch response missing id %d: %s", method, wantID, trimmed)
		}
		t.Fatalf("MCP %s: decode JSON-RPC response: %v: %s", method, err, trimmed)
	}
	if !mcpHarnessIDMatches(env.ID, wantID) {
		t.Fatalf("MCP %s: response id %s, want %d: %s", method, env.ID, wantID, trimmed)
	}
	return &env
}

func readMCPHarnessSSE(t *testing.T, r io.Reader, wantID int64, method string) *mcpHarnessRPCResponse {
	t.Helper()
	br := bufio.NewReader(r)
	var dataLines []string
	flush := func() *mcpHarnessRPCResponse {
		if len(dataLines) == 0 {
			return nil
		}
		payload := bytes.TrimSpace([]byte(strings.Join(dataLines, "\n")))
		dataLines = nil
		if len(payload) == 0 {
			return nil
		}
		var probe struct {
			ID json.RawMessage `json:"id"`
		}
		if err := json.Unmarshal(payload, &probe); err != nil || !mcpHarnessIDMatches(probe.ID, wantID) {
			return nil
		}
		var env mcpHarnessRPCResponse
		if err := json.Unmarshal(payload, &env); err != nil {
			t.Fatalf("MCP %s: decode SSE JSON-RPC response: %v: %s", method, err, payload)
		}
		return &env
	}
	for {
		line, readErr := br.ReadString('\n')
		if len(line) > 0 {
			trimmed := strings.TrimRight(line, "\r\n")
			switch {
			case trimmed == "":
				if env := flush(); env != nil {
					return env
				}
			case strings.HasPrefix(trimmed, ":"):
				// SSE comment / keepalive.
			default:
				if v, ok := strings.CutPrefix(trimmed, "data:"); ok {
					dataLines = append(dataLines, strings.TrimPrefix(v, " "))
				}
			}
		}
		if readErr != nil {
			if env := flush(); env != nil {
				return env
			}
			if readErr == io.EOF {
				break
			}
			t.Fatalf("MCP %s: read SSE response: %v", method, readErr)
		}
	}
	t.Fatalf("MCP %s: SSE stream ended without JSON-RPC response id %d", method, wantID)
	return nil
}

func mcpHarnessIDMatches(raw json.RawMessage, wantID int64) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return false
	}
	var num float64
	if err := json.Unmarshal(trimmed, &num); err == nil {
		return num == float64(wantID)
	}
	return false
}

func decodeMCPHarnessToolResult(t *testing.T, name string, raw json.RawMessage) (map[string]any, bool) {
	t.Helper()
	var result struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		StructuredContent map[string]any `json:"structuredContent"`
		IsError           bool           `json:"isError"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatalf("MCP tools/call %s: decode result: %v (raw %s)", name, err, raw)
	}
	var textMap map[string]any
	var text string
	for _, block := range result.Content {
		if block.Type != "text" {
			continue
		}
		text = block.Text
		var parsed map[string]any
		if json.Unmarshal([]byte(block.Text), &parsed) == nil && parsed != nil {
			textMap = parsed
			break
		}
	}
	out := result.StructuredContent
	if out == nil {
		if textMap != nil {
			out = textMap
		} else {
			out = map[string]any{}
		}
	}
	if result.IsError {
		if _, ok := out["code"]; !ok && textMap != nil {
			if code, ok := textMap["code"]; ok {
				out["code"] = code
			}
		}
		if _, ok := out["code"]; !ok {
			out["code"] = "tool_error"
		}
		if _, ok := out["message"]; !ok {
			if msg, ok := textMap["message"]; ok {
				out["message"] = msg
			} else if trimmed := strings.TrimSpace(text); trimmed != "" {
				out["message"] = trimmed
			}
		}
	}
	return out, result.IsError
}

func mcpHarnessAuthFailure(status int, body []byte) map[string]any {
	code := "unauthorized"
	if status == http.StatusForbidden {
		code = "forbidden"
	}
	message := http.StatusText(status)
	var problem map[string]any
	if json.Unmarshal(body, &problem) == nil {
		if detail, ok := problem["detail"].(string); ok && detail != "" {
			message = detail
		} else if title, ok := problem["title"].(string); ok && title != "" {
			message = title
		}
	}
	return map[string]any{"code": code, "message": message}
}

// TestMCPHarness drives two independent HTTP MCP callers, each managing a different Consumer
// on the same source. It proves delivery continues while MCP clients are disconnected and that
// reconnecting observes the same event and both deliveries without duplicating resources.
func TestMCPHarness(t *testing.T) {
	suffix := uuid.NewString()[:8]

	// The shared inbound source is configured out of band so the sender has the one-time HMAC secret;
	// MCP never returns webhook secrets.
	created := createSource(t, map[string]any{
		"name":     "mcp-harness-source-" + suffix,
		"kind":     "webhook",
		"provider": "generic",
		"config":   map[string]any{"verification_type": "hmac_sha256"},
	})
	sourceID := mcphString(t, created["source"].(map[string]any), "id")
	secret := mcphString(t, created, "webhook_secret")
	restWebhookURL := mcphString(t, created["webhook"].(map[string]any), "url")
	hookPath := strings.TrimPrefix(restWebhookURL, "https://events.test")
	if !strings.HasPrefix(hookPath, "/hooks/") {
		t.Fatalf("unexpected webhook URL %q", restWebhookURL)
	}

	// Two different callers authenticate with different API keys and independent MCP HTTP clients.
	harnessScopes := []string{"sources:read", "consumers:read", "consumers:write", "subscriptions:read", "subscriptions:write", "events:read"}
	_, keyA := issueAPIKey(t, "mcp-harness-caller-a-"+suffix, harnessScopes...)
	_, keyB := issueAPIKey(t, "mcp-harness-caller-b-"+suffix, harnessScopes...)
	clientA := newMCPHarnessClient(baseURL, keyA)
	clientB := newMCPHarnessClient(baseURL, keyB)
	mcphConnect(t, clientA)
	mcphConnect(t, clientB)

	// The URL reported by MCP matches the REST source and has no secret leakage.
	srcDetail := mcphCallOK(t, clientA, "get_source", map[string]any{"source_id": sourceID})
	if got := mcphSourceSummaryID(srcDetail); got != sourceID {
		t.Fatalf("get_source id = %q, want %q: %v", got, sourceID, srcDetail)
	}
	if gotURL := mcphWebhookURL(t, srcDetail); gotURL != restWebhookURL {
		t.Fatalf("get_source webhook URL = %q, want %q", gotURL, restWebhookURL)
	}
	if raw, err := json.Marshal(srcDetail); err != nil || bytes.Contains(raw, []byte(secret)) {
		t.Fatalf("get_source leaked webhook secret or failed to encode: %s", raw)
	}

	// Each caller creates and binds its own Consumer through MCP; no API keys are issued by create_consumer.
	nameA := "mcp-harness-a-" + suffix
	nameB := "mcp-harness-b-" + suffix
	consumerA := mcphCallOK(t, clientA, "create_consumer", map[string]any{"name": nameA})
	consumerAID := mcphString(t, consumerA, "id")
	if consumerA["name"] != nameA || consumerA["status"] != "active" {
		t.Fatalf("created consumer A = %v", consumerA)
	}
	consumerB := mcphCallOK(t, clientB, "create_consumer", map[string]any{"name": nameB})
	consumerBID := mcphString(t, consumerB, "id")
	if consumerB["name"] != nameB || consumerB["status"] != "active" {
		t.Fatalf("created consumer B = %v", consumerB)
	}
	if consumerAID == consumerBID {
		t.Fatalf("two callers received the same consumer id %s", consumerAID)
	}

	// Both Consumers subscribe to the same source and event type.
	filter := map[string]any{"types": []string{"deploy.finished"}}
	subAID := mcphCreateSubscription(t, clientA, consumerAID, sourceID, filter)
	subBID := mcphCreateSubscription(t, clientB, consumerBID, sourceID, filter)
	if subAID == subBID {
		t.Fatalf("two consumers received the same subscription id %s", subAID)
	}

	baselineConsumers := mcphListAll(t, clientA, "list_consumers", map[string]any{})
	mcphAssertExactlyOnce(t, baselineConsumers, consumerAID, "baseline list_consumers consumer A")
	mcphAssertExactlyOnce(t, baselineConsumers, consumerBID, "baseline list_consumers consumer B")
	baselineSubs := mcphListAll(t, clientA, "list_subscriptions", map[string]any{"source_id": sourceID})
	if len(baselineSubs) != 2 {
		t.Fatalf("baseline subscriptions for source = %d, want 2: %v", len(baselineSubs), baselineSubs)
	}

	// Disconnect MCP entirely before the event arrives.
	clientA.close()
	clientB.close()

	// Submit a valid signed event while no MCP client is connected.
	externalID := "mcp-harness-event-" + suffix
	eventBody := []byte(fmt.Sprintf(`{"id":%q,"type":"deploy.finished","actor":"alice","message":"mcp harness event"}`, externalID))
	resp, data := call(t, http.MethodPost, hookPath, "", eventBody, map[string]string{
		"X-Event-Center-Signature": signSecret(secret, eventBody),
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("signed webhook after MCP disconnect: HTTP %d: %s", resp.StatusCode, data)
	}
	eventID := mcphString(t, decode(t, data), "event_id")

	// Each Consumer receives and acknowledges its own delivery without any MCP connection.
	_, consumeKeyA := issueAPIKey(t, "mcp-harness-consume-a-"+suffix, "deliveries:consume")
	_, consumeKeyB := issueAPIKey(t, "mcp-harness-consume-b-"+suffix, "deliveries:consume")
	claimA := mcphClaimDeliveredEvent(t, consumerAID, consumeKeyA, eventID)
	claimB := mcphClaimDeliveredEvent(t, consumerBID, consumeKeyB, eventID)
	deliveryAID := mcphString(t, claimA, "delivery_id")
	deliveryBID := mcphString(t, claimB, "delivery_id")
	if deliveryAID == deliveryBID {
		t.Fatalf("two consumers received the same delivery id %s", deliveryAID)
	}
	mcphAck(t, consumerAID, consumeKeyA, deliveryAID, mcphString(t, claimA, "lease_token"))
	mcphAck(t, consumerBID, consumeKeyB, deliveryBID, mcphString(t, claimB, "lease_token"))

	// Reconnect with fresh independent HTTP clients for the same callers.
	clientA = newMCPHarnessClient(baseURL, keyA)
	clientB = newMCPHarnessClient(baseURL, keyB)
	mcphConnect(t, clientA)
	mcphConnect(t, clientB)
	defer clientA.close()
	defer clientB.close()

	// Re-establishing each subscription must reuse the existing record instead of creating duplicates.
	mcphAssertEquivalentSubscription(t, clientA, consumerAID, sourceID, filter, subAID)
	mcphAssertEquivalentSubscription(t, clientB, consumerBID, sourceID, filter, subBID)

	// Both callers can read the same event after reconnecting.
	events := mcphListAll(t, clientA, "list_events", map[string]any{"source_id": sourceID})
	if len(events) != 1 {
		t.Fatalf("list_events after reconnect returned %d events, want 1: %v", len(events), events)
	}
	if mcphString(t, events[0], "id") != eventID {
		t.Fatalf("list_events event id = %v, want %s", events[0]["id"], eventID)
	}
	eventDetail := mcphCallOK(t, clientA, "get_event", map[string]any{"event_id": eventID})
	if mcphString(t, eventDetail, "id") != eventID || eventDetail["source_id"] != sourceID || eventDetail["type"] != "deploy.finished" {
		t.Fatalf("get_event returned unexpected summary: %v", eventDetail)
	}
	if external, _ := eventDetail["external_id"].(string); external != externalID {
		t.Fatalf("get_event external_id = %q, want %q", external, externalID)
	}

	// Each caller sees its own Consumer, subscription, and exactly one delivery for the event.
	checks := []struct {
		label      string
		client     *mcpHarnessClient
		consumerID string
		name       string
		subID      string
		deliveryID string
	}{
		{"caller A", clientA, consumerAID, nameA, subAID, deliveryAID},
		{"caller B", clientB, consumerBID, nameB, subBID, deliveryBID},
	}
	for _, check := range checks {
		gotConsumer := mcphCallOK(t, check.client, "get_consumer", map[string]any{"consumer_id": check.consumerID})
		if mcphString(t, gotConsumer, "id") != check.consumerID || gotConsumer["name"] != check.name || gotConsumer["status"] != "active" {
			t.Fatalf("%s get_consumer mismatch: %v", check.label, gotConsumer)
		}
		gotSub := mcphCallOK(t, check.client, "get_subscription", map[string]any{"subscription_id": check.subID})
		if mcphString(t, gotSub, "id") != check.subID || gotSub["consumer_id"] != check.consumerID || gotSub["source_id"] != sourceID {
			t.Fatalf("%s get_subscription mismatch: %v", check.label, gotSub)
		}
		if enabled, _ := gotSub["enabled"].(bool); !enabled {
			t.Fatalf("%s subscription disabled: %v", check.label, gotSub)
		}
		deliveries := mcphListAll(t, check.client, "list_deliveries", map[string]any{
			"subscription_id": check.subID,
			"event_id":        eventID,
		})
		if len(deliveries) != 1 {
			t.Fatalf("%s list_deliveries returned %d deliveries, want 1: %v", check.label, len(deliveries), deliveries)
		}
		delivery := deliveries[0]
		if mcphString(t, delivery, "id") != check.deliveryID {
			t.Fatalf("%s delivery id = %v, want %s", check.label, delivery["id"], check.deliveryID)
		}
		if delivery["subscription_id"] != check.subID || delivery["consumer_id"] != check.consumerID || delivery["event_id"] != eventID {
			t.Fatalf("%s delivery references mismatch: %v", check.label, delivery)
		}
		if delivery["status"] != "acknowledged" {
			t.Fatalf("%s delivery status = %v, want acknowledged", check.label, delivery["status"])
		}
		if raw, err := json.Marshal(delivery); err != nil || bytes.Contains(raw, []byte("lease_token")) {
			t.Fatalf("%s delivery leaked lease fields or failed to encode: %s", check.label, raw)
		}
	}

	// Reconnecting and re-subscribing created no extra Consumers or subscriptions.
	afterConsumers := mcphListAll(t, clientA, "list_consumers", map[string]any{})
	if len(afterConsumers) != len(baselineConsumers) {
		t.Fatalf("consumer count changed across reconnect: before=%d after=%d", len(baselineConsumers), len(afterConsumers))
	}
	mcphAssertExactlyOnce(t, afterConsumers, consumerAID, "reconnected list_consumers consumer A")
	mcphAssertExactlyOnce(t, afterConsumers, consumerBID, "reconnected list_consumers consumer B")
	afterSubs := mcphListAll(t, clientB, "list_subscriptions", map[string]any{"source_id": sourceID})
	if len(afterSubs) != 2 {
		t.Fatalf("subscription count for source changed across reconnect: %d, want 2: %v", len(afterSubs), afterSubs)
	}
	mcphAssertExactlyOnce(t, afterSubs, subAID, "reconnected list_subscriptions sub A")
	mcphAssertExactlyOnce(t, afterSubs, subBID, "reconnected list_subscriptions sub B")
}

func mcphConnect(t *testing.T, client *mcpHarnessClient) {
	t.Helper()
	if authErr, failed := client.initialize(t); failed {
		t.Fatalf("MCP initialize was rejected: %v", authErr)
	}
}

func mcphCallOK(t *testing.T, client *mcpHarnessClient, tool string, args any) map[string]any {
	t.Helper()
	result, isError := client.callTool(t, tool, args)
	if isError {
		t.Fatalf("MCP tool %s failed: %v", tool, result)
	}
	return result
}

func mcphString(t *testing.T, m map[string]any, key string) string {
	t.Helper()
	v, ok := m[key].(string)
	if !ok || v == "" {
		t.Fatalf("expected non-empty string %q in %v", key, m)
	}
	return v
}

func mcphSourceSummaryID(result map[string]any) string {
	if id, ok := result["id"].(string); ok && id != "" {
		return id
	}
	if source, ok := result["source"].(map[string]any); ok {
		if id, ok := source["id"].(string); ok && id != "" {
			return id
		}
	}
	return ""
}

func mcphWebhookURL(t *testing.T, result map[string]any) string {
	t.Helper()
	if webhook, ok := result["webhook"].(map[string]any); ok {
		if u, ok := webhook["url"].(string); ok && u != "" {
			return u
		}
	}
	for _, key := range []string{"webhook_url", "url"} {
		if u, ok := result[key].(string); ok && strings.HasPrefix(u, "http") {
			return u
		}
	}
	t.Fatalf("source detail has no webhook URL: %v", result)
	return ""
}

func mcphCreateSubscription(t *testing.T, client *mcpHarnessClient, consumerID, sourceID string, filter map[string]any) string {
	t.Helper()
	result := mcphCallOK(t, client, "manage_subscription", map[string]any{
		"action":      "create",
		"consumer_id": consumerID,
		"source_id":   sourceID,
		"title":       "Harness subscription",
		"filter":      filter,
	})
	sub, ok := result["subscription"].(map[string]any)
	if !ok {
		t.Fatalf("manage_subscription result missing subscription: %v", result)
	}
	if mcphString(t, sub, "consumer_id") != consumerID || mcphString(t, sub, "source_id") != sourceID {
		t.Fatalf("created subscription references mismatch: %v", sub)
	}
	if enabled, _ := sub["enabled"].(bool); !enabled {
		t.Fatalf("created subscription disabled: %v", sub)
	}
	changed, ok := result["changed"].(bool)
	if !ok || !changed {
		t.Fatalf("manage_subscription create changed = %v, want true: %v", result["changed"], result)
	}
	if pending, ok := result["pending_repair"]; ok {
		if b, isBool := pending.(bool); isBool {
			if b {
				t.Fatalf("healthy subscription unexpectedly needs repair: %v", result)
			}
		} else if pending != nil {
			t.Fatalf("healthy subscription unexpectedly needs repair: %v", result)
		}
	}
	return mcphString(t, sub, "id")
}

func mcphAssertEquivalentSubscription(t *testing.T, client *mcpHarnessClient, consumerID, sourceID string, filter map[string]any, wantSubID string) {
	t.Helper()
	result := mcphCallOK(t, client, "manage_subscription", map[string]any{
		"action":      "create",
		"consumer_id": consumerID,
		"source_id":   sourceID,
		"title":       "Harness subscription",
		"filter":      filter,
	})
	sub, ok := result["subscription"].(map[string]any)
	if !ok {
		t.Fatalf("manage_subscription result missing subscription: %v", result)
	}
	if got := mcphString(t, sub, "id"); got != wantSubID {
		t.Fatalf("equivalent subscription id = %s, want %s", got, wantSubID)
	}
	if changed, _ := result["changed"].(bool); changed {
		t.Fatalf("equivalent subscription reported changed=true: %v", result)
	}
}

func mcphListAll(t *testing.T, client *mcpHarnessClient, tool string, args map[string]any) []map[string]any {
	t.Helper()
	var items []map[string]any
	cursor := ""
	for page := 0; page < 100; page++ {
		pageArgs := map[string]any{"limit": 100}
		for k, v := range args {
			pageArgs[k] = v
		}
		if cursor != "" {
			pageArgs["cursor"] = cursor
		}
		result := mcphCallOK(t, client, tool, pageArgs)
		rawItems, ok := result["items"].([]any)
		if !ok {
			t.Fatalf("MCP tool %s: items must be an array: %v", tool, result)
		}
		for _, raw := range rawItems {
			item, ok := raw.(map[string]any)
			if !ok {
				t.Fatalf("MCP tool %s: item is not an object: %v", tool, raw)
			}
			items = append(items, item)
		}
		next, _ := result["next_cursor"].(string)
		if next == "" {
			return items
		}
		cursor = next
	}
	t.Fatalf("MCP tool %s: pagination exceeded 100 pages", tool)
	return nil
}

func mcphAssertExactlyOnce(t *testing.T, items []map[string]any, id, label string) {
	t.Helper()
	count := 0
	for _, item := range items {
		if item["id"] == id {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("%s: id %s appeared %d times, want 1", label, id, count)
	}
}

func mcphClaimDeliveredEvent(t *testing.T, consumerID, consumerKey, eventID string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		resp, data := call(t, http.MethodPost, "/api/v1/deliveries/claim", consumerKey, map[string]any{
			"consumer_id":  consumerID,
			"limit":        5,
			"wait_seconds": 1,
		}, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("claim deliveries for consumer %s: HTTP %d: %s", consumerID, resp.StatusCode, data)
		}
		items, _ := decode(t, data)["items"].([]any)
		if len(items) > 0 {
			if len(items) != 1 {
				t.Fatalf("consumer %s claimed %d deliveries, want 1: %s", consumerID, len(items), data)
			}
			item, ok := items[0].(map[string]any)
			if !ok {
				t.Fatalf("consumer %s claimed non-object delivery: %s", consumerID, data)
			}
			event, _ := item["event"].(map[string]any)
			if event == nil || event["id"] != eventID {
				t.Fatalf("consumer %s claimed unexpected event: %s", consumerID, data)
			}
			return item
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for consumer %s to receive event %s", consumerID, eventID)
		}
	}
}

func mcphAck(t *testing.T, consumerID, consumerKey, deliveryID, leaseToken string) {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/ack", consumerKey, map[string]any{
		"consumer_id": consumerID,
		"lease_token": leaseToken,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("ack delivery %s: HTTP %d: %s", deliveryID, resp.StatusCode, data)
	}
	if status, _ := decode(t, data)["status"].(string); status != "acknowledged" {
		t.Fatalf("ack delivery %s status = %q, want acknowledged: %s", deliveryID, status, data)
	}
}
