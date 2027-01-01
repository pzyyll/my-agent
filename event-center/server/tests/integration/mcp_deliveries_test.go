package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func mcpDeliveryCallOK(t *testing.T, token, tool string, args any) map[string]any {
	t.Helper()
	result, isError := callMCP(t, token, tool, args)
	if isError {
		t.Fatalf("MCP %s returned error: %v", tool, result)
	}
	if result == nil {
		t.Fatalf("MCP %s returned nil structured content", tool)
	}
	return result
}

func mcpDeliveryItems(t *testing.T, result map[string]any) []map[string]any {
	t.Helper()
	raw, ok := result["items"].([]any)
	if !ok {
		t.Fatalf("items must be an array: %v", result)
	}
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		obj, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("delivery item is not an object: %v", item)
		}
		out = append(out, obj)
	}
	return out
}

func mcpDeliveryHasKey(value any, key string) bool {
	switch v := value.(type) {
	case map[string]any:
		for k, child := range v {
			if k == key || mcpDeliveryHasKey(child, key) {
				return true
			}
		}
	case []any:
		for _, child := range v {
			if mcpDeliveryHasKey(child, key) {
				return true
			}
		}
	}
	return false
}

func mcpDeliveryAssertSafe(t *testing.T, value map[string]any) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal delivery result: %v", err)
	}
	for _, forbidden := range []string{"lease_token", "lease_credentials", "webhook_secret", "authorization", "raw_body", "last_error"} {
		if strings.Contains(strings.ToLower(string(raw)), forbidden) {
			t.Fatalf("delivery result leaked %q: %s", forbidden, raw)
		}
	}
	allowed := map[string]bool{
		"id": true, "subscription_id": true, "consumer_id": true, "event_id": true,
		"status": true, "attempt_count": true, "max_attempts": true, "next_attempt_at": true,
		"lease_expires_at": true, "acked_at": true,
		"created_at": true, "updated_at": true,
	}
	for key := range value {
		if !allowed[key] {
			t.Fatalf("delivery result has unexpected field %q: %v", key, value)
		}
	}
}

func mcpDeliveryAssertNoString(t *testing.T, value any, needle, context string) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("%s: marshal %v: %v", context, value, err)
	}
	if needle != "" && strings.Contains(string(raw), needle) {
		t.Fatalf("%s leaked %q: %s", context, needle, raw)
	}
}

// mcpDeliveryRESTComparable removes last_error from REST delivery objects because MCP never
// exposes raw consumer-supplied error text.
func mcpDeliveryRESTComparable(list map[string]any) map[string]any {
	rawItems, _ := list["items"].([]any)
	for _, raw := range rawItems {
		if item, ok := raw.(map[string]any); ok {
			delete(item, "last_error")
		}
	}
	return list
}

func mcpDeliveryRESTComparableObject(delivery map[string]any) map[string]any {
	clone := make(map[string]any, len(delivery))
	for k, v := range delivery {
		if k != "last_error" {
			clone[k] = v
		}
	}
	return clone
}

