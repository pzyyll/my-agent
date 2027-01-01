package integration

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/store"
)

// ---- helpers ----

func mcpSubOK(t *testing.T, token, name string, args any) map[string]any {
	t.Helper()
	result, isErr := callMCP(t, token, name, args)
	if isErr {
		t.Fatalf("MCP %s returned error: %v", name, result)
	}
	if result == nil {
		t.Fatalf("MCP %s returned nil structured content", name)
	}
	return result
}

func mcpSubExpectError(t *testing.T, token, name string, args any, wantCode string) map[string]any {
	t.Helper()
	result, isErr := callMCP(t, token, name, args)
	if !isErr {
		t.Fatalf("MCP %s succeeded, want error %q: %v", name, wantCode, result)
	}
	if wantCode != "" {
		code, _ := result["code"].(string)
		if code != wantCode {
			t.Fatalf("MCP %s error code = %q, want %q: %v", name, code, wantCode, result)
		}
	}
	return result
}

func mcpSubStr(t *testing.T, m map[string]any, key string) string {
	t.Helper()
	v, ok := m[key].(string)
	if !ok || v == "" {
		t.Fatalf("expected non-empty string %q in %v", key, m)
	}
	return v
}

func mcpSubMap(t *testing.T, m map[string]any, key string) map[string]any {
	t.Helper()
	v, ok := m[key].(map[string]any)
	if !ok {
		t.Fatalf("expected object %q in %v", key, m)
	}
	return v
}

func mcpSubItems(t *testing.T, m map[string]any) []map[string]any {
	t.Helper()
	raw, ok := m["items"].([]any)
	if !ok {
		t.Fatalf("items must be an array: %v", m)
	}
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		obj, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("item is not an object: %v", item)
		}
		out = append(out, obj)
	}
	return out
}

func mcpSubInt(t *testing.T, m map[string]any, key string) int {
	t.Helper()
	v, ok := m[key].(float64)
	if !ok {
		t.Fatalf("expected number %q in %v", key, m)
	}
	return int(v)
}

func mcpSubListAll(t *testing.T, token, tool string, args map[string]any) []map[string]any {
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
		result := mcpSubOK(t, token, tool, pageArgs)
		items = append(items, mcpSubItems(t, result)...)
		next, _ := result["next_cursor"].(string)
		if next == "" {
			return items
		}
		cursor = next
	}
	t.Fatalf("MCP %s pagination exceeded 100 pages", tool)
	return nil
}

func mcpSubFindID(items []map[string]any, id string) int {
	count := 0
	for _, item := range items {
		if item["id"] == id {
			count++
		}
	}
	return count
}

func mcpSubCreateGenericSource(t *testing.T, label string) string {
	t.Helper()
	created := createSource(t, map[string]any{
		"name": "mcp-sub-generic-" + label, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	})
	return created["source"].(map[string]any)["id"].(string)
}

func mcpSubCreateGitHubSource(t *testing.T, label, repo string) string {
	t.Helper()
	created := createSource(t, map[string]any{
		"name": "mcp-sub-gh-" + label, "kind": "webhook", "provider": "github", "external_id": repo,
	})
	return created["source"].(map[string]any)["id"].(string)
}

func mcpSubCreateArgs(consumerID, sourceID string, filter any) map[string]any {
	args := map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "MCP test subscription"}
	if filter != nil {
		args["filter"] = filter
	}
	return args
}

func mcpSubCreateSub(t *testing.T, token, consumerID, sourceID string, filter any) map[string]any {
	t.Helper()
	result := mcpSubOK(t, token, "manage_subscription", mcpSubCreateArgs(consumerID, sourceID, filter))
	if changed, ok := result["changed"].(bool); !ok || !changed {
		t.Fatalf("manage_subscription create changed = %v, want true: %v", result["changed"], result)
	}
	if _, hasPending := result["pending_repair"]; hasPending {
		t.Fatalf("manage_subscription create unexpectedly returned pending_repair: %v", result)
	}
	if len(result) != 2 {
		t.Fatalf("manage_subscription create result keys = %v, want subscription and changed", result)
	}
	sub := mcpSubMap(t, result, "subscription")
	if enabled, _ := sub["enabled"].(bool); !enabled {
		t.Fatalf("created subscription is disabled: %v", sub)
	}
	return sub
}

func mcpSubManageUpdate(t *testing.T, token, subID string, filter any) map[string]any {
	t.Helper()
	return mcpSubOK(t, token, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": subID, "filter": filter,
	})
}

func mcpSubPendingReason(t *testing.T, result map[string]any) (string, string) {
	t.Helper()
	pending, ok := result["pending_repair"].(map[string]any)
	if !ok {
		t.Fatalf("pending_repair missing or not an object: %v", result)
	}
	return mcpSubStr(t, pending, "reason"), mcpSubStr(t, pending, "subscription_id")
}

func mcpSubRESTGet(t *testing.T, id string) map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/subscriptions/"+id, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST get subscription %s: HTTP %d: %s", id, resp.StatusCode, data)
	}
	return decode(t, data)
}

func mcpSubRESTCountPair(t *testing.T, consumerID, sourceID string) int {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/subscriptions?consumer_id="+consumerID+"&source_id="+sourceID+"&limit=100", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("REST list subscriptions: HTTP %d: %s", resp.StatusCode, data)
	}
	return len(decode(t, data)["items"].([]any))
}

func mcpSubDBFilterText(t *testing.T, id string) string {
	t.Helper()
	var filter string
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT filter::text FROM subscriptions WHERE id=$1`, uuid.MustParse(id)).Scan(&filter); err != nil {
		t.Fatalf("read subscription filter %s: %v", id, err)
	}
	return filter
}

func mcpSubDBScope(t *testing.T, id string) string {
	t.Helper()
	var scope string
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT scope_mode FROM subscriptions WHERE id=$1`, uuid.MustParse(id)).Scan(&scope); err != nil {
		t.Fatalf("read subscription scope %s: %v", id, err)
	}
	return scope
}

