package integration

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/auth"
)

const mcpConnToolName = "manage_consumer_connection"

func mcpConnScopesWithout(exclude ...string) []string {
	skip := make(map[string]bool, len(exclude))
	for _, scope := range exclude {
		skip[scope] = true
	}
	out := make([]string, 0, len(auth.AdminManagementScopes))
	for _, scope := range auth.AdminManagementScopes {
		if !skip[scope] {
			out = append(out, scope)
		}
	}
	return out
}

func mcpConnRawCall(t *testing.T, token string, args map[string]any) (map[string]any, bool, string) {
	t.Helper()
	body := map[string]any{
		"jsonrpc": "2.0", "id": 9, "method": "tools/call",
		"params": map[string]any{"name": mcpConnToolName, "arguments": args},
	}
	resp, env, data := mcpTestRPCCall(t, token, body, map[string]string{"MCP-Protocol-Version": "2025-06-18"})
	if resp.StatusCode != http.StatusOK || env.Error != nil {
		t.Fatalf("MCP %s: HTTP %d rpc error %+v body %s", mcpConnToolName, resp.StatusCode, env.Error, data)
	}
	// MCP responses, including the one-time connection_url issuance result, must never be cached.
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("MCP %s Cache-Control = %q, want no-store", mcpConnToolName, cc)
	}
	var result struct {
		Content           []map[string]any `json:"content"`
		StructuredContent map[string]any   `json:"structuredContent"`
		IsError           bool             `json:"isError"`
	}
	if err := json.Unmarshal(env.Result, &result); err != nil {
		t.Fatalf("decode MCP %s result: %v: %s", mcpConnToolName, err, env.Result)
	}
	if result.StructuredContent == nil {
		t.Fatalf("MCP %s result missing structuredContent: %s", mcpConnToolName, data)
	}
	return result.StructuredContent, result.IsError, string(data)
}

func mcpConnOK(t *testing.T, token string, args map[string]any) (map[string]any, string) {
	t.Helper()
	out, isErr, raw := mcpConnRawCall(t, token, args)
	if isErr {
		t.Fatalf("MCP %s %v failed: %v", mcpConnToolName, args, out)
	}
	return out, raw
}

func mcpConnError(t *testing.T, token string, args map[string]any, wantCode string) (map[string]any, string) {
	t.Helper()
	out, isErr, raw := mcpConnRawCall(t, token, args)
	if !isErr {
		t.Fatalf("MCP %s %v succeeded, want %s: %v", mcpConnToolName, args, wantCode, out)
	}
	if code, _ := out["code"].(string); code != wantCode {
		t.Fatalf("MCP %s %v error code = %v, want %s: %v", mcpConnToolName, args, code, wantCode, out)
	}
	return out, raw
}

func mcpConnAssertKeys(t *testing.T, label string, obj map[string]any, want ...string) {
	t.Helper()
	got := make([]string, 0, len(obj))
	for key := range obj {
		got = append(got, key)
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("%s keys = %v, want exactly %v", label, got, want)
	}
}

// mcpConnAssertNoSecret scans both the structured object and the raw JSON-RPC response so a
// secret cannot hide in tool text content that clients also display.
func mcpConnAssertNoSecret(t *testing.T, label string, structured map[string]any, raw string, secrets ...string) {
	t.Helper()
	encoded, err := json.Marshal(structured)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		if strings.Contains(string(encoded), secret) || strings.Contains(raw, secret) {
			t.Fatalf("%s leaked a sensitive value", label)
		}
	}
	for _, key := range []string{"connection_url", "code", "token", "receiver_token", "lease_token"} {
		if _, exists := structured[key]; exists {
			t.Fatalf("%s must not expose field %q: %v", label, key, structured)
		}
	}
}

func mcpConnItems(t *testing.T, result map[string]any) []map[string]any {
	t.Helper()
	raw, ok := result["items"].([]any)
	if !ok {
		t.Fatalf("expected items array, got %v", result)
	}
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		obj, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("connection item is not an object: %v", item)
		}
		out = append(out, obj)
	}
	return out
}

