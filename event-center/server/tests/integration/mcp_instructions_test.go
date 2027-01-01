package integration

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/httpapi"
	"github.com/czllo/event-center/server/internal/store"
)

// mcpInstrAssertFields verifies the four persistent-instruction fields on a subscription response.
func mcpInstrAssertFields(t *testing.T, sub map[string]any, wantInstructions string, wantRevision int, wantBy string) {
	t.Helper()
	instructions, ok := sub["instructions"].(string)
	if !ok {
		t.Fatalf("subscription instructions missing or not a string: %v", sub)
	}
	if instructions != wantInstructions {
		t.Fatalf("subscription instructions = %q, want %q", instructions, wantInstructions)
	}
	revRaw, ok := sub["instructions_revision"]
	if !ok {
		t.Fatalf("subscription instructions_revision missing: %v", sub)
	}
	rev, ok := revRaw.(float64)
	if !ok || rev != float64(wantRevision) {
		t.Fatalf("subscription instructions_revision = %v, want %d", revRaw, wantRevision)
	}
	updatedRaw, ok := sub["instructions_updated_at"].(string)
	if !ok {
		t.Fatalf("subscription instructions_updated_at missing or not a string: %v", sub)
	}
	if _, err := time.Parse(time.RFC3339, updatedRaw); err != nil {
		t.Fatalf("subscription instructions_updated_at = %q, want RFC3339: %v", updatedRaw, err)
	}
	if wantBy != "" {
		if got, _ := sub["instructions_updated_by"].(string); got != wantBy {
			t.Fatalf("subscription instructions_updated_by = %q, want %q", got, wantBy)
		}
	} else if got, _ := sub["instructions_updated_by"].(string); got == "" {
		t.Fatalf("subscription instructions_updated_by is empty: %v", sub)
	}
}

// TestMCPSubscriptionInstructionsCreate covers creating subscriptions with instructions through MCP,
// reading the same fields through REST/MCP/list, and defaults for subscriptions without instructions.
func TestMCPSubscriptionInstructionsCreate(t *testing.T) {
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGenericSource(t, "instr-create-"+suffix)
	consumerID := createConsumerResource(t, "mcp-instr-create-"+suffix)
	_, readKey := issueAPIKey(t, "mcp-instr-read-"+suffix, "subscriptions:read")

	text := "Review issue and report.\n\n" + strings.Repeat("界", 100)
	args := mcpSubCreateArgs(consumerID, sourceID, nil)
	args["instructions"] = text
	created := mcpSubOK(t, adminToken, "manage_subscription", args)
	if changed, _ := created["changed"].(bool); !changed {
		t.Fatalf("create with instructions changed = %v, want true", created["changed"])
	}
	sub := mcpSubMap(t, created, "subscription")
	mcpInstrAssertFields(t, sub, text, 1, "mcp")
	subID := mcpSubStr(t, sub, "id")

	got := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": subID})
	if got["instructions"] != text || got["instructions_revision"] != float64(1) || got["instructions_updated_by"] != "mcp" {
		t.Fatalf("get_subscription instructions = %v", got)
	}
	rest := mcpSubRESTGet(t, subID)
	mcpInstrAssertFields(t, rest, text, 1, "mcp")
	if rest["instructions"] != got["instructions"] || rest["instructions_revision"] != got["instructions_revision"] {
		t.Fatalf("REST and MCP instructions differ: REST=%v MCP=%v", rest, got)
	}
	items := mcpSubListAll(t, readKey, "list_subscriptions", map[string]any{"consumer_id": consumerID})
	if len(items) != 1 || items[0]["instructions"] != text || items[0]["instructions_revision"] != float64(1) {
		t.Fatalf("list_subscriptions instructions = %v", items)
	}

	// A subscription created without instructions defaults to empty, revision 0, initial time = created_at.
	plainConsumerID := createConsumerResource(t, "mcp-instr-plain-"+suffix)
	plain := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(plainConsumerID, sourceID, nil))
	plainSub := mcpSubMap(t, plain, "subscription")
	if got := plainSub["instructions"]; got != "" {
		t.Fatalf("default instructions = %v, want empty string", got)
	}
	if got := plainSub["instructions_revision"]; got != float64(0) {
		t.Fatalf("default instructions_revision = %v, want 0", got)
	}
	if got := plainSub["instructions_updated_at"]; got != plainSub["created_at"] {
		t.Fatalf("default instructions_updated_at = %v, want created_at %v", got, plainSub["created_at"])
	}
	if got := plainSub["instructions_updated_by"]; got != "mcp" {
		t.Fatalf("default MCP-created instructions_updated_by = %v, want mcp", got)
	}

	// REST create with instructions records the management source and is visible through MCP.
	restText := "REST-created instructions"
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "MCP instructions REST subscription", "instructions": restText,
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("REST create with instructions: HTTP %d: %s", resp.StatusCode, data)
	}
	restCreated := decode(t, data)
	mcpInstrAssertFields(t, restCreated, restText, 1, "management")
	restID := mcpSubStr(t, restCreated, "id")
	mcpGot := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": restID})
	mcpInstrAssertFields(t, mcpGot, restText, 1, "management")
}