func mcpSubExecSQL(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := testApp.Pool().Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

// TestMCPSubscriptions covers list/get, manage_subscription(create/deleted/pause/resume) and unsubscribe.
func TestMCPSubscriptions(t *testing.T) {
	t.Run("create list get and scopes", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		sourceID := mcpSubCreateGenericSource(t, "crud-"+suffix)
		otherSourceID := mcpSubCreateGenericSource(t, "crud-other-"+suffix)
		consumerID := createConsumerResource(t, "mcp-sub-crud-"+suffix)
		otherConsumerID := createConsumerResource(t, "mcp-sub-crud-other-"+suffix)
		_, readKey := issueAPIKey(t, "mcp-sub-read-"+suffix, "subscriptions:read")
		_, writeKey := issueAPIKey(t, "mcp-sub-write-"+suffix, "subscriptions:write")
		_, manageKey := issueAPIKey(t, "mcp-sub-manage-"+suffix, "subscriptions:read", "subscriptions:write")

		sub := mcpSubCreateSub(t, manageKey, consumerID, sourceID, nil)
		subID := mcpSubStr(t, sub, "id")
		if sub["consumer_id"] != consumerID || sub["source_id"] != sourceID || sub["enabled"] != true || sub["scope_mode"] != "current" {
			t.Fatalf("unexpected created subscription: %v", sub)
		}
		if filter, ok := sub["filter"].(map[string]any); !ok || len(filter) != 0 {
			t.Fatalf("default filter = %v, want {}", sub["filter"])
		}

		// REST and MCP read the same resource with identical fields.
		restSub := mcpSubRESTGet(t, subID)
		if !reflect.DeepEqual(restSub, sub) {
			t.Fatalf("REST and MCP subscription differ:\nREST=%v\nMCP=%v", restSub, sub)
		}
		got := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": subID})
		if !reflect.DeepEqual(got, sub) {
			t.Fatalf("get_subscription = %v, want %v", got, sub)
		}

		// list_subscriptions filters by consumer_id and source_id and paginates without duplicates.
		resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
			"consumer_id": consumerID, "source_id": sourceID, "title": "MCP test subscription", "filter": map[string]any{"types": []any{"mcp.sub.other"}},
		}, nil)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("REST create second subscription: HTTP %d: %s", resp.StatusCode, data)
		}
		secondID := decode(t, data)["id"].(string)
		_ = mcpSubCreateSub(t, adminToken, otherConsumerID, otherSourceID, map[string]any{"types": []any{"mcp.sub.other"}})
		byConsumer := mcpSubListAll(t, readKey, "list_subscriptions", map[string]any{"consumer_id": consumerID})
		if len(byConsumer) != 2 || mcpSubFindID(byConsumer, subID) != 1 || mcpSubFindID(byConsumer, secondID) != 1 {
			t.Fatalf("list_subscriptions consumer filter = %v, want both subscriptions once", byConsumer)
		}
		bySource := mcpSubListAll(t, readKey, "list_subscriptions", map[string]any{"source_id": sourceID})
		if len(bySource) != 2 || mcpSubFindID(bySource, subID) != 1 || mcpSubFindID(bySource, secondID) != 1 {
			t.Fatalf("list_subscriptions source filter = %v, want both subscriptions once", bySource)
		}
		seen := map[string]bool{}
		cursor := ""
		for page := 0; page < 10; page++ {
			pageArgs := map[string]any{"source_id": sourceID, "limit": 1}
			if cursor != "" {
				pageArgs["cursor"] = cursor
			}
			pageResult := mcpSubOK(t, readKey, "list_subscriptions", pageArgs)
			pageItems := mcpSubItems(t, pageResult)
			if len(pageItems) > 1 {
				t.Fatalf("limit=1 page returned %d subscriptions", len(pageItems))
			}
			for _, item := range pageItems {
				id := mcpSubStr(t, item, "id")
				if seen[id] {
					t.Fatalf("list_subscriptions repeated %s across pages", id)
				}
				seen[id] = true
			}
			next, _ := pageResult["next_cursor"].(string)
			if next == "" {
				break
			}
			cursor = next
		}
		if len(seen) != 2 || !seen[subID] || !seen[secondID] {
			t.Fatalf("paginated list_subscriptions saw %v, want %s and %s", seen, subID, secondID)
		}

		// Invalid inputs are rejected and unknown ids are not found.
		mcpSubExpectError(t, readKey, "get_subscription", map[string]any{"subscription_id": uuid.NewString()}, "not_found")
		mcpSubExpectError(t, readKey, "get_subscription", map[string]any{"subscription_id": "not-a-uuid"}, "invalid_request")
		mcpSubExpectError(t, readKey, "get_subscription", map[string]any{"subscription_id": subID, "extra": true}, "invalid_request")
		mcpSubExpectError(t, readKey, "list_subscriptions", map[string]any{"extra": true}, "invalid_request")
		mcpSubExpectError(t, readKey, "list_subscriptions", map[string]any{"limit": 0}, "invalid_request")
		mcpSubExpectError(t, readKey, "list_subscriptions", map[string]any{"limit": 101}, "invalid_request")
		mcpSubExpectError(t, readKey, "list_subscriptions", map[string]any{"consumer_id": "not-a-uuid"}, "invalid_request")

		// Scope checks: list/get need subscriptions:read, manage needs read and write, unauthorized writes have no effect.
		mcpSubExpectError(t, writeKey, "list_subscriptions", map[string]any{}, "forbidden")
		mcpSubExpectError(t, writeKey, "get_subscription", map[string]any{"subscription_id": subID}, "forbidden")
		mcpSubExpectError(t, writeKey, "manage_subscription", mcpSubCreateArgs(otherConsumerID, otherSourceID, nil), "forbidden")
		mcpSubExpectError(t, readKey, "manage_subscription", mcpSubCreateArgs(otherConsumerID, otherSourceID, nil), "forbidden")
		mcpSubExpectError(t, readKey, "manage_subscription", map[string]any{"action": "pause", "subscription_id": subID}, "forbidden")
		if n := mcpSubRESTCountPair(t, otherConsumerID, otherSourceID); n != 1 {
			t.Fatalf("forbidden manage_subscription created subscriptions: count=%d", n)
		}
	})

	t.Run("create equivalence pending repair and validation", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		sourceID := mcpSubCreateGitHubSource(t, "create-"+suffix, "acme/mcp-sub-create-"+suffix)
		consumerID := createConsumerResource(t, "mcp-sub-equiv-"+suffix)
		legacyFilter := map[string]any{
			"types":          []any{"github.pull_request.*", "github.issue.opened"},
			"exclude_actors": []any{"bot-a", "bot-b"},
			"conditions": []any{
				map[string]any{"field": "attempt", "operator": "in", "values": []any{1, true}},
			},
		}
		sub := mcpSubCreateSub(t, adminToken, consumerID, sourceID, legacyFilter)
		subID := mcpSubStr(t, sub, "id")
		storedFilter := mcpSubRESTGet(t, subID)["filter"]

		// Equivalent filter (order and duplicates differ, JSON types are kept) is reused without a write.
		equivalent := map[string]any{
			"types":          []any{"github.issue.opened", "github.pull_request.*", "github.issue.opened"},
			"exclude_actors": []any{"bot-b", "bot-a", "bot-b"},
			"conditions": []any{
				map[string]any{"field": "attempt", "operator": "in", "values": []any{true, 1, true}},
			},
		}
		reused := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(consumerID, sourceID, equivalent))
		if changed, _ := reused["changed"].(bool); changed {
			t.Fatalf("equivalent create reported changed=true: %v", reused)
		}
		if _, hasPending := reused["pending_repair"]; hasPending {
			t.Fatalf("equivalent create reported pending_repair: %v", reused)
		}
		if got := mcpSubStr(t, mcpSubMap(t, reused, "subscription"), "id"); got != subID {
			t.Fatalf("equivalent create id = %s, want %s", got, subID)
		}
		if n := mcpSubRESTCountPair(t, consumerID, sourceID); n != 1 {
			t.Fatalf("equivalent create added subscriptions: count=%d", n)
		}
		if got := mcpSubRESTGet(t, subID)["filter"]; !reflect.DeepEqual(got, storedFilter) {
			t.Fatalf("equivalent create rewrote filter: %v -> %v", storedFilter, got)
		}

		// Different JSON value type is a different filter and never overwrites the stored subscription.
		typedMismatch := map[string]any{
			"types":          []any{"github.pull_request.*", "github.issue.opened"},
			"exclude_actors": []any{"bot-a", "bot-b"},
			"conditions": []any{
				map[string]any{"field": "attempt", "operator": "in", "values": []any{"1", true}},
			},
		}
		mismatch := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(consumerID, sourceID, typedMismatch))
		if changed, _ := mismatch["changed"].(bool); changed {
			t.Fatalf("mismatched create reported changed=true: %v", mismatch)
		}
		reason, pendingSubID := mcpSubPendingReason(t, mismatch)
		if reason != "subscription_filter_mismatch" || pendingSubID != subID {
			t.Fatalf("typed mismatch pending = %q/%q, want subscription_filter_mismatch/%s", reason, pendingSubID, subID)
		}
		if got := mcpSubStr(t, mcpSubMap(t, mismatch, "subscription"), "id"); got != subID {
			t.Fatalf("mismatched create returned subscription %s, want %s", got, subID)
		}
		if got := mcpSubRESTGet(t, subID)["filter"]; !reflect.DeepEqual(got, storedFilter) {
			t.Fatalf("mismatched create overwrote filter: %v -> %v", storedFilter, got)
		}
		if n := mcpSubRESTCountPair(t, consumerID, sourceID); n != 1 {
			t.Fatalf("mismatched create added subscriptions: count=%d", n)
		}

		// Disabled existing subscription is reported as pending repair and left disabled.
		paused := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": subID})
		if changed, _ := paused["changed"].(bool); !changed {
			t.Fatalf("pause did not report changed: %v", paused)
		}
		disabled := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(consumerID, sourceID, legacyFilter))
		if changed, _ := disabled["changed"].(bool); changed {
			t.Fatalf("disabled create reported changed=true: %v", disabled)
		}
		reason, pendingSubID = mcpSubPendingReason(t, disabled)
		disabledSub := mcpSubMap(t, disabled, "subscription")
		if reason != "subscription_disabled" || pendingSubID != subID || disabledSub["enabled"] != false {
			t.Fatalf("disabled pending = %q/%s sub=%v, want subscription_disabled/%s disabled", reason, pendingSubID, disabledSub, subID)
		}
		if got := mcpSubRESTGet(t, subID); got["enabled"] != false || !reflect.DeepEqual(got["filter"], storedFilter) {
			t.Fatalf("disabled create changed existing subscription: %v", got)
		}
		resumed := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": subID})
		if changed, _ := resumed["changed"].(bool); !changed {
			t.Fatalf("resume did not report changed: %v", resumed)
		}
		reusedAgain := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(consumerID, sourceID, legacyFilter))
		if changed, _ := reusedAgain["changed"].(bool); changed {
			t.Fatalf("re-enabled equivalent create reported changed=true: %v", reusedAgain)
		}
		if _, hasPending := reusedAgain["pending_repair"]; hasPending {
			t.Fatalf("re-enabled equivalent create reported pending_repair: %v", reusedAgain)
		}

		// A legacy-scoped subscription is never presented as an equivalent current subscription.
		mcpSubExecSQL(t, `UPDATE subscriptions SET scope_mode='legacy_v1' WHERE id=$1`, uuid.MustParse(subID))
		legacyScope := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(consumerID, sourceID, legacyFilter))
		if changed, _ := legacyScope["changed"].(bool); changed {
			t.Fatalf("legacy scope create reported changed=true: %v", legacyScope)
		}
		reason, pendingSubID = mcpSubPendingReason(t, legacyScope)
		if reason != "subscription_scope_mismatch" || pendingSubID != subID {
			t.Fatalf("legacy scope pending = %q/%q, want subscription_scope_mismatch/%s", reason, pendingSubID, subID)
		}
		if got := mcpSubRESTGet(t, subID); got["scope_mode"] != "legacy_v1" || !reflect.DeepEqual(got["filter"], storedFilter) {
			t.Fatalf("legacy scope create changed existing subscription: %v", got)
		}
		if n := mcpSubRESTCountPair(t, consumerID, sourceID); n != 1 {
			t.Fatalf("legacy scope create added subscriptions: count=%d", n)
		}

		// Event-rule filters are a distinct form: order/duplicate-equivalent rules are reused, other forms mismatch.
		ruleConsumer := createConsumerResource(t, "mcp-sub-rules-"+suffix)
		ruleSource := mcpSubCreateGitHubSource(t, "rules-"+suffix, "acme/mcp-sub-rules-"+suffix)
		rulesFilter := map[string]any{
			"exclude_actors": []any{"bot"},
			"rules": []any{
				map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
					map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure", "cancelled"}},
				}},
				map[string]any{"type": "github.issue.opened"},
			},
		}
		rulesSub := mcpSubCreateSub(t, adminToken, ruleConsumer, ruleSource, rulesFilter)
		rulesSubID := mcpSubStr(t, rulesSub, "id")
		equivalentRules := map[string]any{
			"exclude_actors": []any{"bot", "bot"},
			"rules": []any{
				map[string]any{"type": "github.issue.opened"},
				map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
					map[string]any{"field": "conclusion", "operator": "in", "values": []any{"cancelled", "failure", "cancelled"}},
				}},
			},
		}
		reusedRules := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(ruleConsumer, ruleSource, equivalentRules))
		if changed, _ := reusedRules["changed"].(bool); changed {
			t.Fatalf("equivalent rules create reported changed=true: %v", reusedRules)
		}
		if _, hasPending := reusedRules["pending_repair"]; hasPending {
			t.Fatalf("equivalent rules create reported pending_repair: %v", reusedRules)
		}
		if got := mcpSubStr(t, mcpSubMap(t, reusedRules, "subscription"), "id"); got != rulesSubID {
			t.Fatalf("equivalent rules id = %s, want %s", got, rulesSubID)
		}
		noActors := map[string]any{
			"rules": []any{
				map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
					map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure", "cancelled"}},
				}},
				map[string]any{"type": "github.issue.opened"},
			},
		}
		rulesMismatch := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(ruleConsumer, ruleSource, noActors))
		if changed, _ := rulesMismatch["changed"].(bool); changed {
			t.Fatalf("rules without exclude_actors reported changed=true: %v", rulesMismatch)
		}
		if reason, _ := mcpSubPendingReason(t, rulesMismatch); reason != "subscription_filter_mismatch" {
			t.Fatalf("rules mismatch reason = %q", reason)
		}
		legacyOnRules := mcpSubOK(t, adminToken, "manage_subscription", mcpSubCreateArgs(ruleConsumer, ruleSource, map[string]any{"types": []any{"github.issue.opened"}}))
		if changed, _ := legacyOnRules["changed"].(bool); changed {
			t.Fatalf("legacy filter matched rules subscription: %v", legacyOnRules)
		}
		if reason, _ := mcpSubPendingReason(t, legacyOnRules); reason != "subscription_filter_mismatch" {
			t.Fatalf("legacy-on-rules mismatch reason = %q", reason)
		}

		// Invalid create input never writes and reports specific errors.
		invalidFilters := []struct {
			name   string
			filter any
		}{
			{"empty rules", map[string]any{"rules": []any{}}},
			{"rules with types", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "types": []any{}}},
			{"rules with conditions", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "conditions": []any{}}},
			{"malformed wildcard", map[string]any{"types": []any{"github.pull_request.*.edited"}}},
			{"unknown property", map[string]any{"unknown": []any{}}},
			{"null filter", nil},
			{"array filter", []any{}},
		}
		for _, tc := range invalidFilters {
			args := map[string]any{"action": "create", "consumer_id": ruleConsumer, "source_id": ruleSource, "title": "MCP test subscription"}
			if tc.name != "null filter" {
				args["filter"] = tc.filter
			} else {
				args["filter"] = nil
			}
			mcpSubExpectError(t, adminToken, "manage_subscription", args, "invalid_request")
		}
		if n := mcpSubRESTCountPair(t, ruleConsumer, ruleSource); n != 1 {
			t.Fatalf("invalid creates changed subscription count: %d", n)
		}
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "create", "source_id": ruleSource, "title": "MCP test subscription"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "create", "consumer_id": ruleConsumer, "title": "MCP test subscription"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "create", "consumer_id": ruleConsumer, "source_id": ruleSource, "subscription_id": rulesSubID, "title": "MCP test subscription"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "create", "consumer_id": ruleConsumer, "source_id": ruleSource, "enabled": false, "title": "MCP test subscription"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "create", "consumer_id": "bad", "source_id": ruleSource, "title": "MCP test subscription"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "create", "consumer_id": uuid.NewString(), "source_id": ruleSource, "title": "MCP test subscription"}, "not_found")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "create", "consumer_id": ruleConsumer, "source_id": uuid.NewString(), "title": "MCP test subscription"}, "not_found")
	})

	t.Run("update merge preserve and reject", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		sourceID := mcpSubCreateGitHubSource(t, "update-"+suffix, "acme/mcp-sub-update-"+suffix)
		consumerID := createConsumerResource(t, "mcp-sub-update-"+suffix)
		baseFilter := map[string]any{
			"types":          []any{"github.workflow_run.completed"},
			"exclude_actors": []any{"bot"},
			"conditions": []any{
				map[string]any{"field": "conclusion", "operator": "in", "values": []any{"success"}},
			},
		}
		sub := mcpSubCreateSub(t, adminToken, consumerID, sourceID, baseFilter)
		subID := mcpSubStr(t, sub, "id")

		// Exclude-actors patch preserves unspecified types and conditions.
		updated := mcpSubManageUpdate(t, adminToken, subID, map[string]any{"exclude_actors": []any{"bot", "dependabot[bot]"}})
		if changed, _ := updated["changed"].(bool); !changed {
			t.Fatalf("exclude_actors update reported changed=false: %v", updated)
		}
		scAssertJSONEqual(t, mcpSubMap(t, updated, "subscription")["filter"], `{"types":["github.workflow_run.completed"],"exclude_actors":["bot","dependabot[bot]"],"conditions":[{"field":"conclusion","operator":"in","values":["success"]}]}`)

		// Conditions patch replaces conditions only, preserving types and actors.
		updated = mcpSubManageUpdate(t, adminToken, subID, map[string]any{"conditions": []any{
			map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure"}},
		}})
		if changed, _ := updated["changed"].(bool); !changed {
			t.Fatalf("conditions update reported changed=false: %v", updated)
		}
		scAssertJSONEqual(t, mcpSubMap(t, updated, "subscription")["filter"], `{"types":["github.workflow_run.completed"],"exclude_actors":["bot","dependabot[bot]"],"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}`)

		// Explicit [] clears conditions while keeping types and actors.
		updated = mcpSubManageUpdate(t, adminToken, subID, map[string]any{"conditions": []any{}})
		if changed, _ := updated["changed"].(bool); !changed {
			t.Fatalf("clear conditions update reported changed=false: %v", updated)
		}
		scAssertJSONEqual(t, mcpSubMap(t, updated, "subscription")["filter"], `{"types":["github.workflow_run.completed"],"exclude_actors":["bot","dependabot[bot]"]}`)

		// Semantically identical patch does not write and leaves updated_at unchanged.
		beforeNoop := mcpSubRESTGet(t, subID)
		noop := mcpSubManageUpdate(t, adminToken, subID, map[string]any{"exclude_actors": []any{"dependabot[bot]", "bot", "bot"}})
		if changed, _ := noop["changed"].(bool); changed {
			t.Fatalf("semantic no-op update reported changed=true: %v", noop)
		}
		afterNoop := mcpSubRESTGet(t, subID)
		if !reflect.DeepEqual(beforeNoop, afterNoop) {
			t.Fatalf("no-op update changed subscription:\nbefore=%v\nafter=%v", beforeNoop, afterNoop)
		}

		// A rules patch replaces types/conditions, preserves exclude_actors, and never changes scope.
		rules := []any{
			map[string]any{"type": "github.issue.opened"},
			map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
				map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure", "cancelled"}},
			}},
		}
		updated = mcpSubManageUpdate(t, adminToken, subID, map[string]any{"rules": rules})
		if changed, _ := updated["changed"].(bool); !changed {
			t.Fatalf("rules update reported changed=false: %v", updated)
		}
		scAssertJSONEqual(t, mcpSubMap(t, updated, "subscription")["filter"], `{"exclude_actors":["bot","dependabot[bot]"],"rules":[{"type":"github.issue.opened"},{"type":"github.workflow_run.completed","conditions":[{"field":"conclusion","operator":"in","values":["failure","cancelled"]}]}]}`)
		if scope := mcpSubMap(t, updated, "subscription")["scope_mode"]; scope != "current" {
			t.Fatalf("rules update changed scope_mode = %v", scope)
		}

		// Reordered/duplicated rules and condition values are a semantic no-op.
		reordered := []any{
			map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
				map[string]any{"field": "conclusion", "operator": "in", "values": []any{"cancelled", "failure", "cancelled"}},
			}},
			map[string]any{"type": "github.issue.opened"},
			map[string]any{"type": "github.issue.opened"},
		}
		beforeRulesNoop := mcpSubRESTGet(t, subID)
		rulesNoop := mcpSubManageUpdate(t, adminToken, subID, map[string]any{"rules": reordered})
		if changed, _ := rulesNoop["changed"].(bool); changed {
			t.Fatalf("reordered rules update reported changed=true: %v", rulesNoop)
		}
		if after := mcpSubRESTGet(t, subID); !reflect.DeepEqual(beforeRulesNoop, after) {
			t.Fatalf("reordered rules no-op changed subscription:\nbefore=%v\nafter=%v", beforeRulesNoop, after)
		}

		// Clearing exclude_actors preserves rules.
		updated = mcpSubManageUpdate(t, adminToken, subID, map[string]any{"exclude_actors": []any{}})
		if changed, _ := updated["changed"].(bool); !changed {
			t.Fatalf("clear exclude_actors update reported changed=false: %v", updated)
		}
		scAssertJSONEqual(t, mcpSubMap(t, updated, "subscription")["filter"], `{"rules":[{"type":"github.issue.opened"},{"type":"github.workflow_run.completed","conditions":[{"field":"conclusion","operator":"in","values":["failure","cancelled"]}]}]}`)

		// Dangerous patches are rejected without writes.
		beforeReject := mcpSubRESTGet(t, subID)
		rejects := []struct {
			name   string
			filter any
		}{
			{"empty patch", map[string]any{}},
			{"empty rules", map[string]any{"rules": []any{}}},
			{"rules and conditions mixed", map[string]any{"rules": rules, "conditions": []any{}}},
			{"rules and types mixed", map[string]any{"rules": rules, "types": []any{"github.issue.opened"}}},
			{"types cannot be patched", map[string]any{"types": []any{"github.issue.opened"}}},
			{"conditions patch on rules subscription", map[string]any{"conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []any{"success"}}}}},
			{"clear conditions on rules subscription", map[string]any{"conditions": []any{}}},
			{"retired grouped rule", map[string]any{"rules": []any{map[string]any{"types": []any{"github.issue.opened"}}}}},
			{"empty rule type", map[string]any{"rules": []any{map[string]any{"type": ""}}}},
			{"null rules", map[string]any{"rules": nil}},
			{"null conditions", map[string]any{"conditions": nil}},
			{"unknown patch property", map[string]any{"unknown": []any{}}},
			{"exclude_actors not array", map[string]any{"exclude_actors": "bot"}},
			{"malformed wildcard rule", map[string]any{"rules": []any{map[string]any{"type": "github.pull_request.*.edited"}}}},
		}
		for _, tc := range rejects {
			mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{
				"action": "update", "subscription_id": subID, "filter": tc.filter,
			}, "invalid_request")
			if after := mcpSubRESTGet(t, subID); !reflect.DeepEqual(beforeReject, after) {
				t.Fatalf("rejected update %q changed subscription:\nbefore=%v\nafter=%v", tc.name, beforeReject, after)
			}
		}
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "update", "subscription_id": subID}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "update", "subscription_id": subID, "filter": map[string]any{"exclude_actors": []any{"x"}}, "source_id": sourceID}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "update", "subscription_id": subID, "filter": map[string]any{"exclude_actors": []any{"x"}}, "consumer_id": consumerID}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "update", "subscription_id": "not-a-uuid", "filter": map[string]any{"conditions": []any{}}}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "update", "subscription_id": uuid.NewString(), "filter": map[string]any{"conditions": []any{}}}, "not_found")

		// Updating a legacy-scoped subscription preserves its scope marker and unspecified fields.
		legacyConsumer := createConsumerResource(t, "mcp-sub-update-legacy-"+suffix)
		legacySource := mcpSubCreateGitHubSource(t, "update-legacy-"+suffix, "acme/mcp-sub-update-legacy-"+suffix)
		legacySub := mcpSubCreateSub(t, adminToken, legacyConsumer, legacySource, baseFilter)
		legacyID := mcpSubStr(t, legacySub, "id")
		mcpSubExecSQL(t, `UPDATE subscriptions SET scope_mode='legacy_v1' WHERE id=$1`, uuid.MustParse(legacyID))
		legacyUpdated := mcpSubManageUpdate(t, adminToken, legacyID, map[string]any{"exclude_actors": []any{"other"}})
		if changed, _ := legacyUpdated["changed"].(bool); !changed {
			t.Fatalf("legacy update reported changed=false: %v", legacyUpdated)
		}
		legacyView := mcpSubRESTGet(t, legacyID)
		if legacyView["scope_mode"] != "legacy_v1" {
			t.Fatalf("legacy update changed scope_mode to %v", legacyView["scope_mode"])
		}
		scAssertJSONEqual(t, legacyView["filter"], `{"types":["github.workflow_run.completed"],"exclude_actors":["other"],"conditions":[{"field":"conclusion","operator":"in","values":["success"]}]}`)

		// A stored filter that is missing or malformed cannot be merged safely; reject instead of widening.
		brokenConsumer := createConsumerResource(t, "mcp-sub-update-broken-"+suffix)
		brokenSub := mcpSubCreateSub(t, adminToken, brokenConsumer, sourceID, baseFilter)
		brokenID := mcpSubStr(t, brokenSub, "id")
		for _, stored := range []string{`null`, `{"rules":[{"types":["github.issue.opened"]}]}`, `{"rules":[]}`, `{"unknown":[]}`} {
			mcpSubExecSQL(t, `UPDATE subscriptions SET filter=$2::jsonb WHERE id=$1`, uuid.MustParse(brokenID), stored)
			beforeStored := mcpSubDBFilterText(t, brokenID)
			mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{
				"action": "update", "subscription_id": brokenID, "filter": map[string]any{"exclude_actors": []any{"bot"}},
			}, "invalid_request")
			if got := mcpSubDBFilterText(t, brokenID); got != beforeStored {
				t.Fatalf("unsafe update overwrote stored filter %q with %q", beforeStored, got)
			}
		}
	})

	t.Run("pause resume unsubscribe isolation", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		sourceID := mcpSubCreateGenericSource(t, "isolation-"+suffix)
		var resp *http.Response
		var data []byte
		consumerA := createConsumerResource(t, "mcp-sub-iso-a-"+suffix)
		consumerB := createConsumerResource(t, "mcp-sub-iso-b-"+suffix)
		_, readKey := issueAPIKey(t, "mcp-sub-iso-read-"+suffix, "subscriptions:read")
		_, writeKey := issueAPIKey(t, "mcp-sub-iso-write-"+suffix, "subscriptions:write")

		subA := mcpSubCreateSub(t, adminToken, consumerA, sourceID, map[string]any{"types": []any{"mcp.iso.a"}})
		subB := mcpSubCreateSub(t, adminToken, consumerB, sourceID, map[string]any{"types": []any{"mcp.iso.b"}})
		subAID, subBID := mcpSubStr(t, subA, "id"), mcpSubStr(t, subB, "id")
		subBFilter := mcpSubRESTGet(t, subBID)["filter"]

		paused := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": subAID})
		if changed, _ := paused["changed"].(bool); !changed {
			t.Fatalf("pause reported changed=false: %v", paused)
		}
		if pausedSub := mcpSubMap(t, paused, "subscription"); pausedSub["enabled"] != false {
			t.Fatalf("pause enabled = %v, want false", pausedSub["enabled"])
		}
		if got := mcpSubRESTGet(t, subAID); got["enabled"] != false {
			t.Fatalf("REST sees subscription enabled=%v after pause", got["enabled"])
		}
		if got := mcpSubRESTGet(t, subBID); got["enabled"] != true || !reflect.DeepEqual(got["filter"], subBFilter) {
			t.Fatalf("pausing one subscription affected sibling: %v", got)
		}
		resp, data = call(t, http.MethodGet, "/api/v1/sources/"+sourceID, adminToken, nil, nil)
		if resp.StatusCode != http.StatusOK || decode(t, data)["source"].(map[string]any)["status"] != "active" {
			t.Fatalf("pausing subscription changed source: HTTP %d: %s", resp.StatusCode, data)
		}
		pausedAgain := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": subAID})
		if changed, _ := pausedAgain["changed"].(bool); changed {
			t.Fatalf("second pause reported changed=true: %v", pausedAgain)
		}
		resumed := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": subAID})
		if changed, _ := resumed["changed"].(bool); !changed {
			t.Fatalf("resume reported changed=false: %v", resumed)
		}
		if resumedSub := mcpSubMap(t, resumed, "subscription"); resumedSub["enabled"] != true {
			t.Fatalf("resume enabled = %v, want true", resumedSub["enabled"])
		}
		resumedAgain := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": subAID})
		if changed, _ := resumedAgain["changed"].(bool); changed {
			t.Fatalf("second resume reported changed=true: %v", resumedAgain)
		}

		// Action-specific parameters are strict.
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": subAID, "filter": map[string]any{}}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": subAID, "source_id": sourceID}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "pause"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": "not-a-uuid"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": uuid.NewString()}, "not_found")
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{"action": "delete", "subscription_id": subAID}, "invalid_request")

		// unsubscribe needs only subscriptions:write and removes only the named subscription.
		deleted := mcpSubOK(t, writeKey, "unsubscribe", map[string]any{"subscription_id": subAID})
		if deleted["deleted"] != true || deleted["subscription_id"] != subAID || len(deleted) != 2 {
			t.Fatalf("unsubscribe result = %v, want {subscription_id,deleted}", deleted)
		}
		resp, _ = call(t, http.MethodGet, "/api/v1/subscriptions/"+subAID, adminToken, nil, nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("unsubscribed subscription still readable: HTTP %d", resp.StatusCode)
		}
		if got := mcpSubRESTGet(t, subBID); got["enabled"] != true || !reflect.DeepEqual(got["filter"], subBFilter) || got["source_id"] != sourceID {
			t.Fatalf("unsubscribe affected sibling subscription: %v", got)
		}
		resp, data = call(t, http.MethodGet, "/api/v1/sources/"+sourceID, adminToken, nil, nil)
		if resp.StatusCode != http.StatusOK || decode(t, data)["source"].(map[string]any)["status"] != "active" {
			t.Fatalf("unsubscribe changed source: HTTP %d: %s", resp.StatusCode, data)
		}
		remaining := mcpSubListAll(t, readKey, "list_subscriptions", map[string]any{"source_id": sourceID})
		if len(remaining) != 1 || remaining[0]["id"] != subBID {
			t.Fatalf("subscriptions after unsubscribe = %v, want only %s", remaining, subBID)
		}
		mcpSubExpectError(t, adminToken, "unsubscribe", map[string]any{"subscription_id": subAID}, "not_found")
		mcpSubExpectError(t, adminToken, "unsubscribe", map[string]any{"subscription_id": uuid.NewString()}, "not_found")
		mcpSubExpectError(t, adminToken, "unsubscribe", map[string]any{"subscription_id": "not-a-uuid"}, "invalid_request")
		mcpSubExpectError(t, adminToken, "unsubscribe", map[string]any{"subscription_id": subBID, "extra": true}, "invalid_request")
		mcpSubExpectError(t, readKey, "unsubscribe", map[string]any{"subscription_id": subBID}, "forbidden")
		if got := mcpSubRESTGet(t, subBID); got["id"] != subBID {
			t.Fatalf("forbidden unsubscribe removed subscription: %v", got)
		}
	})

	t.Run("concurrent merge keeps both fields", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		sourceID := mcpSubCreateGitHubSource(t, "concurrent-"+suffix, "acme/mcp-sub-concurrent-"+suffix)
		consumerID := createConsumerResource(t, "mcp-sub-concurrent-"+suffix)
		sub := mcpSubCreateSub(t, adminToken, consumerID, sourceID, map[string]any{"types": []any{"github.issue.opened"}})
		subID := mcpSubStr(t, sub, "id")

		for round := 0; round < 5; round++ {
			conditions := []any{map[string]any{
				"field": "attempt", "operator": "in", "values": []any{fmt.Sprintf("round-%d", round)},
			}}
			actors := []any{fmt.Sprintf("bot-%d", round)}
			var wg sync.WaitGroup
			errs := make(chan string, 2)
			start := make(chan struct{})
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				result, isErr := callMCP(t, adminToken, "manage_subscription", map[string]any{
					"action": "update", "subscription_id": subID, "filter": map[string]any{"conditions": conditions},
				})
				if isErr {
					errs <- fmt.Sprintf("conditions update failed: %v", result)
				}
			}()
			go func() {
				defer wg.Done()
				<-start
				result, isErr := callMCP(t, adminToken, "manage_subscription", map[string]any{
					"action": "update", "subscription_id": subID, "filter": map[string]any{"exclude_actors": actors},
				})
				if isErr {
					errs <- fmt.Sprintf("actors update failed: %v", result)
				}
			}()
			close(start)
			wg.Wait()
			close(errs)
			for msg := range errs {
				t.Fatal(msg)
			}
			filter := mcpSubRESTGet(t, subID)["filter"].(map[string]any)
			if filter["types"] == nil {
				t.Fatalf("round %d lost original types: %v", round, filter)
			}
			if filter["conditions"] == nil {
				t.Fatalf("round %d lost conditions: %v", round, filter)
			}
			if filter["exclude_actors"] == nil {
				t.Fatalf("round %d lost exclude_actors: %v", round, filter)
			}
		}
	})

	t.Run("concurrent store update serializes on row lock", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		sourceID := mcpSubCreateGitHubSource(t, "roclock-"+suffix, "acme/mcp-sub-roclock-"+suffix)
		consumerID := createConsumerResource(t, "mcp-sub-roclock-"+suffix)
		sub := mcpSubCreateSub(t, adminToken, consumerID, sourceID, map[string]any{"types": []any{"github.issue.opened"}})
		subUUID := uuid.MustParse(mcpSubStr(t, sub, "id"))
		st := store.New(testApp.Pool())
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		entered := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		releaseFirst := func() { releaseOnce.Do(func() { close(release) }) }
		defer releaseFirst()
		firstDone := make(chan error, 1)
		go func() {
			_, changed, err := st.UpdateSubscription(ctx, subUUID, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
				close(entered)
				select {
				case <-release:
				case <-ctx.Done():
					return cur, false, ctx.Err()
				}
				next := cur
				next.Filter = json.RawMessage(`{"types":["github.issue.opened"],"conditions":[{"field":"conclusion","operator":"in","values":["failure"]}]}`)
				return next, true, nil
			})
			if err == nil && !changed {
				err = fmt.Errorf("first update reported changed=false")
			}
			firstDone <- err
		}()
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("first store update did not enter mutate")
		}

		secondEntered := make(chan struct{})
		secondDone := make(chan error, 1)
		var secondFilter string
		go func() {
			_, _, err := st.UpdateSubscription(ctx, subUUID, func(cur store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
				secondFilter = string(cur.Filter)
				close(secondEntered)
				return cur, false, nil
			})
			secondDone <- err
		}()
		select {
		case <-secondEntered:
			releaseFirst()
			t.Fatal("second store update entered before the first committed; concurrent updates did not serialize on the row lock")
		case <-time.After(250 * time.Millisecond):
		}
		releaseFirst()
		if err := <-firstDone; err != nil {
			t.Fatalf("first store update: %v", err)
		}
		select {
		case <-secondEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("second store update did not proceed after the first committed")
		}
		if err := <-secondDone; err != nil {
			t.Fatalf("second store update: %v", err)
		}
		if !strings.Contains(secondFilter, "failure") {
			t.Fatalf("second store update read stale filter %s, want the first committed filter", secondFilter)
		}
	})
}