func mcpConnFindItem(items []map[string]any, id string) (map[string]any, int) {
	for i, item := range items {
		if item["id"] == id {
			return item, i
		}
	}
	return nil, -1
}

func mcpConnParseTime(t *testing.T, label string, obj map[string]any, key string) time.Time {
	t.Helper()
	raw, ok := obj[key].(string)
	if !ok || raw == "" {
		t.Fatalf("%s missing timestamp %q: %v", label, key, obj)
	}
	parsed, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		t.Fatalf("%s timestamp %q = %q is not RFC3339: %v", label, key, raw, err)
	}
	return parsed
}

func mcpConnFragment(t *testing.T, connectionURL string) string {
	t.Helper()
	if !strings.HasPrefix(connectionURL, "https://events.test/connect#") {
		t.Fatalf("connection_url = %q, want https://events.test/connect#<code>", connectionURL)
	}
	u, err := url.Parse(connectionURL)
	if err != nil {
		t.Fatalf("parse connection_url: %v", err)
	}
	if u.Fragment == "" || u.RawQuery != "" || u.Path != "/connect" {
		t.Fatalf("connection_url = %q, want a fragment code and no query; parsed fragment %q query %q path %q", connectionURL, u.Fragment, u.RawQuery, u.Path)
	}
	return u.Fragment
}

func mcpConnRESTList(t *testing.T, consumerID string) ([]map[string]any, string) {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/consumers/"+consumerID+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST list connections: HTTP %d body %s", resp.StatusCode, data)
	}
	var list struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(data, &list); err != nil {
		t.Fatalf("decode REST connection list: %v: %s", err, data)
	}
	if list.Items == nil {
		t.Fatalf("REST connection list has null items: %s", data)
	}
	return list.Items, string(data)
}

func mcpConnRESTCreate(t *testing.T, consumerID string) (map[string]any, string) {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("REST create connection: HTTP %d body %s", resp.StatusCode, data)
	}
	return decode(t, data), string(data)
}

func mcpConnRESTRevoke(t *testing.T, consumerID, connectionID string) {
	t.Helper()
	resp, data := call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID+"/connections/"+connectionID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("REST revoke connection: HTTP %d body %s", resp.StatusCode, data)
	}
}

func mcpConnPair(t *testing.T, connectionURL string) map[string]any {
	t.Helper()
	code := mcpConnFragment(t, connectionURL)
	resp, data := call(t, http.MethodPost, "/api/v1/receiver/pair", "", map[string]any{"code": code}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("receiver pair: HTTP %d body %s", resp.StatusCode, data)
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("receiver pair Cache-Control = %q, want no-store", cc)
	}
	paired := decode(t, data)
	if paired["connection_id"] == nil || paired["consumer_id"] == nil {
		t.Fatalf("receiver pair response missing ids: %v", paired)
	}
	token, _ := paired["token"].(string)
	if token == "" {
		t.Fatalf("receiver pair response missing token: %v", paired)
	}
	return paired
}