func TestMCPDeliveries(t *testing.T) {
	suffix := uuid.NewString()[:8]
	srcID, srcUUID := grSource(t, "mcp-deliveries")
	consumerID, consumeKey := createConsumer(t, "mcp-deliveries-consumer-"+suffix)
	subID := grSub(t, consumerID, srcID, map[string]any{
		"filter": map[string]any{"types": []string{"github.pull_request.*"}},
	})

	eventIDs := make([]string, 3)
	for i := range eventIDs {
		eventIDs[i] = ghInsertEvent(t, testApp.Pool(), srcUUID,
			fmt.Sprintf("mcp-deliveries-%s-%d", suffix, i), "github.pull_request.opened",
			map[string]any{"actor": "alice", "repository": "acme/mcp-deliveries-" + suffix}).String()
	}
	// A stored event that does not match the subscription filter creates no delivery row.
	mismatchEventID := ghInsertEvent(t, testApp.Pool(), srcUUID, "mcp-deliveries-miss-"+suffix,
		"github.issue.opened", map[string]any{"actor": "alice"}).String()

	// Baseline MCP listing matches REST paging output and exposes only safe delivery fields.
	mcpList := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "limit": 100,
	})
	resp, data := call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID+"&limit=100", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST list deliveries: HTTP %d: %s", resp.StatusCode, data)
	}
	restList := decode(t, data)
	if !reflect.DeepEqual(mcpDeliveryRESTComparable(restList), mcpList) {
		t.Fatalf("REST and MCP delivery pages differ (excluding MCP-hidden last_error):\nREST=%v\nMCP=%v", restList, mcpList)
	}
	items := mcpDeliveryItems(t, mcpList)
	if len(items) != 3 {
		t.Fatalf("deliveries for subscription = %d, want 3: %v", len(items), items)
	}
	if mcpDeliveryHasKey(mcpList, "lease_token") {
		t.Fatalf("list_deliveries leaked lease_token: %v", mcpList)
	}
	deliveryByEvent := map[string]map[string]any{}
	for _, item := range items {
		mcpDeliveryAssertSafe(t, item)
		if item["subscription_id"] != subID || item["consumer_id"] != consumerID {
			t.Fatalf("delivery references mismatch: %v", item)
		}
		if item["status"] != "pending" || item["acked_at"] != nil {
			t.Fatalf("new delivery status = %v acked_at=%v, want pending/nil", item["status"], item["acked_at"])
		}
		deliveryByEvent[item["event_id"].(string)] = item
	}
	for _, eventID := range eventIDs {
		if deliveryByEvent[eventID] == nil {
			t.Fatalf("missing delivery for event %s: %v", eventID, items)
		}
	}

	// Event filter returns one delivery and matches the REST filter result.
	single := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "event_id": eventIDs[0],
	})
	singleItems := mcpDeliveryItems(t, single)
	if len(singleItems) != 1 || singleItems[0]["event_id"] != eventIDs[0] {
		t.Fatalf("event-filtered deliveries = %v, want only %s", singleItems, eventIDs[0])
	}
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID+"&event_id="+eventIDs[0], adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || !reflect.DeepEqual(mcpDeliveryRESTComparable(decode(t, data)), single) {
		t.Fatalf("REST and MCP event-filtered deliveries differ: REST(%d)=%s MCP=%v", resp.StatusCode, data, single)
	}

	// Diagnostics: missing receipt, filter miss, and delivered-but-unacknowledged are distinguishable.
	missList := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "event_id": mismatchEventID,
	})
	if got := mcpDeliveryItems(t, missList); len(got) != 0 {
		t.Fatalf("filter-missed event produced deliveries: %v", got)
	}
	mcpDeliveryCallOK(t, adminToken, "get_event", map[string]any{"event_id": mismatchEventID})
	unknownEventID := uuid.NewString()
	unknownList := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "event_id": unknownEventID,
	})
	if got := mcpDeliveryItems(t, unknownList); len(got) != 0 {
		t.Fatalf("unknown event produced deliveries: %v", got)
	}
	unknownGet, isErr := callMCP(t, adminToken, "get_event", map[string]any{"event_id": unknownEventID})
	if !isErr || unknownGet["code"] != "not_found" {
		t.Fatalf("unknown event get_event = %v isError=%v, want not_found", unknownGet, isErr)
	}

	// Pagination with limit=1 walks all three deliveries without duplicates or gaps.
	var pagedIDs []string
	cursor := ""
	for page := 0; page < 10; page++ {
		args := map[string]any{"subscription_id": subID, "limit": 1}
		if cursor != "" {
			args["cursor"] = cursor
		}
		pageResult := mcpDeliveryCallOK(t, adminToken, "list_deliveries", args)
		pageItems := mcpDeliveryItems(t, pageResult)
		if len(pageItems) != 1 {
			t.Fatalf("page %d returned %d items, want 1: %v", page, len(pageItems), pageItems)
		}
		pagedIDs = append(pagedIDs, pageItems[0]["id"].(string))
		next, _ := pageResult["next_cursor"].(string)
		if next == "" {
			break
		}
		cursor = next
	}
	if len(pagedIDs) != 3 {
		t.Fatalf("paginated delivery count = %d, want 3: %v", len(pagedIDs), pagedIDs)
	}
	seen := map[string]bool{}
	for _, id := range pagedIDs {
		if seen[id] {
			t.Fatalf("pagination returned duplicate delivery %s", id)
		}
		seen[id] = true
	}
	for _, item := range items {
		if !seen[item["id"].(string)] {
			t.Fatalf("pagination missed delivery %s (got %v)", item["id"], pagedIDs)
		}
	}

	// Status transitions: claimed delivery is leased, then acknowledged; filters reflect each state.
	resp, data = ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/claim", consumeKey, map[string]any{
		"consumer_id": consumerID, "limit": 1, "wait_seconds": 0,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("claim one delivery: HTTP %d: %s", resp.StatusCode, data)
	}
	claimedRaw, _ := decode(t, data)["items"].([]any)
	if len(claimedRaw) != 1 {
		t.Fatalf("claimed deliveries = %v, want 1", claimedRaw)
	}
	claimed := claimedRaw[0].(map[string]any)
	claimedID := claimed["delivery_id"].(string)
	claimedEventID := claimed["event"].(map[string]any)["id"].(string)
	if deliveryByEvent[claimedEventID] == nil || deliveryByEvent[claimedEventID]["id"] != claimedID {
		t.Fatalf("claimed delivery %s / event %s not in listed deliveries: %v", claimedID, claimedEventID, items)
	}
	leased := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "status": "leased", "event_id": claimedEventID,
	})
	leasedItems := mcpDeliveryItems(t, leased)
	if len(leasedItems) != 1 || leasedItems[0]["id"] != claimedID || leasedItems[0]["status"] != "leased" {
		t.Fatalf("leased deliveries = %v, want %s", leasedItems, claimedID)
	}
	pending := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "status": "pending",
	})
	if got := mcpDeliveryItems(t, pending); len(got) != 2 {
		t.Fatalf("pending deliveries after claim = %d, want 2: %v", len(got), got)
	}
	ackedBefore := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "status": "acknowledged",
	})
	if got := mcpDeliveryItems(t, ackedBefore); len(got) != 0 {
		t.Fatalf("acknowledged deliveries before ack = %v, want none", got)
	}
	grAck(t, consumerID, consumeKey, claimedID, claimed)
	acked := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": subID, "status": "acknowledged", "event_id": claimedEventID,
	})
	ackedItems := mcpDeliveryItems(t, acked)
	if len(ackedItems) != 1 || ackedItems[0]["id"] != claimedID || ackedItems[0]["status"] != "acknowledged" || ackedItems[0]["acked_at"] == nil {
		t.Fatalf("acknowledged deliveries = %v, want %s with acked_at", ackedItems, claimedID)
	}

	// Missing events:read is rejected; read scope is sufficient; revoked/unknown credentials fail auth.
	_, noReadKey := issueAPIKey(t, "mcp-deliveries-subread-"+suffix, "subscriptions:read")
	denied, deniedErr := callMCP(t, noReadKey, "list_deliveries", map[string]any{"subscription_id": subID})
	if !deniedErr || denied["code"] != "forbidden" {
		t.Fatalf("list_deliveries without events:read = %v isError=%v, want forbidden", denied, deniedErr)
	}
	_, eventsReadKey := issueAPIKey(t, "mcp-deliveries-read-"+suffix, "events:read")
	allowed := mcpDeliveryCallOK(t, eventsReadKey, "list_deliveries", map[string]any{"subscription_id": subID})
	if got := mcpDeliveryItems(t, allowed); len(got) != 3 {
		t.Fatalf("events:read list_deliveries returned %d items, want 3", len(got))
	}
	unauth, unauthErr := callMCP(t, "ec_not_a_valid_key", "list_deliveries", map[string]any{"subscription_id": subID})
	if !unauthErr || unauth["code"] != "unauthorized" {
		t.Fatalf("list_deliveries with invalid key = %v isError=%v, want unauthorized", unauth, unauthErr)
	}

	// Argument validation: required id, UUID syntax, status enum, pagination bounds and unknown fields.
	invalidCases := []struct {
		name string
		args map[string]any
	}{
		{"missing subscription_id", map[string]any{}},
		{"invalid subscription_id", map[string]any{"subscription_id": "not-a-uuid"}},
		{"invalid event_id", map[string]any{"subscription_id": subID, "event_id": "not-a-uuid"}},
		{"invalid status", map[string]any{"subscription_id": subID, "status": "bogus"}},
		{"zero limit", map[string]any{"subscription_id": subID, "limit": 0}},
		{"oversized limit", map[string]any{"subscription_id": subID, "limit": 101}},
		{"invalid cursor", map[string]any{"subscription_id": subID, "cursor": "not-a-cursor"}},
		{"unknown field", map[string]any{"subscription_id": subID, "extra": true}},
	}
	for _, tc := range invalidCases {
		result, isErr := callMCP(t, adminToken, "list_deliveries", tc.args)
		if !isErr || result["code"] != "invalid_request" {
			t.Fatalf("list_deliveries %s = %v isError=%v, want invalid_request", tc.name, result, isErr)
		}
	}

	// A successful listing response is also a valid shared-catalog object with no secret fields.
	if mcpDeliveryHasKey(mcpList, "webhook_secret") || mcpDeliveryHasKey(mcpList, "lease_token") {
		t.Fatalf("list_deliveries exposed sensitive fields: %v", mcpList)
	}

	// Raw consumer-supplied NACK text is stored in REST last_error but must never appear in MCP output.
	leakSuffix := uuid.NewString()[:8]
	canary := "sensitive-consumer-error-" + leakSuffix + "-do-not-expose"
	leakConsumer, leakKey := createConsumer(t, "mcp-deliveries-leak-"+leakSuffix)
	leakSub := grSub(t, leakConsumer, srcID, map[string]any{
		"filter": map[string]any{"types": []string{"github.pull_request.*"}},
	})
	leakEvent := ghInsertEvent(t, testApp.Pool(), srcUUID, "mcp-deliveries-leak-ev-"+leakSuffix,
		"github.pull_request.opened", map[string]any{"actor": "alice"}).String()
	resp, data = ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/claim", leakKey, map[string]any{
		"consumer_id": leakConsumer, "limit": 1, "wait_seconds": 0,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("claim leak delivery: HTTP %d: %s", resp.StatusCode, data)
	}
	leakClaimedRaw, _ := decode(t, data)["items"].([]any)
	if len(leakClaimedRaw) != 1 {
		t.Fatalf("claimed leak deliveries = %v, want 1", leakClaimedRaw)
	}
	leakClaimed := leakClaimedRaw[0].(map[string]any)
	leakDeliveryID := leakClaimed["delivery_id"].(string)
	resp, data = ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/"+leakDeliveryID+"/nack", leakKey, map[string]any{
		"consumer_id": leakConsumer, "lease_token": leakClaimed["lease_token"], "error": canary,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("nack leak delivery: HTTP %d: %s", resp.StatusCode, data)
	}
	if got := decode(t, data); got["status"] != "retry" || got["last_error"] != canary {
		t.Fatalf("REST nack result = %v, want retry with stored last_error canary", got)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+leakSub+"&event_id="+leakEvent, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST leak delivery listing: HTTP %d: %s", resp.StatusCode, data)
	}
	leakREST := decode(t, data)
	leakRESTItems, _ := leakREST["items"].([]any)
	if len(leakRESTItems) != 1 || leakRESTItems[0].(map[string]any)["last_error"] != canary {
		t.Fatalf("REST leak delivery listing = %s, want stored last_error canary", data)
	}
	leakMCP := mcpDeliveryCallOK(t, adminToken, "list_deliveries", map[string]any{
		"subscription_id": leakSub, "event_id": leakEvent,
	})
	leakItems := mcpDeliveryItems(t, leakMCP)
	if len(leakItems) != 1 || leakItems[0]["id"] != leakDeliveryID || leakItems[0]["status"] != "retry" {
		t.Fatalf("MCP leak delivery listing = %v, want %s retry", leakItems, leakDeliveryID)
	}
	mcpDeliveryAssertSafe(t, leakItems[0])
	mcpDeliveryAssertNoString(t, leakMCP, canary, "list_deliveries with stored NACK error")
	mcpDeliveryAssertNoString(t, leakMCP, "last_error", "list_deliveries with stored NACK error")
}