// mcpInstrExpectError calls an MCP tool and checks its error code and (optionally) a message substring.
func mcpInstrExpectError(t *testing.T, token, name string, args any, wantCode, wantMessagePart string) map[string]any {
	t.Helper()
	result, isErr := callMCP(t, token, name, args)
	if !isErr {
		t.Fatalf("MCP %s succeeded, want error %q: %v", name, wantCode, result)
	}
	if code, _ := result["code"].(string); code != wantCode {
		t.Fatalf("MCP %s error code = %q, want %q: %v", name, code, wantCode, result)
	}
	message, _ := result["message"].(string)
	if wantMessagePart != "" && !strings.Contains(message, wantMessagePart) {
		t.Fatalf("MCP %s error message = %q, want substring %q", name, message, wantMessagePart)
	}
	return result
}

func mcpInstrSnapshot(t *testing.T, id string) map[string]any {
	t.Helper()
	return mcpSubRESTGet(t, id)
}

// TestMCPSubscriptionInstructionsUpdate covers MCP instruction updates, clearing, no-ops and
// preserving instructions/version across ordinary filter and enable/disable operations.
func TestMCPSubscriptionInstructionsUpdate(t *testing.T) {
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGitHubSource(t, "instr-update-"+suffix, "acme/mcp-instr-update-"+suffix)
	consumerID := createConsumerResource(t, "mcp-instr-update-"+suffix)
	_, readKey := issueAPIKey(t, "mcp-instr-update-read-"+suffix, "subscriptions:read")
	_, manageKey := issueAPIKey(t, "mcp-instr-update-manage-"+suffix, "subscriptions:read", "subscriptions:write")

	createArgs := mcpSubCreateArgs(consumerID, sourceID, map[string]any{"types": []any{"github.issue.opened"}})
	createArgs["instructions"] = "first rule"
	created := mcpSubOK(t, adminToken, "manage_subscription", createArgs)
	sub := mcpSubMap(t, created, "subscription")
	subID := mcpSubStr(t, sub, "id")
	mcpInstrAssertFields(t, sub, "first rule", 1, "mcp")

	// Same value with the current revision is a semantic no-op without a version bump or write.
	before := mcpInstrSnapshot(t, subID)
	same := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID,
		"instructions": "first rule", "expected_revision": 1,
	})
	if changed, _ := same["changed"].(bool); changed {
		t.Fatalf("same instructions update reported changed=true: %v", same)
	}
	mcpInstrAssertFields(t, mcpSubMap(t, same, "subscription"), "first rule", 1, "mcp")
	if after := mcpInstrSnapshot(t, subID); !reflect.DeepEqual(before, after) {
		t.Fatalf("same instructions no-op changed subscription:\nbefore=%v\nafter=%v", before, after)
	}

	// Filter-only update changes the filter but leaves instructions, revision, timestamp and source untouched.
	filterUpdated := mcpSubManageUpdate(t, adminToken, subID, map[string]any{"exclude_actors": []any{"bot"}})
	if changed, _ := filterUpdated["changed"].(bool); !changed {
		t.Fatalf("filter-only update reported changed=false: %v", filterUpdated)
	}
	afterFilter := mcpInstrSnapshot(t, subID)
	for _, key := range []string{"instructions", "instructions_revision", "instructions_updated_at", "instructions_updated_by"} {
		if !reflect.DeepEqual(afterFilter[key], before[key]) {
			t.Fatalf("filter-only update changed %s: %v -> %v", key, before[key], afterFilter[key])
		}
	}

	// Pause and resume leave instructions untouched.
	paused := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": subID})
	mcpInstrAssertFields(t, mcpSubMap(t, paused, "subscription"), "first rule", 1, "mcp")
	resumed := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": subID})
	mcpInstrAssertFields(t, mcpSubMap(t, resumed, "subscription"), "first rule", 1, "mcp")

	// Update instructions only; Unicode text is preserved and revision advances.
	second := "Second rule: 检查 🚀 é\n\n- step 1"
	updated := mcpSubOK(t, manageKey, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID,
		"instructions": second, "expected_revision": 1,
	})
	if changed, _ := updated["changed"].(bool); !changed {
		t.Fatalf("instructions update reported changed=false: %v", updated)
	}
	mcpInstrAssertFields(t, mcpSubMap(t, updated, "subscription"), second, 2, "mcp")
	if got := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": subID}); got["instructions"] != second || got["instructions_revision"] != float64(2) {
		t.Fatalf("get_subscription after instructions update = %v", got)
	}

	// Instructions and filter in one update commit together and advance the revision once.
	both := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID,
		"instructions": "third rule", "expected_revision": 2,
		"filter": map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "exclude_actors": []any{}},
	})
	if changed, _ := both["changed"].(bool); !changed {
		t.Fatalf("combined update reported changed=false: %v", both)
	}
	bothSub := mcpSubMap(t, both, "subscription")
	mcpInstrAssertFields(t, bothSub, "third rule", 3, "mcp")
	if got := bothSub["filter"].(map[string]any); got["exclude_actors"] != nil || got["rules"] == nil {
		t.Fatalf("combined update filter = %v", got)
	}

	// Empty string clears instructions and advances the revision.
	cleared := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID,
		"instructions": "", "expected_revision": 3,
	})
	if changed, _ := cleared["changed"].(bool); !changed {
		t.Fatalf("clear instructions reported changed=false: %v", cleared)
	}
	mcpInstrAssertFields(t, mcpSubMap(t, cleared, "subscription"), "", 4, "mcp")
	afterClear := mcpInstrSnapshot(t, subID)

	// Clearing an already empty value is a no-op.
	clearedAgain := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID,
		"instructions": "", "expected_revision": 4,
	})
	if changed, _ := clearedAgain["changed"].(bool); changed {
		t.Fatalf("clear empty instructions reported changed=true: %v", clearedAgain)
	}
	if after := mcpInstrSnapshot(t, subID); !reflect.DeepEqual(afterClear, after) {
		t.Fatalf("clear empty no-op changed subscription:\nbefore=%v\nafter=%v", afterClear, after)
	}

	// Writing again after a clear starts from the current revision.
	again := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID,
		"instructions": "after clear", "expected_revision": 4,
	})
	if changed, _ := again["changed"].(bool); !changed {
		t.Fatalf("write after clear reported changed=false: %v", again)
	}
	mcpInstrAssertFields(t, mcpSubMap(t, again, "subscription"), "after clear", 5, "mcp")

	// Management REST updates are visible through MCP with source management.
	restUpdated := mcpInstrRESTPatch(t, subID, map[string]any{"instructions": "management edit", "expected_revision": 5}, http.StatusOK)
	mcpInstrAssertFields(t, restUpdated, "management edit", 6, "management")
	viaMCP := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": subID})
	mcpInstrAssertFields(t, viaMCP, "management edit", 6, "management")
}

