package integration

import (
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestMCPSubscriptionTitleCreateReadAndParity(t *testing.T) {
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGenericSource(t, "title-"+suffix)
	consumerID := createConsumerResource(t, "mcp-title-"+suffix)
	_, readKey := issueAPIKey(t, "mcp-title-read-"+suffix, "subscriptions:read")
	_, manageKey := issueAPIKey(t, "mcp-title-manage-"+suffix, "subscriptions:read", "subscriptions:write")

	// Tool catalogue advertises title on reads and the manage schema.
	tools := mcpTestToolNames(mcpTestToolsList(t, adminToken))
	for _, name := range []string{"list_subscriptions", "get_subscription", "manage_subscription"} {
		desc, _ := tools[name]["description"].(string)
		if !strings.Contains(desc, "title") {
			t.Fatalf("%s description does not mention title: %q", name, desc)
		}
	}
	manageSchema, _ := tools["manage_subscription"]["inputSchema"].(map[string]any)
	props, _ := manageSchema["properties"].(map[string]any)
	titleProp, ok := props["title"].(map[string]any)
	if !ok || titleProp["type"] != "string" || titleProp["maxLength"] != float64(120) {
		t.Fatalf("manage_subscription title schema = %v", props["title"])
	}

	// Create requires title and trims it; reads through MCP, REST and list agree.
	before := mcpSubRESTCountPair(t, consumerID, sourceID)
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"missing", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID}},
		{"null", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": nil}},
		{"empty", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": ""}},
		{"spaces", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "   "}},
		{"control", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "a\nb"}},
		{"NUL", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": "a\x00b"}},
		{"over", map[string]any{"action": "create", "consumer_id": consumerID, "source_id": sourceID, "title": strings.Repeat("a", 121)}},
	} {
		mcpSubExpectError(t, adminToken, "manage_subscription", tc.args, "invalid_request")
	}
	if after := mcpSubRESTCountPair(t, consumerID, sourceID); after != before {
		t.Fatalf("invalid MCP creates changed count: %d -> %d", before, after)
	}

	args := mcpSubCreateArgs(consumerID, sourceID, map[string]any{"types": []any{"deploy.finished"}})
	args["title"] = "  MCP release alerts  "
	args["instructions"] = "MCP rules"
	created := mcpSubOK(t, manageKey, "manage_subscription", args)
	if changed, _ := created["changed"].(bool); !changed {
		t.Fatalf("create changed = %v, want true", created["changed"])
	}
	sub := mcpSubMap(t, created, "subscription")
	id := mcpSubStr(t, sub, "id")
	if sub["title"] != "MCP release alerts" {
		t.Fatalf("MCP create title = %v", sub["title"])
	}
	siAssertSubFields(t, sub, "MCP rules", 1, "mcp")
	got := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": id})
	if !reflect.DeepEqual(got, sub) {
		t.Fatalf("MCP get differs from create:\ncreate=%v\nget=%v", sub, got)
	}
	rest := mcpSubRESTGet(t, id)
	if !reflect.DeepEqual(rest, sub) {
		t.Fatalf("REST get differs from MCP create:\nREST=%v\nMCP=%v", rest, sub)
	}
	items := mcpSubListAll(t, readKey, "list_subscriptions", map[string]any{"consumer_id": consumerID})
	if len(items) != 1 || items[0]["title"] != "MCP release alerts" {
		t.Fatalf("MCP list title = %v", items)
	}

	// REST-created subscription is visible with the same title through MCP.
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "  REST title  ",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("REST create: %d %s", resp.StatusCode, data)
	}
	restCreated := decode(t, data)
	restID := restCreated["id"].(string)
	if restCreated["title"] != "REST title" {
		t.Fatalf("REST create title = %v", restCreated["title"])
	}
	mcpRead := mcpSubOK(t, readKey, "get_subscription", map[string]any{"subscription_id": restID})
	if !reflect.DeepEqual(mcpRead, restCreated) {
		t.Fatalf("REST/MCP title parity failed:\nREST=%v\nMCP=%v", restCreated, mcpRead)
	}
}