func TestMCPReplay(t *testing.T) {
	suffix := uuid.NewString()[:8]
	srcID, srcUUID := grSource(t, "mcp-replay")
	otherSrcID, _ := grSource(t, "mcp-replay-other")

	eventID := ghInsertEvent(t, testApp.Pool(), srcUUID, "mcp-replay-ev1-"+suffix, "github.pull_request.opened",
		map[string]any{"actor": "alice", "repository": "acme/mcp-replay-" + suffix}).String()
	event2ID := ghInsertEvent(t, testApp.Pool(), srcUUID, "mcp-replay-ev2-"+suffix, "github.pull_request.edited",
		map[string]any{"actor": "bob", "repository": "acme/mcp-replay-" + suffix}).String()

	matchConsumer, matchKey := createConsumer(t, "mcp-replay-match-"+suffix)
	secondConsumer, _ := createConsumer(t, "mcp-replay-second-"+suffix)
	thirdConsumer, _ := createConsumer(t, "mcp-replay-third-"+suffix)
	disabledConsumer, _ := createConsumer(t, "mcp-replay-disabled-"+suffix)
	mismatchConsumer, _ := createConsumer(t, "mcp-replay-mismatch-"+suffix)
	crossConsumer, _ := createConsumer(t, "mcp-replay-cross-"+suffix)

	filter := map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}}
	matchSub := grSub(t, matchConsumer, srcID, filter)
	secondSub := grSub(t, secondConsumer, srcID, filter)
	thirdSub := grSub(t, thirdConsumer, srcID, filter)
	disabledSub := grSub(t, disabledConsumer, srcID, map[string]any{
		"enabled": false,
		"filter":  map[string]any{"types": []string{"github.pull_request.*"}},
	})
	mismatchSub := grSub(t, mismatchConsumer, srcID, map[string]any{
		"filter": map[string]any{"types": []string{"github.issue.opened"}},
	})
	crossSub := grSub(t, crossConsumer, otherSrcID, filter)

	// A generic webhook event (not GitHub) must never be replayable.
	genericCreated := createSource(t, map[string]any{
		"name": "mcp-replay-generic-" + suffix, "kind": "webhook", "provider": "generic",
	})
	genericSourceID := genericCreated["source"].(map[string]any)["id"].(string)
	genericSourceUUID := uuid.MustParse(genericSourceID)
	genericEventID := ghInsertEvent(t, testApp.Pool(), genericSourceUUID, "mcp-replay-generic-ev-"+suffix,
		"deploy.finished", map[string]any{"actor": "alice"}).String()
	genericConsumer, _ := createConsumer(t, "mcp-replay-generic-"+suffix)
	genericSub := grSub(t, genericConsumer, genericSourceID, map[string]any{
		"filter": map[string]any{"types": []string{"deploy.finished"}},
	})

	for _, sub := range []string{matchSub, secondSub, thirdSub, disabledSub, mismatchSub, crossSub, genericSub} {
		grNoDeliveries(t, sub, "before replay attempts")
	}

	// Authorization: only full administrators with deliveries:replay can call replay_event.
	_, replayOnlyKey := issueAPIKey(t, "mcp-replay-only-"+suffix, "deliveries:replay")
	_, eventsReadKey := issueAPIKey(t, "mcp-replay-events-"+suffix, "events:read")
	for _, tc := range []struct {
		name  string
		token string
	}{
		{"replay-only key", replayOnlyKey},
		{"events-read key", eventsReadKey},
		{"invalid key", "ec_not_a_valid_key"},
	} {
		result, isErr := callMCP(t, tc.token, "replay_event", map[string]any{
			"event_id": eventID, "subscription_id": matchSub, "idempotency_key": "mcp-replay-denied-" + uuid.NewString(),
		})
		if !isErr {
			t.Fatalf("replay_event with %s succeeded: %v", tc.name, result)
		}
		wantCode := "forbidden"
		if tc.name == "invalid key" {
			wantCode = "unauthorized"
		}
		if result["code"] != wantCode {
			t.Fatalf("replay_event with %s code = %v, want %s (%v)", tc.name, result["code"], wantCode, result)
		}
	}
	resp, data := grReplay(t, replayOnlyKey, eventID, matchSub, "mcp-replay-rest-denied-"+uuid.NewString(), nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("REST replay with replay-only key = %d, want 403: %s", resp.StatusCode, data)
	}
	grNoDeliveries(t, matchSub, "denied replay attempts")

	// Validation: required fields, key bounds, UUID syntax, unknown/bulk fields; no writes.
	invalidCases := []struct {
		name string
		args map[string]any
	}{
		{"missing idempotency_key", map[string]any{"event_id": eventID, "subscription_id": matchSub}},
		{"empty idempotency_key", map[string]any{"event_id": eventID, "subscription_id": matchSub, "idempotency_key": ""}},
		{"blank idempotency_key", map[string]any{"event_id": eventID, "subscription_id": matchSub, "idempotency_key": "   "}},
		{"oversized idempotency_key", map[string]any{"event_id": eventID, "subscription_id": matchSub, "idempotency_key": strings.Repeat("k", 201)}},
		{"missing event_id", map[string]any{"subscription_id": matchSub, "idempotency_key": "k-" + suffix}},
		{"missing subscription_id", map[string]any{"event_id": eventID, "idempotency_key": "k-" + suffix}},
		{"invalid event_id", map[string]any{"event_id": "not-a-uuid", "subscription_id": matchSub, "idempotency_key": "k-" + suffix}},
		{"invalid subscription_id", map[string]any{"event_id": eventID, "subscription_id": "not-a-uuid", "idempotency_key": "k-" + suffix}},
		{"unknown field", map[string]any{"event_id": eventID, "subscription_id": matchSub, "idempotency_key": "k-" + suffix, "extra": true}},
		{"bulk replay field", map[string]any{"event_id": eventID, "subscription_id": matchSub, "idempotency_key": "k-" + suffix, "subscription_ids": []string{matchSub, secondSub}}},
	}
	for _, tc := range invalidCases {
		result, isErr := callMCP(t, adminToken, "replay_event", tc.args)
		if !isErr || result["code"] != "invalid_request" {
			t.Fatalf("replay_event %s = %v isError=%v, want invalid_request", tc.name, result, isErr)
		}
	}
	grNoDeliveries(t, matchSub, "invalid replay attempts")

	// First replay creates one pending delivery with safe fields.
	idemKey := "mcp-replay-key-" + uuid.NewString()
	created := mcpDeliveryCallOK(t, adminToken, "replay_event", map[string]any{
		"event_id": eventID, "subscription_id": matchSub, "idempotency_key": idemKey,
	})
	mcpDeliveryAssertSafe(t, created)
	deliveryID, _ := created["id"].(string)
	if deliveryID == "" || created["subscription_id"] != matchSub || created["consumer_id"] != matchConsumer || created["event_id"] != eventID {
		t.Fatalf("replay_event result mismatch: %v", created)
	}
	if created["status"] != "pending" || created["attempt_count"] != float64(0) || created["acked_at"] != nil || created["lease_expires_at"] != nil {
		t.Fatalf("replay_event new delivery state = %v, want fresh pending", created)
	}
	grOneDelivery(t, matchSub, deliveryID, "pending")
	grAssertReplayAudit(t, adminToken, eventID, matchSub, http.StatusOK, "api")

	// Repeated MCP calls and a REST retry with the same key and target return the same single delivery.
	createdAgain := mcpDeliveryCallOK(t, adminToken, "replay_event", map[string]any{
		"event_id": eventID, "subscription_id": matchSub, "idempotency_key": idemKey,
	})
	if createdAgain["id"] != deliveryID {
		t.Fatalf("repeated MCP replay returned delivery %v, want %s", createdAgain["id"], deliveryID)
	}
	resp, data = grReplay(t, adminToken, eventID, matchSub, idemKey, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST retry with same MCP key = %d, want 200: %s", resp.StatusCode, data)
	}
	if got := decode(t, data); got["id"] != deliveryID {
		t.Fatalf("REST retry delivery = %v, want %s", got["id"], deliveryID)
	}
	grOneDelivery(t, matchSub, deliveryID, "pending")

	// The reverse direction: REST first, then MCP with the same key yields the exact same object.
	restFirstKey := "mcp-replay-rest-first-" + uuid.NewString()
	resp, data = grReplay(t, adminToken, eventID, secondSub, restFirstKey, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST first replay = %d, want 200: %s", resp.StatusCode, data)
	}
	restDelivery := decode(t, data)
	restDeliveryID := restDelivery["id"].(string)
	mcpAfterRest := mcpDeliveryCallOK(t, adminToken, "replay_event", map[string]any{
		"event_id": eventID, "subscription_id": secondSub, "idempotency_key": restFirstKey,
	})
	mcpDeliveryAssertSafe(t, mcpAfterRest)
	if _, hasLastError := restDelivery["last_error"]; !hasLastError {
		t.Fatalf("REST replay delivery did not include its last_error field: %v", restDelivery)
	}
	if !reflect.DeepEqual(mcpDeliveryRESTComparableObject(restDelivery), mcpAfterRest) {
		t.Fatalf("REST and MCP idempotent replay results differ (excluding MCP-hidden last_error):\nREST=%v\nMCP=%v", restDelivery, mcpAfterRest)
	}
	grOneDelivery(t, secondSub, restDeliveryID, "pending")

	// Reusing the first key for a different event or different subscription conflicts and creates nothing.
	reuseOtherEvent, isErr := callMCP(t, adminToken, "replay_event", map[string]any{
		"event_id": event2ID, "subscription_id": matchSub, "idempotency_key": idemKey,
	})
	if !isErr || reuseOtherEvent["code"] != "conflict" {
		t.Fatalf("reused key with different event = %v isError=%v, want conflict", reuseOtherEvent, isErr)
	}
	reuseOtherSub, isErr := callMCP(t, adminToken, "replay_event", map[string]any{
		"event_id": eventID, "subscription_id": thirdSub, "idempotency_key": idemKey,
	})
	if !isErr || reuseOtherSub["code"] != "conflict" {
		t.Fatalf("reused key with different subscription = %v isError=%v, want conflict", reuseOtherSub, isErr)
	}
	grAssertReplayAudit(t, adminToken, eventID, thirdSub, http.StatusConflict, "api")
	grNoDeliveries(t, thirdSub, "conflicting idempotency target")
	grOneDelivery(t, matchSub, deliveryID, "pending")

	// Rejections: unknown event/subscription, cross-source, disabled, filter mismatch and non-GitHub events.
	rejectCases := []struct {
		name   string
		event  string
		sub    string
		code   string
		audit  bool
		reason string
	}{
		{"unknown event", uuid.NewString(), matchSub, "not_found", false, "unknown event"},
		{"unknown subscription", eventID, uuid.NewString(), "not_found", false, "unknown subscription"},
		{"cross-source subscription", eventID, crossSub, "not_found", true, "cross-source subscription"},
		{"disabled subscription", eventID, disabledSub, "conflict", true, "disabled subscription"},
		{"filter mismatch", eventID, mismatchSub, "conflict", true, "filter mismatch"},
		{"generic source event", genericEventID, genericSub, "conflict", true, "non-GitHub event"},
	}
	for _, tc := range rejectCases {
		result, isErr := callMCP(t, adminToken, "replay_event", map[string]any{
			"event_id": tc.event, "subscription_id": tc.sub, "idempotency_key": "mcp-replay-reject-" + uuid.NewString(),
		})
		if !isErr || result["code"] != tc.code {
			t.Fatalf("replay_event %s = %v isError=%v, want %s", tc.name, result, isErr, tc.code)
		}
		if msg, _ := result["message"].(string); msg == "" {
			t.Fatalf("replay_event %s error had no message: %v", tc.name, result)
		}
		if tc.audit && tc.sub != matchSub {
			grAssertReplayAudit(t, adminToken, tc.event, tc.sub, map[string]int{"conflict": http.StatusConflict, "not_found": http.StatusNotFound}[tc.code], "api")
		}
	}
	grNoDeliveries(t, crossSub, "rejected replays")
	grNoDeliveries(t, disabledSub, "rejected replays")
	grNoDeliveries(t, mismatchSub, "rejected replays")
	grNoDeliveries(t, genericSub, "rejected replays")

	// Active work is not overwritten by a new key, and no bulk replay path exists.
	pendingConflict, isErr := callMCP(t, adminToken, "replay_event", map[string]any{
		"event_id": eventID, "subscription_id": matchSub, "idempotency_key": "mcp-replay-pending-" + uuid.NewString(),
	})
	if !isErr || pendingConflict["code"] != "conflict" {
		t.Fatalf("replay over pending delivery = %v isError=%v, want conflict", pendingConflict, isErr)
	}
	grOneDelivery(t, matchSub, deliveryID, "pending")

	// A completed delivery is reset to pending in place through MCP without creating a second row.
	// The acknowledged row first stores raw NACK error text; the reset response must not leak it.
	claimed := grClaimOne(t, matchConsumer, matchKey, deliveryID)
	replayCanary := "sensitive-replay-error-" + suffix + "-do-not-expose"
	resp, data = ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/nack", matchKey, map[string]any{
		"consumer_id": matchConsumer, "lease_token": claimed["lease_token"], "error": replayCanary,
	}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["status"] != "retry" || decode(t, data)["last_error"] != replayCanary {
		t.Fatalf("REST nack before replay reset = HTTP %d: %s, want retry with stored canary", resp.StatusCode, data)
	}
	var reclaimed map[string]any
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if got := ghClaim(t, baseURL, matchConsumer, matchKey); len(got) > 0 {
			reclaimed = got[0]
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if reclaimed == nil {
		t.Fatal("nacked delivery did not become claimable again")
	}
	grAck(t, matchConsumer, matchKey, deliveryID, reclaimed)
	grOneDelivery(t, matchSub, deliveryID, "acknowledged")
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+matchSub+"&event_id="+eventID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST acknowledged delivery listing: HTTP %d: %s", resp.StatusCode, data)
	}
	restAckedItems, _ := decode(t, data)["items"].([]any)
	if len(restAckedItems) != 1 || restAckedItems[0].(map[string]any)["last_error"] != replayCanary {
		t.Fatalf("REST acknowledged delivery = %s, want stored last_error canary", data)
	}
	reset := mcpDeliveryCallOK(t, adminToken, "replay_event", map[string]any{
		"event_id": eventID, "subscription_id": matchSub, "idempotency_key": "mcp-replay-reset-" + uuid.NewString(),
	})
	mcpDeliveryAssertSafe(t, reset)
	mcpDeliveryAssertNoString(t, reset, replayCanary, "replay_event reset with stored NACK error")
	mcpDeliveryAssertNoString(t, reset, "last_error", "replay_event reset with stored NACK error")
	if reset["id"] != deliveryID || reset["status"] != "pending" || reset["attempt_count"] != float64(0) || reset["acked_at"] != nil {
		t.Fatalf("replay reset result = %v, want %s pending with cleared ack", reset, deliveryID)
	}
	grOneDelivery(t, matchSub, deliveryID, "pending")
}