// ---- preview ----

func mcpSubSeedEvent(t *testing.T, sourceID uuid.UUID, externalID, eventType string, receivedAt time.Time, payload map[string]any) uuid.UUID {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal event payload: %v", err)
	}
	id := uuid.New()
	if _, err := testApp.Pool().Exec(context.Background(),
		`INSERT INTO events(id, source_id, external_id, type, payload, source_uri, occurred_at, received_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)`,
		id, sourceID, externalID, eventType, string(raw), "https://github.com/test", receivedAt, receivedAt); err != nil {
		t.Fatalf("seed event %s: %v", externalID, err)
	}
	return id
}

type mcpSubPreviewWant struct {
	matched bool
	reasons []string
}

func mcpSubPreviewOK(t *testing.T, token string, args any) (map[string]any, map[string]map[string]any) {
	t.Helper()
	result := mcpSubOK(t, token, "preview_subscription", args)
	if len(result) != 3 {
		t.Fatalf("preview result keys = %v, want only sample_size, matched_count, items", result)
	}
	for _, key := range []string{"sample_size", "matched_count", "items"} {
		if _, ok := result[key]; !ok {
			t.Fatalf("preview result missing %q: %v", key, result)
		}
	}
	rawItems, ok := result["items"].([]any)
	if !ok {
		t.Fatalf("preview items must be an array: %v", result)
	}
	byID := make(map[string]map[string]any, len(rawItems))
	for i, raw := range rawItems {
		item, ok := raw.(map[string]any)
		if !ok {
			t.Fatalf("preview item %d is not an object: %v", i, raw)
		}
		if len(item) != 4 {
			t.Fatalf("preview item %d keys = %v, want only event_id, type, matched, reasons", i, item)
		}
		for _, key := range []string{"event_id", "type", "matched", "reasons"} {
			if _, ok := item[key]; !ok {
				t.Fatalf("preview item %d missing %q: %v", i, key, item)
			}
		}
		reasons, ok := item["reasons"].([]any)
		if !ok {
			t.Fatalf("preview item %d reasons must be an array (not null): %v", i, item)
		}
		if len(reasons) == 0 && item["matched"] != true {
			t.Fatalf("preview item %d unmatched with empty reasons: %v", i, item)
		}
		id, _ := item["event_id"].(string)
		if id == "" || byID[id] != nil {
			t.Fatalf("preview item %d has invalid or duplicate event_id: %v", i, item)
		}
		byID[id] = item
	}
	if len(byID) != len(rawItems) || mcpSubInt(t, result, "sample_size") != len(rawItems) {
		t.Fatalf("preview sample_size=%v items=%d, want equal", result["sample_size"], len(rawItems))
	}
	return result, byID
}