func TestMCPSubscriptionTitleUpdateAtomicityAndRules(t *testing.T) {
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGenericSource(t, "title-upd-"+suffix)
	consumerID := createConsumerResource(t, "mcp-title-upd-"+suffix)
	otherConsumerID := createConsumerResource(t, "mcp-title-other-"+suffix)
	_, readKey := issueAPIKey(t, "mcp-title-upd-read-"+suffix, "subscriptions:read")

	created := siCreateSub(t, consumerID, sourceID, map[string]any{
		"title": "Original title", "instructions": "original rules",
		"filter": map[string]any{"types": []any{"deploy.finished"}},
	})
	id := created["id"].(string)
	other := siCreateSub(t, otherConsumerID, sourceID, map[string]any{
		"title": "Other consumer title", "filter": map[string]any{"types": []any{"deploy.finished"}},
	})
	otherID := other["id"].(string)

	// Title-only update trims and leaves instructions metadata and filter unchanged.
	before := mcpSubRESTGet(t, id)
	updated := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "title": "  MCP renamed  ",
	})
	if changed, _ := updated["changed"].(bool); !changed {
		t.Fatalf("title-only update changed = %v, want true", updated["changed"])
	}
	sub := mcpSubMap(t, updated, "subscription")
	if sub["title"] != "MCP renamed" {
		t.Fatalf("title-only update title = %v", sub["title"])
	}
	after := mcpSubRESTGet(t, id)
	for _, key := range []string{"instructions", "instructions_revision", "instructions_updated_at", "instructions_updated_by", "filter"} {
		if !reflect.DeepEqual(after[key], before[key]) {
			t.Fatalf("title-only update changed %s: %v -> %v", key, before[key], after[key])
		}
	}
	if got := mcpSubRESTGet(t, otherID); got["title"] != "Other consumer title" {
		t.Fatalf("cross-consumer title changed: %v", got["title"])
	}

	// Repeating the same title is a semantic no-op without writing.
	noopBefore := mcpSubRESTGet(t, id)
	same := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "title": "  MCP renamed  ",
	})
	if changed, _ := same["changed"].(bool); changed {
		t.Fatalf("same-title update changed = %v, want false", changed)
	}
	if noopAfter := mcpSubRESTGet(t, id); !reflect.DeepEqual(noopAfter, noopBefore) {
		t.Fatalf("same-title update wrote changes:\nbefore=%v\nafter=%v", noopBefore, noopAfter)
	}

	// Omitting title keeps the stored title for filter and instructions updates.
	filterUpdated := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "filter": map[string]any{"exclude_actors": []any{"bot"}},
	})
	if changed, _ := filterUpdated["changed"].(bool); !changed {
		t.Fatalf("filter-only update changed = %v", filterUpdated["changed"])
	}
	if got := mcpSubRESTGet(t, id); got["title"] != "MCP renamed" {
		t.Fatalf("filter-only update title = %v", got["title"])
	}
	instrUpdated := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "instructions": "second rules", "expected_revision": 1,
	})
	if changed, _ := instrUpdated["changed"].(bool); !changed {
		t.Fatalf("instructions-only update changed = %v", instrUpdated["changed"])
	}
	if got := mcpSubRESTGet(t, id); got["title"] != "MCP renamed" {
		t.Fatalf("instructions-only update title = %v", got["title"])
	}

	// Title can combine with filter and with instructions+expected_revision.
	mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "title": "Title with filter",
		"filter": map[string]any{"exclude_actors": []any{"bot", "other-bot"}},
	})
	combo := mcpSubRESTGet(t, id)
	comboFilter, _ := combo["filter"].(map[string]any)
	if combo["title"] != "Title with filter" || !jsonEqual(comboFilter["exclude_actors"], []any{"bot", "other-bot"}) || !jsonEqual(comboFilter["types"], []any{"deploy.finished"}) {
		t.Fatalf("title+filter update = %v", combo)
	}
	siAssertSubFields(t, combo, "second rules", 2, "mcp")
	mcpSubOK(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "title": "Title with instructions",
		"instructions": "third rules", "expected_revision": 2,
	})
	combo = mcpSubRESTGet(t, id)
	if combo["title"] != "Title with instructions" {
		t.Fatalf("title+instructions title = %v", combo["title"])
	}
	siAssertSubFields(t, combo, "third rules", 3, "mcp")

	// At least one of title/filter/instructions is required; expected_revision still pairs only with instructions.
	mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id,
	}, "invalid_request")
	mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "title": "Bad pair", "expected_revision": 3,
	}, "invalid_request")
	if got := mcpSubRESTGet(t, id); got["title"] != "Title with instructions" {
		t.Fatalf("invalid pair wrote title: %v", got["title"])
	}

	// Invalid title values are rejected without changes.
	snapshot := mcpSubRESTGet(t, id)
	for _, tc := range []struct {
		name  string
		title any
	}{
		{"empty", ""},
		{"spaces", "   "},
		{"null", nil},
		{"control", "a\nb"},
		{"NUL", "a\x00b"},
		{"over", strings.Repeat("a", 121)},
	} {
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{
			"action": "update", "subscription_id": id, "title": tc.title,
		}, "invalid_request")
		if got := mcpSubRESTGet(t, id); !reflect.DeepEqual(got, snapshot) {
			t.Fatalf("%s title update mutated subscription: %v", tc.name, got)
		}
	}

	// A stale expected_revision with title in the same update writes nothing.
	historyBefore := len(siHistoryRows(t, testApp.Pool(), id))
	conflict := mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "title": "Stale title",
		"filter":       map[string]any{"exclude_actors": []any{"stale-bot"}},
		"instructions": "stale rules", "expected_revision": 1,
	}, "conflict")
	if msg, _ := conflict["message"].(string); !strings.Contains(msg, "instructions_conflict") {
		t.Fatalf("stale conflict message = %q, want instructions_conflict", msg)
	}
	if got := mcpSubRESTGet(t, id); !reflect.DeepEqual(got, snapshot) {
		t.Fatalf("stale title update partially wrote:\nbefore=%v\nafter=%v", snapshot, got)
	}
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != historyBefore {
		t.Fatalf("stale title update wrote history: %+v", hist)
	}

	// Pause/resume reject title and keep the stored title.
	for _, action := range []string{"pause", "resume"} {
		mcpSubExpectError(t, adminToken, "manage_subscription", map[string]any{
			"action": action, "subscription_id": id, "title": "Paused title",
		}, "invalid_request")
		if got := mcpSubRESTGet(t, id); got["title"] != "Title with instructions" {
			t.Fatalf("%s with title changed subscription: %v", action, got)
		}
	}
	paused := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": id})
	if pausedSub := mcpSubMap(t, paused, "subscription"); pausedSub["title"] != "Title with instructions" || pausedSub["enabled"] != false {
		t.Fatalf("pause response = %v", pausedSub)
	}
	resumed := mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "resume", "subscription_id": id})
	if resumedSub := mcpSubMap(t, resumed, "subscription"); resumedSub["title"] != "Title with instructions" || resumedSub["enabled"] != true {
		t.Fatalf("resume response = %v", resumedSub)
	}

	// Read-only key cannot update title.
	mcpSubExpectError(t, readKey, "manage_subscription", map[string]any{
		"action": "update", "subscription_id": id, "title": "Read-only title",
	}, "forbidden")
	if got := mcpSubRESTGet(t, id); got["title"] != "Title with instructions" {
		t.Fatalf("forbidden title update changed subscription: %v", got)
	}
}