func mcpInstrRESTPatch(t *testing.T, id string, body any, wantStatus int) map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, body, nil)
	if resp.StatusCode != wantStatus {
		t.Fatalf("REST PATCH subscription %s: HTTP %d, want %d: %s", id, resp.StatusCode, wantStatus, data)
	}
	if wantStatus < 200 || wantStatus >= 300 {
		return decode(t, data)
	}
	return decode(t, data)
}

// TestMCPSubscriptionInstructionsConflictAndValidation covers CAS conflicts, atomic failure,
// strict input validation, no secret echoing and concurrent unique-winner updates.
func TestMCPSubscriptionInstructionsConflictAndValidation(t *testing.T) {
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGenericSource(t, "instr-conflict-"+suffix)
	consumerID := createConsumerResource(t, "mcp-instr-conflict-"+suffix)
	_, readKey := issueAPIKey(t, "mcp-instr-conflict-read-"+suffix, "subscriptions:read")
	_, writeKey := issueAPIKey(t, "mcp-instr-conflict-write-"+suffix, "subscriptions:write")
	_, manageKey := issueAPIKey(t, "mcp-instr-conflict-manage-"+suffix, "subscriptions:read", "subscriptions:write")

	createArgs := mcpSubCreateArgs(consumerID, sourceID, map[string]any{"types": []any{"mcp.instr.keep"}})
	createArgs["instructions"] = "v1"
	created := mcpSubOK(t, adminToken, "manage_subscription", createArgs)
	sub := mcpSubMap(t, created, "subscription")
	subID := mcpSubStr(t, sub, "id")
	mcpInstrAssertFields(t, sub, "v1", 1, "mcp")
	baseline := mcpInstrSnapshot(t, subID)

	// Stale revisions conflict before equality is judged, never echo instruction text and never partially write.
	staleCases := []struct {
		name string
		args map[string]any
	}{
		{"stale different text", map[string]any{"action": "update", "subscription_id": subID, "instructions": "SECRET_STALE_TEXT", "expected_revision": 0}},
		{"stale same text", map[string]any{"action": "update", "subscription_id": subID, "instructions": "v1", "expected_revision": 0}},
		{"stale future revision", map[string]any{"action": "update", "subscription_id": subID, "instructions": "SECRET_FUTURE_TEXT", "expected_revision": 99}},
		{"stale with filter", map[string]any{"action": "update", "subscription_id": subID, "instructions": "SECRET_PARTIAL_TEXT", "expected_revision": 0, "filter": map[string]any{"exclude_actors": []any{"must-not-write"}}}},
	}
	for _, tc := range staleCases {
		result := mcpInstrExpectError(t, adminToken, "manage_subscription", tc.args, "conflict", "instructions_conflict")
		message, _ := result["message"].(string)
		for _, secret := range []string{"SECRET_STALE_TEXT", "SECRET_FUTURE_TEXT", "SECRET_PARTIAL_TEXT"} {
			if strings.Contains(message, secret) {
				t.Fatalf("%s echoed instruction text in error: %v", tc.name, result)
			}
		}
		if after := mcpInstrSnapshot(t, subID); !reflect.DeepEqual(baseline, after) {
			t.Fatalf("%s partially changed subscription:\nbefore=%v\nafter=%v", tc.name, baseline, after)
		}
	}

	// Pair and strict type requirements are rejected without writes or text echoing.
	invalidCases := []struct {
		name string
		args map[string]any
	}{
		{"instructions without revision", map[string]any{"action": "update", "subscription_id": subID, "instructions": "orphan"}},
		{"revision without instructions", map[string]any{"action": "update", "subscription_id": subID, "expected_revision": 1}},
		{"null instructions", map[string]any{"action": "update", "subscription_id": subID, "instructions": nil, "expected_revision": 1}},
		{"null revision", map[string]any{"action": "update", "subscription_id": subID, "instructions": "x", "expected_revision": nil}},
		{"numeric instructions", map[string]any{"action": "update", "subscription_id": subID, "instructions": 123, "expected_revision": 1}},
		{"array instructions", map[string]any{"action": "update", "subscription_id": subID, "instructions": []any{"x"}, "expected_revision": 1}},
		{"string revision", map[string]any{"action": "update", "subscription_id": subID, "instructions": "x", "expected_revision": "1"}},
		{"negative revision", map[string]any{"action": "update", "subscription_id": subID, "instructions": "x", "expected_revision": -1}},
		{"fractional revision", map[string]any{"action": "update", "subscription_id": subID, "instructions": "x", "expected_revision": 1.5}},
		{"nul instructions", map[string]any{"action": "update", "subscription_id": subID, "instructions": "SECRET_NUL\u0000TEXT", "expected_revision": 1}},
		{"valid instructions invalid filter", map[string]any{"action": "update", "subscription_id": subID, "instructions": "SECRET_ATOMIC_TEXT", "expected_revision": 1, "filter": map[string]any{}}},
		{"valid instructions unknown filter", map[string]any{"action": "update", "subscription_id": subID, "instructions": "SECRET_ATOMIC_TEXT", "expected_revision": 1, "filter": map[string]any{"types": []any{"mcp.instr.keep"}}}},
		{"create expected_revision", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "MCP test subscription", "expected_revision": 0}},
		{"create null instructions", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "MCP test subscription", "instructions": nil}},
		{"create nul instructions", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "MCP test subscription", "instructions": "SECRET_CREATE_NUL\u0000"}},
		{"create non-string instructions", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "MCP test subscription", "instructions": 7}},
		{"pause with instructions", map[string]any{"action": "pause", "subscription_id": subID, "instructions": "x", "expected_revision": 1}},
		{"resume with revision", map[string]any{"action": "resume", "subscription_id": subID, "expected_revision": 1}},
	}
	for _, tc := range invalidCases {
		result := mcpInstrExpectError(t, adminToken, "manage_subscription", tc.args, "invalid_request", "")
		message, _ := result["message"].(string)
		for _, secret := range []string{"SECRET_NUL", "SECRET_ATOMIC_TEXT", "SECRET_CREATE_NUL"} {
			if strings.Contains(message, secret) {
				t.Fatalf("%s echoed instruction text in error: %v", tc.name, result)
			}
		}
		if after := mcpInstrSnapshot(t, subID); !reflect.DeepEqual(baseline, after) {
			t.Fatalf("%s changed subscription:\nbefore=%v\nafter=%v", tc.name, baseline, after)
		}
		if n := mcpSubRESTCountPair(t, consumerID, sourceID); n != 1 {
			t.Fatalf("%s changed subscription count to %d", tc.name, n)
		}
	}

	// Read-only and write-only keys cannot mutate instructions; reads still show instructions.
	readOnly := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": subID})
	mcpInstrAssertFields(t, readOnly, "v1", 1, "mcp")
	mcpInstrExpectError(t, readKey, "manage_subscription", map[string]any{"action": "update", "subscription_id": subID, "instructions": "x", "expected_revision": 1}, "forbidden", "")
	mcpInstrExpectError(t, writeKey, "manage_subscription", map[string]any{"action": "update", "subscription_id": subID, "instructions": "x", "expected_revision": 1}, "forbidden", "")
	if after := mcpInstrSnapshot(t, subID); !reflect.DeepEqual(baseline, after) {
		t.Fatalf("forbidden instruction update changed subscription:\nbefore=%v\nafter=%v", baseline, after)
	}

	// Concurrent updates with the same expected revision have exactly one winner.
	var wg sync.WaitGroup
	results := make(chan map[string]any, 2)
	start := make(chan struct{})
	for _, text := range []string{"concurrent A", "concurrent B"} {
		text := text
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			result, _ := callMCP(t, manageKey, "manage_subscription", map[string]any{
				"action": "update", "subscription_id": subID, "instructions": text, "expected_revision": 1,
			})
			results <- result
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	winners := 0
	conflicts := 0
	for result := range results {
		if code, _ := result["code"].(string); code == "conflict" {
			if msg, _ := result["message"].(string); !strings.Contains(msg, "instructions_conflict") {
				t.Fatalf("concurrent loser missing instructions_conflict: %v", result)
			}
			conflicts++
			continue
		}
		if result["code"] != nil {
			t.Fatalf("concurrent update unexpected error: %v", result)
		}
		if changed, _ := result["changed"].(bool); !changed {
			t.Fatalf("concurrent winner reported changed=false: %v", result)
		}
		winners++
	}
	if winners != 1 || conflicts != 1 {
		t.Fatalf("concurrent CAS results: winners=%d conflicts=%d", winners, conflicts)
	}
	final := mcpSubRESTGet(t, subID)
	if final["instructions_revision"] != float64(2) {
		t.Fatalf("final revision = %v, want 2", final["instructions_revision"])
	}
	if final["instructions"] != "concurrent A" && final["instructions"] != "concurrent B" {
		t.Fatalf("final instructions = %v, want one concurrent winner", final["instructions"])
	}
}