// TestMCPConnectionsCatalog verifies the 18th tool is advertised with a strict schema and that
// only full administrators can discover or directly call it. Limited keys get no data and no
// side effect on create, list or revoke.
func TestMCPConnectionsCatalog(t *testing.T) {
	byName := mcpTestToolNames(mcpTestToolsList(t, adminToken))
	tool, ok := byName[mcpConnToolName]
	if !ok {
		t.Fatalf("admin tools/list missing %s (got %d tools): %v", mcpConnToolName, len(byName), byName)
	}
	desc, _ := tool["description"].(string)
	if strings.TrimSpace(desc) == "" || !strings.Contains(strings.ToLower(desc), "administrator") {
		t.Fatalf("%s description must state the administrator requirement: %q", mcpConnToolName, desc)
	}
	ann, _ := tool["annotations"].(map[string]any)
	if readOnly, ok := ann["readOnlyHint"].(bool); !ok || readOnly {
		t.Fatalf("%s readOnlyHint = %v, want false", mcpConnToolName, ann["readOnlyHint"])
	}
	schema, _ := tool["inputSchema"].(map[string]any)
	if schema["type"] != "object" {
		t.Fatalf("%s inputSchema type = %v", mcpConnToolName, schema["type"])
	}
	if ap, ok := schema["additionalProperties"].(bool); !ok || ap {
		t.Fatalf("%s inputSchema additionalProperties = %v, want false", mcpConnToolName, schema["additionalProperties"])
	}
	props, _ := schema["properties"].(map[string]any)
	propNames := make([]string, 0, len(props))
	for name := range props {
		propNames = append(propNames, name)
	}
	slices.Sort(propNames)
	if !slices.Equal(propNames, []string{"action", "connection_id", "consumer_id"}) {
		t.Fatalf("%s properties = %v, want [action connection_id consumer_id]", mcpConnToolName, propNames)
	}
	actionProp, _ := props["action"].(map[string]any)
	enumRaw, _ := actionProp["enum"].([]any)
	enum := make([]string, 0, len(enumRaw))
	for _, raw := range enumRaw {
		value, _ := raw.(string)
		enum = append(enum, value)
	}
	slices.Sort(enum)
	if !slices.Equal(enum, []string{"create", "list", "revoke"}) {
		t.Fatalf("%s action enum = %v, want create/list/revoke", mcpConnToolName, enum)
	}
	requiredRaw, _ := schema["required"].([]any)
	required := make([]string, 0, len(requiredRaw))
	for _, raw := range requiredRaw {
		value, _ := raw.(string)
		required = append(required, value)
	}
	slices.Sort(required)
	if !slices.Equal(required, []string{"action", "consumer_id"}) {
		t.Fatalf("%s required = %v, want [action consumer_id]", mcpConnToolName, required)
	}

	suffix := uuid.NewString()[:8]
	consumerID := createConsumerResource(t, "mcp-conn-catalog-"+suffix)
	unknownID := uuid.NewString()

	// A key holding every management scope is a full administrator for MCP and can list.
	_, fullKey := issueAPIKey(t, "mcp-conn-full-"+suffix, auth.AdminManagementScopes...)
	fullTools := mcpTestToolNames(mcpTestToolsList(t, fullKey))
	if _, ok := fullTools[mcpConnToolName]; !ok {
		t.Fatalf("full management key must discover %s", mcpConnToolName)
	}
	initial, _ := mcpConnOK(t, fullKey, map[string]any{"action": "list", "consumer_id": consumerID})
	if items := mcpConnItems(t, initial); len(items) != 0 {
		t.Fatalf("new consumer connection list = %v, want empty items", items)
	}

	// Each limited key lacks at least one required dimension: admin scopes, consumers:read, or consumers:write.
	limited := []struct {
		name   string
		scopes []string
	}{
		{"consumer-read-only", []string{"consumers:read"}},
		{"consumer-write-only", []string{"consumers:write"}},
		{"consumer-read-write", []string{"consumers:read", "consumers:write"}},
		{"admin-without-consumers-write", mcpConnScopesWithout("consumers:write")},
		{"admin-without-consumers-read", mcpConnScopesWithout("consumers:read")},
		{"admin-without-keys-manage", mcpConnScopesWithout("keys:manage")},
	}
	limitedKeys := make([]string, 0, len(limited))
	for _, tc := range limited {
		_, key := issueAPIKey(t, "mcp-conn-"+tc.name+"-"+suffix, tc.scopes...)
		limitedKeys = append(limitedKeys, key)
		if got := mcpTestToolNames(mcpTestToolsList(t, key)); got[mcpConnToolName] != nil {
			t.Fatalf("%s key must not discover %s", tc.name, mcpConnToolName)
		}
		for _, action := range []string{"list", "create"} {
			mcpConnError(t, key, map[string]any{"action": action, "consumer_id": consumerID}, "forbidden")
		}
	}
	if items, raw := mcpConnRESTList(t, consumerID); len(items) != 0 || strings.Contains(raw, "/connect#") {
		t.Fatalf("forbidden create calls left a connection behind: %s", raw)
	}

	// A connection issued by the full administrator cannot be listed or revoked by limited keys.
	issued, _ := mcpConnOK(t, fullKey, map[string]any{"action": "create", "consumer_id": consumerID})
	connectionID, _ := issued["id"].(string)
	if connectionID == "" {
		t.Fatalf("create result missing id: %v", issued)
	}
	for i, key := range limitedKeys {
		mcpConnError(t, key, map[string]any{"action": "list", "consumer_id": consumerID}, "forbidden")
		mcpConnError(t, key, map[string]any{"action": "revoke", "consumer_id": consumerID, "connection_id": connectionID}, "forbidden")
		if i == 0 {
			// Ensure the forbidden list call did not return connection metadata.
			out, _, _ := mcpConnRawCall(t, key, map[string]any{"action": "list", "consumer_id": consumerID})
			if strings.Contains(mcpConnMustJSON(t, out), connectionID) || strings.Contains(mcpConnMustJSON(t, out), "items") {
				t.Fatalf("forbidden list call leaked connection data: %v", out)
			}
		}
	}
	after, rawAfter := mcpConnOK(t, fullKey, map[string]any{"action": "list", "consumer_id": consumerID})
	items := mcpConnItems(t, after)
	if len(items) != 1 || items[0]["id"] != connectionID || items[0]["status"] != "pending" {
		t.Fatalf("connection changed after forbidden calls: %s", rawAfter)
	}

	// Validation: unknown consumer, cross-consumer or unknown connection, missing or extra fields.
	mcpConnError(t, fullKey, map[string]any{"action": "list", "consumer_id": unknownID}, "not_found")
	mcpConnError(t, fullKey, map[string]any{"action": "create", "consumer_id": unknownID}, "not_found")
	mcpConnError(t, fullKey, map[string]any{"action": "revoke", "consumer_id": consumerID, "connection_id": unknownID}, "not_found")
	otherConsumer := createConsumerResource(t, "mcp-conn-catalog-other-"+suffix)
	mcpConnError(t, fullKey, map[string]any{"action": "revoke", "consumer_id": otherConsumer, "connection_id": connectionID}, "not_found")
	mcpConnError(t, fullKey, map[string]any{"action": "revoke", "consumer_id": consumerID}, "invalid_request")
	mcpConnError(t, fullKey, map[string]any{"action": "list", "consumer_id": consumerID, "connection_id": connectionID}, "invalid_request")
	mcpConnError(t, fullKey, map[string]any{"action": "create", "consumer_id": consumerID, "connection_id": connectionID}, "invalid_request")
	mcpConnError(t, fullKey, map[string]any{"action": "delete", "consumer_id": consumerID}, "invalid_request")
	mcpConnError(t, fullKey, map[string]any{"action": "list", "consumer_id": "not-a-uuid"}, "invalid_request")
	mcpConnError(t, fullKey, map[string]any{"action": "list", "consumer_id": consumerID, "unexpected": true}, "invalid_request")
}