func mcpSubCheckPreviewItem(t *testing.T, items map[string]map[string]any, eventID, eventType string, want mcpSubPreviewWant) {
	t.Helper()
	item, ok := items[eventID]
	if !ok {
		t.Fatalf("preview missing event %s", eventID)
	}
	if item["type"] != eventType {
		t.Fatalf("preview %s type = %v, want %q", eventID, item["type"], eventType)
	}
	if item["matched"] != want.matched {
		t.Fatalf("preview %s matched = %v, want %v (item %v)", eventID, item["matched"], want.matched, item)
	}
	rawReasons := item["reasons"].([]any)
	reasons := make([]string, 0, len(rawReasons))
	for _, r := range rawReasons {
		reasons = append(reasons, r.(string))
	}
	if want.reasons == nil {
		want.reasons = []string{}
	}
	if !reflect.DeepEqual(reasons, want.reasons) {
		t.Fatalf("preview %s reasons = %v, want %v (item %v)", eventID, reasons, want.reasons, item)
	}
}

func mcpSubPreviewCounts(t *testing.T, result map[string]any, items map[string]map[string]any, wantMatched int) {
	t.Helper()
	if len(items) != mcpSubInt(t, result, "sample_size") {
		t.Fatalf("preview items=%d sample_size=%d", len(items), mcpSubInt(t, result, "sample_size"))
	}
	if got := mcpSubInt(t, result, "matched_count"); got != wantMatched {
		t.Fatalf("preview matched_count = %d, want %d", got, wantMatched)
	}
	matched := 0
	for _, item := range items {
		if m, _ := item["matched"].(bool); m {
			matched++
		}
	}
	if matched != wantMatched {
		t.Fatalf("preview items matched=%d, want %d", matched, wantMatched)
	}
}