// TestMCPSubscriptionInstructionsCreatePendingRepair covers minimal creation reuse and
// pending_repair reasons when an existing consumer/source subscription differs.
func TestMCPSubscriptionInstructionsCreatePendingRepair(t *testing.T) {
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGitHubSource(t, "instr-pending-"+suffix, "acme/mcp-instr-pending-"+suffix)
	consumerID := createConsumerResource(t, "mcp-instr-pending-"+suffix)
	_, readKey := issueAPIKey(t, "mcp-instr-pending-read-"+suffix, "subscriptions:read")

	filter := map[string]any{"types": []any{"github.issue.opened"}}
	createWith := func(instructions *string) map[string]any {
		args := mcpSubCreateArgs(consumerID, sourceID, filter)
		if instructions != nil {
			args["instructions"] = *instructions
		}
		return mcpSubOK(t, adminToken, "manage_subscription", args)
	}
	ruleA := "rule A"
	created := createWith(&ruleA)
	sub := mcpSubMap(t, created, "subscription")
	subID := mcpSubStr(t, sub, "id")
	mcpInstrAssertFields(t, sub, "rule A", 1, "mcp")
	assertReused := func(label string, before, result map[string]any) {
		t.Helper()
		if changed, _ := result["changed"].(bool); changed {
			t.Fatalf("%s reported changed=true: %v", label, result)
		}
		if _, hasPending := result["pending_repair"]; hasPending {
			t.Fatalf("%s unexpectedly returned pending_repair: %v", label, result)
		}
		if got := mcpSubStr(t, mcpSubMap(t, result, "subscription"), "id"); got != subID {
			t.Fatalf("%s returned subscription %s, want %s", label, got, subID)
		}
		if after := mcpInstrSnapshot(t, subID); !reflect.DeepEqual(before, after) {
			t.Fatalf("%s changed existing subscription:\nbefore=%v\nafter=%v", label, before, after)
		}
		if n := mcpSubRESTCountPair(t, consumerID, sourceID); n != 1 {
			t.Fatalf("%s created duplicate subscription count=%d", label, n)
		}
	}
	assertPending := func(label string, before, result map[string]any, wantReason string) {
		t.Helper()
		if changed, _ := result["changed"].(bool); changed {
			t.Fatalf("%s reported changed=true: %v", label, result)
		}
		reason, pendingID := mcpSubPendingReason(t, result)
		if reason != wantReason || pendingID != subID {
			t.Fatalf("%s pending = %q/%q, want %q/%s", label, reason, pendingID, wantReason, subID)
		}
		if got := mcpSubStr(t, mcpSubMap(t, result, "subscription"), "id"); got != subID {
			t.Fatalf("%s returned subscription %s, want %s", label, got, subID)
		}
		if after := mcpInstrSnapshot(t, subID); !reflect.DeepEqual(before, after) {
			t.Fatalf("%s changed existing subscription:\nbefore=%v\nafter=%v", label, before, after)
		}
		if n := mcpSubRESTCountPair(t, consumerID, sourceID); n != 1 {
			t.Fatalf("%s created duplicate subscription count=%d", label, n)
		}
	}

	// Exact match (including instructions) is reused without writing.
	ruleA2 := "rule A"
	beforeExact := mcpInstrSnapshot(t, subID)
	exactResult := createWith(&ruleA2)
	assertReused("exact create with instructions", beforeExact, exactResult)

	// Omitted instructions do not compare against or overwrite stored instructions.
	beforeOmitted := mcpInstrSnapshot(t, subID)
	omittedResult := createWith(nil)
	assertReused("omitted instructions", beforeOmitted, omittedResult)

	// Explicit different instructions are reported as pending instructions mismatch.
	empty := ""
	beforeEmpty := mcpInstrSnapshot(t, subID)
	emptyResult := createWith(&empty)
	assertPending("explicit empty instructions", beforeEmpty, emptyResult, "subscription_instructions_mismatch")
	ruleB := "rule B"
	beforePending := mcpInstrSnapshot(t, subID)
	pending := createWith(&ruleB)
	assertPending("different instructions", beforePending, pending, "subscription_instructions_mismatch")
	if got := mcpSubMap(t, pending, "subscription"); got["instructions"] != "rule A" || got["instructions_revision"] != float64(1) {
		t.Fatalf("pending instructions response changed stored view: %v", got)
	}

	// Disabled takes priority over filter and instructions mismatches.
	paused := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": subID})
	if changed, _ := paused["changed"].(bool); !changed {
		t.Fatalf("pause failed: %v", paused)
	}
	beforeDisabled := mcpInstrSnapshot(t, subID)
	disabledResult := createWith(&ruleB)
	assertPending("disabled with different instructions", beforeDisabled, disabledResult, "subscription_disabled")
	resumed := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": subID})
	if changed, _ := resumed["changed"].(bool); !changed {
		t.Fatalf("resume failed: %v", resumed)
	}

	// Filter mismatch takes priority over instructions mismatch.
	args := map[string]any{
		"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "MCP test subscription",
		"filter": map[string]any{"types": []any{"github.pull_request.*"}}, "instructions": "rule B",
	}
	beforeFilter := mcpInstrSnapshot(t, subID)
	filterMismatchResult := mcpSubOK(t, adminToken, "manage_subscription", args)
	assertPending("filter mismatch with instructions mismatch", beforeFilter, filterMismatchResult, "subscription_filter_mismatch")

	// Legacy scope takes priority over instructions mismatch.
	mcpSubExecSQL(t, `UPDATE subscriptions SET scope_mode='legacy_v1' WHERE id=$1`, uuid.MustParse(subID))
	beforeLegacy := mcpInstrSnapshot(t, subID)
	legacyResult := createWith(&ruleB)
	assertPending("legacy scope with instructions mismatch", beforeLegacy, legacyResult, "subscription_scope_mismatch")
	mcpSubExecSQL(t, `UPDATE subscriptions SET scope_mode='current' WHERE id=$1`, uuid.MustParse(subID))
	beforeRestored := mcpInstrSnapshot(t, subID)
	restoredResult := createWith(&ruleA2)
	assertReused("restored current scope and instructions", beforeRestored, restoredResult)

	// The read API reports the persisted instructions and no duplicate subscription exists.
	if got := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": subID}); got["instructions"] != "rule A" || got["instructions_revision"] != float64(1) {
		t.Fatalf("stored instructions changed after create attempts: %v", got)
	}
}