func TestMCPSubscriptionTitleCreatePreservesExistingSubscription(t *testing.T) {
	suffix := uuid.NewString()[:8]
	sourceID := mcpSubCreateGenericSource(t, "title-dedupe-"+suffix)
	consumerID := createConsumerResource(t, "mcp-title-dedupe-"+suffix)
	filter := map[string]any{"types": anySlice("deploy.finished")}

	firstArgs := mcpSubCreateArgs(consumerID, sourceID, filter)
	firstArgs["title"] = "Existing title"
	first := mcpSubOK(t, adminToken, "manage_subscription", firstArgs)
	firstSub := mcpSubMap(t, first, "subscription")
	id := mcpSubStr(t, firstSub, "id")

	// A create with the same filter but a different title returns the current subscription unchanged.
	secondArgs := mcpSubCreateArgs(consumerID, sourceID, filter)
	secondArgs["title"] = "Different title"
	second := mcpSubOK(t, adminToken, "manage_subscription", secondArgs)
	if changed, _ := second["changed"].(bool); changed {
		t.Fatalf("existing create with different title reported changed=true: %v", second)
	}
	if _, hasPending := second["pending_repair"]; hasPending {
		t.Fatalf("title difference must not be pending_repair: %v", second)
	}
	current := mcpSubMap(t, second, "subscription")
	if current["id"] != id || current["title"] != "Existing title" {
		t.Fatalf("existing create returned %v, want current %s with Existing title", current, id)
	}
	if got := siGetSub(t, id); got["title"] != "Existing title" {
		t.Fatalf("existing create overwrote title: %v", got["title"])
	}
	if n := mcpSubRESTCountPair(t, consumerID, sourceID); n != 1 {
		t.Fatalf("existing create added subscription rows: %d", n)
	}

	// A disabled existing subscription is still reported as pending repair and keeps its title.
	mcpSubOK(t, adminToken, "manage_subscription", map[string]any{"action": "pause", "subscription_id": id})
	disabledArgs := mcpSubCreateArgs(consumerID, sourceID, filter)
	disabledArgs["title"] = "Another title"
	disabled := mcpSubOK(t, adminToken, "manage_subscription", disabledArgs)
	if changed, _ := disabled["changed"].(bool); changed {
		t.Fatalf("disabled existing create reported changed=true: %v", disabled)
	}
	reason, pendingID := mcpSubPendingReason(t, disabled)
	if reason != "subscription_disabled" || pendingID != id {
		t.Fatalf("disabled existing create pending = (%q,%q)", reason, pendingID)
	}
	if got := mcpSubMap(t, disabled, "subscription"); got["title"] != "Existing title" {
		t.Fatalf("disabled existing create title = %v", got["title"])
	}

	// A different consumer on the same source is isolated and creates its own subscription.
	otherConsumer := createConsumerResource(t, "mcp-title-dedupe-other-"+suffix)
	otherArgs := mcpSubCreateArgs(otherConsumer, sourceID, filter)
	otherArgs["title"] = "Other consumer title"
	other := mcpSubOK(t, adminToken, "manage_subscription", otherArgs)
	if changed, _ := other["changed"].(bool); !changed {
		t.Fatalf("other consumer create changed = %v, want true", other["changed"])
	}
	if got := mcpSubMap(t, other, "subscription"); got["title"] != "Other consumer title" || got["id"] == id {
		t.Fatalf("other consumer create = %v", got)
	}
}

func anySlice(values ...string) []any {
	out := make([]any, 0, len(values))
	for _, value := range values {
		out = append(out, value)
	}
	return out
}