func mcpSubPreviewNoRaw(t *testing.T, value any, needles ...string) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal preview result: %v", err)
	}
	for _, needle := range needles {
		if needle != "" && strings.Contains(string(raw), needle) {
			t.Fatalf("preview response leaked %q: %s", needle, raw)
		}
	}
}

// TestMCPPreview covers preview_subscription with saved subscriptions, temporary filters, matching symmetry,
// scope preservation, default sampling, event targeting and absence of side effects.
func TestMCPPreview(t *testing.T) {
	t.Run("matching semantics and saved subscription", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo := "acme/mcp-preview-" + suffix
		sourceID := mcpSubCreateGitHubSource(t, "semantics-"+suffix, repo)
		sourceUUID := uuid.MustParse(sourceID)
		consumerID := createConsumerResource(t, "mcp-preview-sem-"+suffix)
		_, readKey := issueAPIKey(t, "mcp-preview-read-"+suffix, "subscriptions:read")
		_, previewEventKey := issueAPIKey(t, "mcp-preview-event-"+suffix, "subscriptions:read", "events:read")
		_, eventsOnlyKey := issueAPIKey(t, "mcp-preview-events-only-"+suffix, "events:read")
		_, writeOnlyKey := issueAPIKey(t, "mcp-preview-write-only-"+suffix, "subscriptions:write")

		base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		type seeded struct {
			id      string
			typ     string
			matched bool
			reasons []string
		}
		var seededEvents []seeded
		seed := func(i int, externalID, typ string, payload map[string]any, matched bool, reasons []string) string {
			if _, ok := payload["actor"]; !ok {
				payload["actor"] = "alice"
			}
			id := mcpSubSeedEvent(t, sourceUUID, externalID+"-"+suffix, typ, base.Add(time.Duration(i)*time.Minute), payload)
			seededEvents = append(seededEvents, seeded{id: id.String(), typ: typ, matched: matched, reasons: reasons})
			return id.String()
		}
		evFailure := seed(0, "ev-workflow-failure", "github.workflow_run.completed", map[string]any{"conclusion": "failure", "attempt": 1, "flag": true}, true, []string{})
		_ = seed(1, "ev-workflow-startup-typed", "github.workflow_run.completed", map[string]any{"conclusion": "startup_failure", "attempt": "1", "flag": true}, false, []string{"condition"})
		_ = seed(2, "ev-workflow-cancelled", "github.workflow_run.completed", map[string]any{"conclusion": "cancelled", "attempt": 1}, true, []string{})
		_ = seed(3, "ev-workflow-timed-out", "github.workflow_run.completed", map[string]any{"conclusion": "timed_out", "attempt": 1}, true, []string{})
		_ = seed(4, "ev-workflow-success", "github.workflow_run.completed", map[string]any{"conclusion": "success", "attempt": 1}, false, []string{"condition"})
		_ = seed(5, "ev-workflow-bot", "github.workflow_run.completed", map[string]any{"conclusion": "failure", "attempt": 1, "actor": "dependabot[bot]"}, false, []string{"actor"})
		evIssue := seed(6, "ev-issue-opened", "github.issue.opened", map[string]any{"raw_marker": "RAW_PREVIEW_SECRET_MARKER"}, true, []string{})
		evClosed := seed(7, "ev-issue-closed", "github.issue.closed", map[string]any{}, false, []string{"type"})
		_ = seed(8, "ev-push-bot", "github.push", map[string]any{"actor": "dependabot[bot]"}, false, []string{"type", "actor"})
		_ = seed(9, "ev-check-true", "github.check.completed", map[string]any{"enabled": true}, true, []string{})
		_ = seed(10, "ev-check-string", "github.check.completed", map[string]any{"enabled": "true"}, false, []string{"condition"})

		rulesFilter := map[string]any{
			"exclude_actors": []any{"dependabot[bot]"},
			"rules": []any{
				map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
					map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure", "startup_failure"}},
					map[string]any{"field": "attempt", "operator": "in", "values": []any{1}},
				}},
				map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
					map[string]any{"field": "conclusion", "operator": "in", "values": []any{"cancelled", "timed_out"}},
				}},
				map[string]any{"type": "github.issue.opened"},
				map[string]any{"type": "github.check.completed", "conditions": []any{
					map[string]any{"field": "enabled", "operator": "in", "values": []any{true}},
				}},
			},
		}
		result, items := mcpSubPreviewOK(t, readKey, map[string]any{"source_id": sourceID, "filter": rulesFilter})
		mcpSubPreviewNoRaw(t, result, "RAW_PREVIEW_SECRET_MARKER", "dependabot", "startup_failure")
		for _, ev := range seededEvents {
			mcpSubCheckPreviewItem(t, items, ev.id, ev.typ, mcpSubPreviewWant{matched: ev.matched, reasons: ev.reasons})
		}
		mcpSubPreviewCounts(t, result, items, 5)

		// A saved subscription previews from its stored source and filter, and a saved candidate filter is applied
		// under that subscription's source and scope without changing the stored record.
		saved := mcpSubCreateSub(t, adminToken, consumerID, sourceID, rulesFilter)
		savedID := mcpSubStr(t, saved, "id")
		_, savedRow := mcpSubSnapshotSub(t, savedID)
		savedResult, savedItems := mcpSubPreviewOK(t, readKey, map[string]any{"subscription_id": savedID})
		if !reflect.DeepEqual(savedResult, result) || !reflect.DeepEqual(savedItems, items) {
			t.Fatalf("saved subscription preview differs from temporary preview:\nsaved=%v\ntemporary=%v", savedResult, result)
		}
		overrideResult, overrideItems := mcpSubPreviewOK(t, readKey, map[string]any{
			"subscription_id": savedID,
			"filter":          map[string]any{"types": []any{"github.issue.opened"}},
		})
		if len(overrideItems) != len(seededEvents) {
			t.Fatalf("override preview sample=%d, want %d", len(overrideItems), len(seededEvents))
		}
		mcpSubCheckPreviewItem(t, overrideItems, evIssue, "github.issue.opened", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubCheckPreviewItem(t, overrideItems, evFailure, "github.workflow_run.completed", mcpSubPreviewWant{matched: false, reasons: []string{"type"}})
		mcpSubPreviewCounts(t, overrideResult, overrideItems, 1)
		if _, afterRow := mcpSubSnapshotSub(t, savedID); afterRow != savedRow {
			t.Fatalf("preview changed stored subscription:\nbefore=%s\nafter=%s", savedRow, afterRow)
		}

		// event_id evaluates exactly that event and needs subscriptions:read plus events:read.
		single, singleItems := mcpSubPreviewOK(t, previewEventKey, map[string]any{"subscription_id": savedID, "event_id": evFailure})
		mcpSubPreviewCounts(t, single, singleItems, 1)
		mcpSubCheckPreviewItem(t, singleItems, evFailure, "github.workflow_run.completed", mcpSubPreviewWant{matched: true, reasons: []string{}})
		singleMiss, missItems := mcpSubPreviewOK(t, previewEventKey, map[string]any{"source_id": sourceID, "filter": rulesFilter, "event_id": evClosed})
		mcpSubPreviewCounts(t, singleMiss, missItems, 0)
		mcpSubCheckPreviewItem(t, missItems, evClosed, "github.issue.closed", mcpSubPreviewWant{matched: false, reasons: []string{"type"}})
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"subscription_id": savedID, "event_id": evFailure}, "forbidden")
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"source_id": sourceID, "filter": rulesFilter, "event_id": evFailure}, "forbidden")

		// Scope checks: preview needs subscriptions:read; events:read alone or subscriptions:write alone is insufficient.
		mcpSubExpectError(t, eventsOnlyKey, "preview_subscription", map[string]any{"source_id": sourceID, "filter": rulesFilter}, "forbidden")
		mcpSubExpectError(t, writeOnlyKey, "preview_subscription", map[string]any{"source_id": sourceID, "filter": rulesFilter}, "forbidden")

		// Input combinations are exclusive and validated.
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{}, "invalid_request")
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"subscription_id": savedID, "source_id": sourceID}, "invalid_request")
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"source_id": sourceID}, "invalid_request")
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"source_id": sourceID, "filter": nil}, "invalid_request")
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"subscription_id": uuid.NewString()}, "not_found")
		mcpSubExpectError(t, previewEventKey, "preview_subscription", map[string]any{"subscription_id": savedID, "event_id": uuid.NewString()}, "not_found")
		mcpSubExpectError(t, previewEventKey, "preview_subscription", map[string]any{"subscription_id": savedID, "event_id": "not-a-uuid"}, "invalid_request")
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"source_id": "not-a-uuid", "filter": map[string]any{}}, "invalid_request")
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"subscription_id": savedID, "extra": true}, "invalid_request")
		for _, badFilter := range []any{
			map[string]any{"rules": []any{}},
			map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "types": []any{}},
			map[string]any{"rules": []any{map[string]any{"types": []any{"github.issue.opened"}}}},
			map[string]any{"types": []any{"github.pull_request.*.edited"}},
			map[string]any{"unknown": []any{}},
		} {
			mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"source_id": sourceID, "filter": badFilter}, "invalid_request")
		}
		genericSource := mcpSubCreateGenericSource(t, "preview-generic-"+suffix)
		mcpSubExpectError(t, readKey, "preview_subscription", map[string]any{"source_id": genericSource, "filter": map[string]any{}}, "invalid_request")
	})

	t.Run("scope wildcards legacy versus current", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo := "acme/mcp-preview-scope-" + suffix
		sourceID := mcpSubCreateGitHubSource(t, "scope-"+suffix, repo)
		sourceUUID := uuid.MustParse(sourceID)
		consumerID := createConsumerResource(t, "mcp-preview-scope-"+suffix)
		base := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)

		evOpen := mcpSubSeedEvent(t, sourceUUID, "scope-open-"+suffix, "github.pull_request.opened", base, map[string]any{"actor": "alice", "draft": false})
		evEdited := mcpSubSeedEvent(t, sourceUUID, "scope-edited-"+suffix, "github.pull_request.edited", base.Add(time.Minute), map[string]any{"actor": "alice", "draft": false})
		evLabeled := mcpSubSeedEvent(t, sourceUUID, "scope-labeled-"+suffix, "github.pull_request.labeled", base.Add(2*time.Minute), map[string]any{"actor": "alice", "draft": false})
		evIssue := mcpSubSeedEvent(t, sourceUUID, "scope-issue-"+suffix, "github.issue.opened", base.Add(3*time.Minute), map[string]any{"actor": "alice"})
		evDraft := mcpSubSeedEvent(t, sourceUUID, "scope-draft-"+suffix, "github.release.published", base.Add(4*time.Minute), map[string]any{"actor": "alice", "draft": true})
		evStable := mcpSubSeedEvent(t, sourceUUID, "scope-stable-"+suffix, "github.release.published", base.Add(5*time.Minute), map[string]any{"actor": "alice", "draft": false})

		filter := map[string]any{
			"types":          []any{"github.pull_request.*", "github.issue.opened", "github.release.published"},
			"exclude_actors": []any{"dependabot[bot]"},
		}
		saved := mcpSubCreateSub(t, adminToken, consumerID, sourceID, filter)
		savedID := mcpSubStr(t, saved, "id")
		mcpSubExecSQL(t, `UPDATE subscriptions SET scope_mode='legacy_v1' WHERE id=$1`, uuid.MustParse(savedID))

		// Saved legacy_v1 preview keeps exact-match semantics: the wildcard is inert and draft releases stay excluded.
		legacyResult, legacyItems := mcpSubPreviewOK(t, adminToken, map[string]any{"subscription_id": savedID})
		if len(legacyItems) != 6 {
			t.Fatalf("legacy preview sampled %d events, want 6", len(legacyItems))
		}
		mcpSubCheckPreviewItem(t, legacyItems, evOpen.String(), "github.pull_request.opened", mcpSubPreviewWant{matched: false, reasons: []string{"type"}})
		mcpSubCheckPreviewItem(t, legacyItems, evEdited.String(), "github.pull_request.edited", mcpSubPreviewWant{matched: false, reasons: []string{"legacy_scope", "type"}})
		mcpSubCheckPreviewItem(t, legacyItems, evLabeled.String(), "github.pull_request.labeled", mcpSubPreviewWant{matched: false, reasons: []string{"legacy_scope", "type"}})
		mcpSubCheckPreviewItem(t, legacyItems, evIssue.String(), "github.issue.opened", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubCheckPreviewItem(t, legacyItems, evDraft.String(), "github.release.published", mcpSubPreviewWant{matched: false, reasons: []string{"legacy_scope"}})
		mcpSubCheckPreviewItem(t, legacyItems, evStable.String(), "github.release.published", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubPreviewCounts(t, legacyResult, legacyItems, 2)

		// A candidate filter with subscription_id still evaluates under the saved legacy scope and never rewrites it.
		overrideResult, overrideItems := mcpSubPreviewOK(t, adminToken, map[string]any{
			"subscription_id": savedID,
			"filter":          map[string]any{"types": []any{"github.pull_request.edited", "github.pull_request.opened"}},
		})
		mcpSubCheckPreviewItem(t, overrideItems, evEdited.String(), "github.pull_request.edited", mcpSubPreviewWant{matched: false, reasons: []string{"legacy_scope"}})
		mcpSubCheckPreviewItem(t, overrideItems, evOpen.String(), "github.pull_request.opened", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubPreviewCounts(t, overrideResult, overrideItems, 1)
		if scope := mcpSubDBScope(t, savedID); scope != "legacy_v1" {
			t.Fatalf("preview changed saved scope to %q", scope)
		}

		// Temporary filters use current scope: wildcards expand and draft releases are not excluded.
		currentResult, currentItems := mcpSubPreviewOK(t, adminToken, map[string]any{"source_id": sourceID, "filter": filter})
		mcpSubCheckPreviewItem(t, currentItems, evOpen.String(), "github.pull_request.opened", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubCheckPreviewItem(t, currentItems, evEdited.String(), "github.pull_request.edited", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubCheckPreviewItem(t, currentItems, evLabeled.String(), "github.pull_request.labeled", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubCheckPreviewItem(t, currentItems, evIssue.String(), "github.issue.opened", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubCheckPreviewItem(t, currentItems, evDraft.String(), "github.release.published", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubCheckPreviewItem(t, currentItems, evStable.String(), "github.release.published", mcpSubPreviewWant{matched: true, reasons: []string{}})
		mcpSubPreviewCounts(t, currentResult, currentItems, 6)

		// None of these previews created deliveries or altered the saved subscription.
		for _, id := range []uuid.UUID{evOpen, evEdited, evLabeled, evIssue, evDraft, evStable} {
			if got := mcpSubEventDeliveryCount(t, id.String()); got != 0 {
				t.Fatalf("preview created %d deliveries for event %s", got, id)
			}
		}
		scAssertJSONEqual(t, mcpSubRESTGet(t, savedID)["filter"], `{"types":["github.pull_request.*","github.issue.opened","github.release.published"],"exclude_actors":["dependabot[bot]"]}`)
	})

	t.Run("sampling default fifty no side effects", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		repo := "acme/mcp-preview-sample-" + suffix
		sourceID := mcpSubCreateGitHubSource(t, "sample-"+suffix, repo)
		sourceUUID := uuid.MustParse(sourceID)
		consumerID := createConsumerResource(t, "mcp-preview-sample-"+suffix)
		_, readKey := issueAPIKey(t, "mcp-preview-sample-read-"+suffix, "subscriptions:read")
		_, previewEventKey := issueAPIKey(t, "mcp-preview-sample-event-"+suffix, "subscriptions:read", "events:read")
		base := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)

		ids := make([]string, 55)
		types := make([]string, 55)
		var issueID0 string
		for i := 0; i < 55; i++ {
			typ := "github.issue.opened"
			if i%2 == 1 {
				typ = "github.pull_request.opened"
			}
			types[i] = typ
			// Unique external ids are guaranteed by the unique suffix and index.
			ids[i] = mcpSubSeedEvent(t, sourceUUID, fmt.Sprintf("sample-%02d-%s", i, suffix), typ, base.Add(time.Duration(i)*time.Minute), map[string]any{"actor": "alice"}).String()
			if i == 0 {
				issueID0 = ids[i]
			}
		}
		beforeEvents, beforeSubs, beforeDeliveries := mcpSubScopeSnapshot(t, sourceID)

		filter := map[string]any{"types": []any{"github.issue.opened"}}
		result, items := mcpSubPreviewOK(t, readKey, map[string]any{"source_id": sourceID, "filter": filter})
		if got := mcpSubInt(t, result, "sample_size"); got != 50 {
			t.Fatalf("default preview sample_size = %d, want 50", got)
		}
		if len(items) != 50 {
			t.Fatalf("default preview items = %d, want 50", len(items))
		}
		for i := 0; i < 5; i++ {
			if _, ok := items[ids[i]]; ok {
				t.Fatalf("default preview included old event index %d outside newest 50", i)
			}
		}
		wantMatched := 0
		for i := 5; i < 55; i++ {
			want := types[i] == "github.issue.opened"
			if want {
				wantMatched++
			}
			mcpSubCheckPreviewItem(t, items, ids[i], types[i], mcpSubPreviewWant{matched: want, reasons: func() []string {
				if want {
					return []string{}
				}
				return []string{"type"}
			}()})
		}
		mcpSubPreviewCounts(t, result, items, wantMatched)
		if items[ids[54]] == nil {
			t.Fatalf("default preview missing newest event index 54")
		}

		// event_id targets one stored event even outside the latest-50 window.
		single, singleItems := mcpSubPreviewOK(t, previewEventKey, map[string]any{"source_id": sourceID, "filter": filter, "event_id": issueID0})
		mcpSubPreviewCounts(t, single, singleItems, 1)
		mcpSubCheckPreviewItem(t, singleItems, issueID0, "github.issue.opened", mcpSubPreviewWant{matched: true, reasons: []string{}})
		unnamed, unnamedItems := mcpSubPreviewOK(t, previewEventKey, map[string]any{"source_id": sourceID, "filter": filter, "event_id": ids[1]})
		mcpSubPreviewCounts(t, unnamed, unnamedItems, 0)
		mcpSubCheckPreviewItem(t, unnamedItems, ids[1], "github.pull_request.opened", mcpSubPreviewWant{matched: false, reasons: []string{"type"}})

		// Preview never writes subscriptions, events or deliveries.
		afterEvents, afterSubs, afterDeliveries := mcpSubScopeSnapshot(t, sourceID)
		if beforeEvents != afterEvents || beforeSubs != afterSubs || beforeDeliveries != afterDeliveries {
			t.Fatalf("preview had side effects:\nevents %s -> %s\nsubs %s -> %s\ndeliveries %s -> %s", beforeEvents, afterEvents, beforeSubs, afterSubs, beforeDeliveries, afterDeliveries)
		}

		// A preview match is not proof of historical delivery: the subscription was created after these events.
		saved := mcpSubCreateSub(t, adminToken, consumerID, sourceID, filter)
		savedID := mcpSubStr(t, saved, "id")
		savedResult, savedItems := mcpSubPreviewOK(t, readKey, map[string]any{"subscription_id": savedID})
		mcpSubPreviewCounts(t, savedResult, savedItems, wantMatched)
		resp, data := call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+savedID, adminToken, nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("REST list deliveries: HTTP %d: %s", resp.StatusCode, data)
		}
		if got := len(decode(t, data)["items"].([]any)); got != 0 {
			t.Fatalf("preview/historical check: subscription has %d deliveries, want 0", got)
		}
		afterEvents2, afterSubs2, afterDeliveries2 := mcpSubScopeSnapshot(t, sourceID)
		if beforeEvents != afterEvents2 || afterDeliveries != afterDeliveries2 {
			t.Fatalf("preview changed events or deliveries after saved subscription creation")
		}
		if afterSubs2 == beforeSubs {
			t.Fatalf("expected saved subscription to change subscription snapshot")
		}
		if got := mcpSubEventDeliveryCount(t, issueID0); got != 0 {
			t.Fatalf("seeded event unexpectedly got %d deliveries", got)
		}
	})
}

func mcpSubSnapshotSub(t *testing.T, id string) (string, string) {
	t.Helper()
	var filter string
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT filter::text FROM subscriptions WHERE id=$1`, uuid.MustParse(id)).Scan(&filter); err != nil {
		t.Fatalf("snapshot subscription filter: %v", err)
	}
	var row string
	if err := testApp.Pool().QueryRow(context.Background(),
		`SELECT id::text || '|' || consumer_id::text || '|' || source_id::text || '|' || enabled::text || '|' || filter::text || '|' || scope_mode || '|' || updated_at::text FROM subscriptions WHERE id=$1`,
		uuid.MustParse(id)).Scan(&row); err != nil {
		t.Fatalf("snapshot subscription row: %v", err)
	}
	return filter, row
}

func mcpSubScopeSnapshot(t *testing.T, sourceID string) (string, string, string) {
	t.Helper()
	var events, subs, deliveries string
	if err := testApp.Pool().QueryRow(context.Background(),
		`SELECT count(*)::text || '|' || coalesce(string_agg(e.id::text || ':' || e.type || ':' || e.received_at::text, ',' ORDER BY e.id), '') FROM events e WHERE e.source_id=$1`,
		uuid.MustParse(sourceID)).Scan(&events); err != nil {
		t.Fatalf("snapshot events: %v", err)
	}
	if err := testApp.Pool().QueryRow(context.Background(),
		`SELECT count(*)::text || '|' || coalesce(string_agg(s.id::text || ':' || s.enabled::text || ':' || s.filter::text || ':' || s.scope_mode || ':' || s.updated_at::text, ',' ORDER BY s.id), '') FROM subscriptions s WHERE s.source_id=$1`,
		uuid.MustParse(sourceID)).Scan(&subs); err != nil {
		t.Fatalf("snapshot subscriptions: %v", err)
	}
	if err := testApp.Pool().QueryRow(context.Background(),
		`SELECT count(*)::text || '|' || coalesce(string_agg(d.id::text || ':' || d.status, ',' ORDER BY d.id), '') FROM deliveries d JOIN events e ON e.id=d.event_id WHERE e.source_id=$1`,
		uuid.MustParse(sourceID)).Scan(&deliveries); err != nil {
		t.Fatalf("snapshot deliveries: %v", err)
	}
	return events, subs, deliveries
}

func mcpSubEventDeliveryCount(t *testing.T, eventID string) int {
	t.Helper()
	var count int
	if err := testApp.Pool().QueryRow(context.Background(), `SELECT count(*) FROM deliveries WHERE event_id=$1`, uuid.MustParse(eventID)).Scan(&count); err != nil {
		t.Fatalf("count deliveries for event %s: %v", eventID, err)
	}
	return count
}