func mcpConnMustJSON(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// TestMCPConnectionsLifecycle covers issue -> metadata-only repeated list -> cross-consumer
// revoke refusal -> revoke -> pair status transition, and asserts that the one-time code and
// the long-lived receiver token never appear in list or revoke results.
func TestMCPConnectionsLifecycle(t *testing.T) {
	suffix := uuid.NewString()[:8]
	consumerA := createConsumerResource(t, "mcp-conn-life-a-"+suffix)
	consumerB := createConsumerResource(t, "mcp-conn-life-b-"+suffix)
	before := time.Now()
	issued, createRaw := mcpConnOK(t, adminToken, map[string]any{"action": "create", "consumer_id": consumerA})
	mcpConnAssertKeys(t, "create result", issued, "id", "consumer_id", "connection_url", "expires_at")
	connectionID, _ := issued["id"].(string)
	if _, err := uuid.Parse(connectionID); err != nil {
		t.Fatalf("create result id %q is not a UUID: %v", connectionID, err)
	}
	if issued["consumer_id"] != consumerA {
		t.Fatalf("create result consumer_id = %v, want %s", issued["consumer_id"], consumerA)
	}
	connectionURL, _ := issued["connection_url"].(string)
	code := mcpConnFragment(t, connectionURL)
	if contains := strings.Contains(createRaw, `"token"`); contains {
		t.Fatalf("create result must not contain a receiver token field: %s", createRaw)
	}
	expiresAt := mcpConnParseTime(t, "create result", issued, "expires_at")
	if ttl := expiresAt.Sub(before); ttl < 8*time.Minute || ttl > 12*time.Minute {
		t.Fatalf("create expires_at is %v from now, want about 10 minutes", ttl)
	}

	// Repeated list returns metadata only and never the issue URL, code or any token.
	var listed map[string]any
	for i := 0; i < 3; i++ {
		var raw string
		listed, raw = mcpConnOK(t, adminToken, map[string]any{"action": "list", "consumer_id": consumerA})
		mcpConnAssertKeys(t, "list result", listed, "items")
		items := mcpConnItems(t, listed)
		if len(items) != 1 {
			t.Fatalf("list call %d returned %d items, want 1: %s", i, len(items), raw)
		}
		item := items[0]
		mcpConnAssertKeys(t, "pending item", item, "id", "consumer_id", "status", "created_at", "expires_at", "paired_at", "revoked_at")
		if item["paired_at"] != nil || item["revoked_at"] != nil {
			t.Fatalf("pending item must report null paired_at and revoked_at: %v", item)
		}
		if item["id"] != connectionID || item["consumer_id"] != consumerA || item["status"] != "pending" {
			t.Fatalf("pending item = %v, want id %s consumer %s pending", item, connectionID, consumerA)
		}
		createdAt := mcpConnParseTime(t, "pending item", item, "created_at")
		if createdAt.After(time.Now().Add(time.Second)) {
			t.Fatalf("created_at %v is in the future", createdAt)
		}
		if itemExpires := mcpConnParseTime(t, "pending item", item, "expires_at"); absDuration(itemExpires.Sub(expiresAt)) > time.Millisecond {
			t.Fatalf("list expires_at = %v, want create expires_at %v within storage precision", itemExpires, expiresAt)
		}
		mcpConnAssertNoSecret(t, "list result", listed, raw, code, connectionURL)
	}

	// Another consumer sees none of consumer A's connections.
	otherList, otherRaw := mcpConnOK(t, adminToken, map[string]any{"action": "list", "consumer_id": consumerB})
	if items := mcpConnItems(t, otherList); len(items) != 0 {
		t.Fatalf("consumer B list leaked consumer A connections: %s", otherRaw)
	}
	if items, restRaw := mcpConnRESTList(t, consumerA); len(items) != 1 || strings.Contains(restRaw, code) {
		t.Fatalf("repeated list changed REST state or leaked the code: %s", restRaw)
	}

	// Cross-consumer revoke fails and leaves the connection usable/pending.
	_, crossRaw := mcpConnError(t, adminToken, map[string]any{"action": "revoke", "consumer_id": consumerB, "connection_id": connectionID}, "not_found")
	mcpConnAssertNoSecret(t, "cross-consumer revoke error", map[string]any{}, crossRaw, code, connectionURL)
	stillPending, pendingRaw := mcpConnOK(t, adminToken, map[string]any{"action": "list", "consumer_id": consumerA})
	if item, _ := mcpConnFindItem(mcpConnItems(t, stillPending), connectionID); item == nil || item["status"] != "pending" {
		t.Fatalf("cross-consumer revoke changed the connection: %s", pendingRaw)
	}

	// Revoke succeeds, is idempotent and never echoes the code or URL.
	for attempt := 0; attempt < 2; attempt++ {
		revoked, revokeRaw := mcpConnOK(t, adminToken, map[string]any{"action": "revoke", "consumer_id": consumerA, "connection_id": connectionID})
		mcpConnAssertKeys(t, "revoke result", revoked, "revoked", "connection_id")
		if revoked["revoked"] != true || revoked["connection_id"] != connectionID {
			t.Fatalf("revoke attempt %d result = %v, want {revoked:true, connection_id:%s}", attempt, revoked, connectionID)
		}
		mcpConnAssertNoSecret(t, "revoke result", revoked, revokeRaw, code, connectionURL)
	}
	revokedList, revokedRaw := mcpConnOK(t, adminToken, map[string]any{"action": "list", "consumer_id": consumerA})
	revokedItems := mcpConnItems(t, revokedList)
	if len(revokedItems) != 1 {
		t.Fatalf("revoked list returned %d items, want 1: %s", len(revokedItems), revokedRaw)
	}
	revokedItem := revokedItems[0]
	mcpConnAssertKeys(t, "revoked item", revokedItem, "id", "consumer_id", "status", "created_at", "expires_at", "paired_at", "revoked_at")
	if revokedItem["status"] != "revoked" || revokedItem["paired_at"] != nil {
		t.Fatalf("revoked item status/paired_at = %v, want revoked with null paired_at", revokedItem)
	}
	mcpConnParseTime(t, "revoked item", revokedItem, "revoked_at")
	mcpConnAssertNoSecret(t, "revoked list", revokedList, revokedRaw, code, connectionURL)

	// A second link for the same consumer starts pending next to the revoked one; pairing it
	// makes the listed status active with paired_at while the receiver token stays out of MCP.
	second, _ := mcpConnOK(t, adminToken, map[string]any{"action": "create", "consumer_id": consumerA})
	secondID, _ := second["id"].(string)
	secondURL, _ := second["connection_url"].(string)
	secondCode := mcpConnFragment(t, secondURL)
	if secondID == "" || secondID == connectionID {
		t.Fatalf("second create id = %q, want a new connection id", secondID)
	}
	paired := mcpConnPair(t, secondURL)
	if paired["connection_id"] != secondID || paired["consumer_id"] != consumerA {
		t.Fatalf("pair response = %v, want connection %s consumer %s", paired, secondID, consumerA)
	}
	receiverToken, _ := paired["token"].(string)
	activeList, activeRaw := mcpConnOK(t, adminToken, map[string]any{"action": "list", "consumer_id": consumerA})
	activeItems := mcpConnItems(t, activeList)
	if len(activeItems) != 2 {
		t.Fatalf("list after second create and pair returned %d items, want 2: %s", len(activeItems), activeRaw)
	}
	oldItem, _ := mcpConnFindItem(activeItems, connectionID)
	newItem, _ := mcpConnFindItem(activeItems, secondID)
	if oldItem == nil || oldItem["status"] != "revoked" {
		t.Fatalf("old connection = %v, want revoked", oldItem)
	}
	if newItem == nil {
		t.Fatalf("second connection %s missing from list: %s", secondID, activeRaw)
	}
	mcpConnAssertKeys(t, "active item", newItem, "id", "consumer_id", "status", "created_at", "expires_at", "paired_at", "revoked_at")
	if newItem["status"] != "active" || newItem["revoked_at"] != nil {
		t.Fatalf("paired connection status/revoked_at = %v, want active with null revoked_at", newItem)
	}
	mcpConnParseTime(t, "active item", newItem, "paired_at")
	mcpConnAssertNoSecret(t, "active list", activeList, activeRaw, secondCode, secondURL, receiverToken)
	mcpConnAssertNoSecret(t, "active list raw", map[string]any{}, activeRaw, secondCode, receiverToken)
}

// TestMCPConnectionsRESTParity compares the MCP results with the management REST API in both
// directions: REST sees MCP-issued connections and MCP sees REST-issued and REST-revoked ones.
func TestMCPConnectionsRESTParity(t *testing.T) {
	suffix := uuid.NewString()[:8]
	consumerA := createConsumerResource(t, "mcp-conn-parity-a-"+suffix)
	consumerB := createConsumerResource(t, "mcp-conn-parity-b-"+suffix)

	restIssued, restRaw := mcpConnRESTCreate(t, consumerA)
	if strings.Contains(restRaw, `"token"`) {
		t.Fatalf("REST create must not return a receiver token: %s", restRaw)
	}
	restKeys := []string{"id", "consumer_id", "connection_url", "expires_at"}
	mcpConnAssertKeys(t, "REST create result", restIssued, restKeys...)
	restID, _ := restIssued["id"].(string)
	if restIssued["consumer_id"] != consumerA {
		t.Fatalf("REST create consumer_id = %v, want %s", restIssued["consumer_id"], consumerA)
	}
	restCode := mcpConnFragment(t, mcpConnMustString(t, restIssued["connection_url"]))
	restExpires := mcpConnParseTime(t, "REST create result", restIssued, "expires_at")

	restItems, restListRaw := mcpConnRESTList(t, consumerA)
	if len(restItems) != 1 {
		t.Fatalf("REST list returned %d items, want 1: %s", len(restItems), restListRaw)
	}
	if strings.Contains(restListRaw, restCode) || strings.Contains(restListRaw, "/connect#") || strings.Contains(restListRaw, `"connection_url"`) {
		t.Fatalf("REST list leaked the issue URL or code: %s", restListRaw)
	}
	mcpListed, mcpListRaw := mcpConnOK(t, adminToken, map[string]any{"action": "list", "consumer_id": consumerA})
	mcpItems := mcpConnItems(t, mcpListed)
	if len(mcpItems) != 1 {
		t.Fatalf("MCP list returned %d items, want 1: %s", len(mcpItems), mcpListRaw)
	}
	assertSameConnection := func(label string, restItem, mcpItem map[string]any) {
		t.Helper()
		if len(restItem) != len(mcpItem) {
			t.Fatalf("%s key count mismatch: REST %v vs MCP %v", label, restItem, mcpItem)
		}
		for key := range restItem {
			if _, ok := mcpItem[key]; !ok {
				t.Fatalf("%s missing REST field %q: %v", label, key, mcpItem)
			}
		}
		for _, key := range []string{"id", "consumer_id", "status"} {
			if restItem[key] != mcpItem[key] {
				t.Fatalf("%s %s mismatch: REST %v vs MCP %v", label, key, restItem[key], mcpItem[key])
			}
		}
		for _, key := range []string{"created_at", "expires_at"} {
			restTime := mcpConnParseTime(t, "REST "+label, restItem, key)
			mcpTime := mcpConnParseTime(t, "MCP "+label, mcpItem, key)
			if !restTime.Equal(mcpTime) {
				t.Fatalf("%s %s mismatch: REST %v vs MCP %v", label, key, restTime, mcpTime)
			}
		}
		for _, key := range []string{"paired_at", "revoked_at"} {
			restValue, restOK := restItem[key]
			mcpValue, mcpOK := mcpItem[key]
			if !restOK || !mcpOK {
				t.Fatalf("%s missing optional field %q: REST %v vs MCP %v", label, key, restItem, mcpItem)
			}
			if (restValue == nil) != (mcpValue == nil) {
				t.Fatalf("%s %s nullness mismatch: REST %v vs MCP %v", label, key, restValue, mcpValue)
			}
			if restValue != nil {
				restTime := mcpConnParseTime(t, "REST "+label, restItem, key)
				mcpTime := mcpConnParseTime(t, "MCP "+label, mcpItem, key)
				if !restTime.Equal(mcpTime) {
					t.Fatalf("%s %s mismatch: REST %v vs MCP %v", label, key, restTime, mcpTime)
				}
			}
		}
	}
	assertSameConnection("REST-created connection", restItems[0], mcpItems[0])
	if diff := mcpConnParseTime(t, "MCP REST-created", mcpItems[0], "expires_at").Sub(restExpires); absDuration(diff) > time.Millisecond {
		t.Fatalf("MCP expires_at differs from REST create expires_at %v by %v", restExpires, diff)
	}
	mcpConnAssertNoSecret(t, "MCP list of REST connection", mcpListed, mcpListRaw, restCode, mcpConnMustString(t, restIssued["connection_url"]))

	// MCP create for consumer B is visible over REST with the same metadata.
	mcpIssued, _ := mcpConnOK(t, adminToken, map[string]any{"action": "create", "consumer_id": consumerB})
	mcpID := mcpConnMustString(t, mcpIssued["id"])
	restBItems, restBRaw := mcpConnRESTList(t, consumerB)
	if len(restBItems) != 1 {
		t.Fatalf("REST list B returned %d items, want 1: %s", len(restBItems), restBRaw)
	}
	if restBItems[0]["id"] != mcpID || restBItems[0]["status"] != "pending" || restBItems[0]["consumer_id"] != consumerB {
		t.Fatalf("REST list B item = %v, want pending MCP connection %s", restBItems[0], mcpID)
	}
	if strings.Contains(restBRaw, mcpConnFragment(t, mcpConnMustString(t, mcpIssued["connection_url"]))) {
		t.Fatalf("REST list B leaked the MCP-issued code: %s", restBRaw)
	}

	// Cross-entry revoke: REST revokes the MCP-issued connection, MCP revokes the REST-issued one.
	mcpConnRESTRevoke(t, consumerB, mcpID)
	revokedB, revokedBRaw := mcpConnOK(t, adminToken, map[string]any{"action": "list", "consumer_id": consumerB})
	revokedBItems := mcpConnItems(t, revokedB)
	if len(revokedBItems) != 1 || revokedBItems[0]["status"] != "revoked" {
		t.Fatalf("MCP list after REST revoke = %s, want one revoked item", revokedBRaw)
	}
	mcpConnParseTime(t, "MCP revoked by REST", revokedBItems[0], "revoked_at")
	revoked, revokeRaw := mcpConnOK(t, adminToken, map[string]any{"action": "revoke", "consumer_id": consumerA, "connection_id": restID})
	mcpConnAssertKeys(t, "MCP revoke of REST connection", revoked, "revoked", "connection_id")
	if revoked["revoked"] != true || revoked["connection_id"] != restID {
		t.Fatalf("MCP revoke result = %v, want revoked %s", revoked, restID)
	}
	mcpConnAssertNoSecret(t, "MCP revoke raw", revoked, revokeRaw, restCode)
	restAfterItems, restAfterRaw := mcpConnRESTList(t, consumerA)
	if len(restAfterItems) != 1 || restAfterItems[0]["status"] != "revoked" {
		t.Fatalf("REST list after MCP revoke = %s, want one revoked item", restAfterRaw)
	}
	mcpConnParseTime(t, "REST revoked by MCP", restAfterItems[0], "revoked_at")
	if strings.Contains(restAfterRaw, restCode) || strings.Contains(restAfterRaw, "/connect#") {
		t.Fatalf("REST list after MCP revoke leaked the code: %s", restAfterRaw)
	}

	// A key with consumers:write alone cannot issue over the management REST route either.
	_, writeOnlyKey := issueAPIKey(t, "mcp-conn-parity-write-"+suffix, "consumers:write")
	resp, data := call(t, http.MethodPost, "/api/v1/consumers/"+consumerA+"/connections", writeOnlyKey, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumers:write-only REST create = HTTP %d body %s, want 403", resp.StatusCode, data)
	}
}

func mcpConnMustString(t *testing.T, value any) string {
	t.Helper()
	text, ok := value.(string)
	if !ok || text == "" {
		t.Fatalf("expected non-empty string, got %v", value)
	}
	return text
}

func absDuration(d time.Duration) time.Duration {
	if d < 0 {
		return -d
	}
	return d
}