func mcpInstrCallAt(t *testing.T, base, token, name string, args any) (map[string]any, bool) {
	t.Helper()
	client := newMCPHarnessClient(base, token)
	defer client.close()
	if authErr, failed := client.initialize(t); failed {
		return authErr, true
	}
	return client.callTool(t, name, args)
}

// mcpInstrBigBodyBase starts an isolated router over the same test database with a production-sized
// request body limit so 16000-code-point instructions can reach MCP validation.
func mcpInstrBigBodyBase(t *testing.T) string {
	t.Helper()
	cfg := config.Config{
		Env: "test", PublicBaseURL: "https://events.test", BodyLimitBytes: 1 << 20,
		RequestValidationEnabled: true, LogLevel: "error",
	}
	srv := httpapi.NewServer(cfg, zap.NewNop(), store.New(testApp.Pool()), nil, nil, testApp.Pool())
	ts := httptest.NewServer(httpapi.NewRouter(httpapi.Dependencies{Logger: zap.NewNop(), Server: srv}))
	t.Cleanup(ts.Close)
	return ts.URL
}

// TestMCPSubscriptionInstructionsLimits verifies the 16000 Unicode code point limit through real MCP HTTP,
// including multibyte characters that would fail a byte or UTF-16 length check.
func TestMCPSubscriptionInstructionsLimits(t *testing.T) {
	base := mcpInstrBigBodyBase(t)
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGenericSource(t, "instr-limits-"+suffix)
	consumerID := createConsumerResource(t, "mcp-instr-limits-"+suffix)

	exact := strings.Repeat("😀", 16000)
	createArgs := mcpSubCreateArgs(consumerID, sourceID, nil)
	createArgs["instructions"] = exact
	result, isErr := mcpInstrCallAt(t, base, adminToken, "manage_subscription", createArgs)
	if isErr {
		t.Fatalf("create with 16000 code points failed: %v", result)
	}
	sub := result["subscription"].(map[string]any)
	if sub["instructions"] != exact || sub["instructions_revision"] != float64(1) {
		t.Fatalf("16000 code point instructions not preserved: revision=%v len=%d", sub["instructions_revision"], len(sub["instructions"].(string)))
	}
	subID := sub["id"].(string)
	baseline := mcpSubRESTGet(t, subID)

	tooLong := strings.Repeat("😀", 16001)
	result, isErr = mcpInstrCallAt(t, base, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID, "instructions": tooLong, "expected_revision": 1,
	})
	if !isErr || result["code"] != "invalid_request" {
		t.Fatalf("update with 16001 code points = %v (isErr=%v), want invalid_request", result, isErr)
	}
	if strings.Contains(result["message"].(string), "😀") {
		t.Fatalf("limit error echoed instruction text: %v", result)
	}
	if after := mcpSubRESTGet(t, subID); !reflect.DeepEqual(baseline, after) {
		t.Fatalf("rejected over-limit update changed subscription:\nbefore=%v\nafter=%v", baseline, after)
	}
}
