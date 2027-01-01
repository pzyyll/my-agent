package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func srJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}

func srIssueBody(action string, number int, repo, sender string) []byte {
	return []byte(fmt.Sprintf(`{"action":%q,"issue":{"id":%d,"number":%d,"title":"Issue %d","html_url":"https://github.com/%s/issues/%d","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"},"repository":{"full_name":%q},"sender":{"login":%q}}`,
		action, 1000+number, number, number, repo, number, repo, sender))
}

func srPRBody(action string, number int, repo, sender string) []byte {
	return []byte(fmt.Sprintf(`{"action":%q,"number":%d,"pull_request":{"number":%d,"title":"PR %d","html_url":"https://github.com/%s/pull/%d","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z","draft":false},"repository":{"full_name":%q},"sender":{"login":%q}}`,
		action, number, number, number, repo, number, repo, sender))
}

func srWorkflowBody(conclusion string, run int64, repo, sender string) []byte {
	return []byte(fmt.Sprintf(`{"action":"completed","workflow_run":{"id":%d,"name":"Release","run_number":%d,"run_attempt":1,"event":"push","status":"completed","conclusion":%q,"html_url":"https://github.com/%s/actions/runs/%d","head_branch":"main","head_sha":"abc123","path":".github/workflows/release.yml","display_title":"Release","updated_at":"2026-12-31T10:07:35Z","workflow_id":77},"repository":{"full_name":%q},"sender":{"login":%q}}`,
		run, run, conclusion, repo, run, repo, sender))
}

func srReleaseBody(repo, sender string) []byte {
	return []byte(fmt.Sprintf(`{"action":"published","release":{"id":9001,"tag_name":"v1.0.0","name":"v1.0.0","html_url":"https://github.com/%s/releases/tag/v1.0.0","prerelease":false,"draft":false,"published_at":"2026-01-02T00:00:00Z","created_at":"2026-01-02T00:00:00Z","updated_at":"2026-01-02T00:00:00Z"},"repository":{"full_name":%q},"sender":{"login":%q}}`,
		repo, repo, sender))
}

func TestSubscriptionRulesCreateGetPatchAndValidation(t *testing.T) {
	suffix := giSuffix()
	repo := "acme/rules-crud-" + suffix
	sourceID, _, _ := giCreateGitHubSource(t, "rules-crud-"+suffix, repo)
	consumerID, _ := createConsumer(t, "rules-crud-"+suffix)

	initialFilter := `{"exclude_actors":["dependabot[bot]"],"rules":[{"type":"github.issue.opened"},{"type":"github.pull_request.*"},{"type":"github.workflow_run.completed","conditions":[{"field":"conclusion","operator":"in","values":["failure","startup_failure","timed_out"]}]}]}`
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Rules test subscription", "filter": json.RawMessage(initialFilter),
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create rules subscription = %d %s", resp.StatusCode, data)
	}
	subID := decode(t, data)["id"].(string)
	scAssertJSONEqual(t, scDecodeFilter(t, data), initialFilter)

	resp, data = call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET rules subscription = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), initialFilter)

	// PATCH without filter preserves rules.
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"enabled": false}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH enabled = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), initialFilter)

	manyRules := make([]any, 65)
	for i := range manyRules {
		manyRules[i] = map[string]any{"type": "github.issue.opened"}
	}
	manyConditions := make([]any, 17)
	for i := range manyConditions {
		manyConditions[i] = map[string]any{"field": "f", "operator": "in", "values": []any{"v"}}
	}
	invalidFilters := []struct {
		name   string
		filter any
	}{
		{"rules with empty array", map[string]any{"rules": []any{}}},
		{"rules with top-level empty types", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "types": []any{}}},
		{"rules with top-level types", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "types": []any{"github.issue.opened"}}},
		{"rules with top-level empty conditions", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "conditions": []any{}}},
		{"rules with top-level conditions", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure"}}}}},
		{"null rules", map[string]any{"rules": nil}},
		{"non-array rules", map[string]any{"rules": map[string]any{"type": "github.issue.opened"}}},
		{"65 rules", map[string]any{"rules": manyRules}},
		{"rule not object", map[string]any{"rules": []any{"x"}}},
		{"rule null", map[string]any{"rules": []any{nil}}},
		{"rule missing type", map[string]any{"rules": []any{map[string]any{"conditions": []any{}}}}},
		{"rule empty type", map[string]any{"rules": []any{map[string]any{"type": ""}}}},
		{"rule null type", map[string]any{"rules": []any{map[string]any{"type": nil}}}},
		{"rule non-string type", map[string]any{"rules": []any{map[string]any{"type": 1}}}},
		{"rule legacy types array", map[string]any{"rules": []any{map[string]any{"types": []any{"github.issue.opened"}}}}},
		{"rule type and legacy types", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened", "types": []any{"github.issue.opened"}}}}},
		{"rule extra property", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened", "extra": true}}}},
		{"rule exclude_actors property", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened", "exclude_actors": []any{"bot"}}}}},
		{"rule malformed wildcard", map[string]any{"rules": []any{map[string]any{"type": "github.pull_request.*.edited"}}}},
		{"one malformed rule in valid list", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened"}, map[string]any{"type": "github.pull_request.*.edited"}}}},
		{"rule bad condition operator", map[string]any{"rules": []any{map[string]any{"type": "github.workflow_run.completed", "conditions": []any{map[string]any{"field": "conclusion", "operator": "equals", "values": []any{"failure"}}}}}}},
		{"rule extra condition property", map[string]any{"rules": []any{map[string]any{"type": "github.workflow_run.completed", "conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure"}, "extra": true}}}}}},
		{"rule empty condition values", map[string]any{"rules": []any{map[string]any{"type": "github.workflow_run.completed", "conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []any{}}}}}}},
		{"rule 17 conditions", map[string]any{"rules": []any{map[string]any{"type": "github.workflow_run.completed", "conditions": manyConditions}}}},
		{"rule null conditions", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened", "conditions": nil}}}},
		{"rule non-array conditions", map[string]any{"rules": []any{map[string]any{"type": "github.issue.opened", "conditions": map[string]any{}}}}},
	}
	for _, tc := range invalidFilters {
		resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"filter": tc.filter}, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PATCH %s = %d, want 400: %s", tc.name, resp.StatusCode, data)
		}
		_, gotData := call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
		scAssertJSONEqual(t, scDecodeFilter(t, gotData), initialFilter)
	}

	for _, tc := range invalidFilters {
		beforeResp, beforeData := call(t, http.MethodGet, "/api/v1/subscriptions?consumer_id="+consumerID+"&limit=100", adminToken, nil, nil)
		if beforeResp.StatusCode != http.StatusOK {
			t.Fatalf("list before invalid %s: %d %s", tc.name, beforeResp.StatusCode, beforeData)
		}
		before := len(decode(t, beforeData)["items"].([]any))
		resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
			"consumer_id": consumerID, "source_id": sourceID, "title": "Rules test subscription", "filter": tc.filter,
		}, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("create with %s = %d, want 400: %s", tc.name, resp.StatusCode, data)
		}
		afterResp, afterData := call(t, http.MethodGet, "/api/v1/subscriptions?consumer_id="+consumerID+"&limit=100", adminToken, nil, nil)
		if afterResp.StatusCode != http.StatusOK {
			t.Fatalf("list after invalid %s: %d %s", tc.name, afterResp.StatusCode, afterData)
		}
		if after := len(decode(t, afterData)["items"].([]any)); after != before {
			t.Fatalf("create with %s changed subscription count: %d -> %d", tc.name, before, after)
		}
	}

	// Boundary inputs: 64 rules, duplicate types with different conditions, 16 conditions per rule, typed values.
	boundaryRules := make([]any, 0, 64)
	boundaryRules = append(boundaryRules,
		map[string]any{"type": "github.issue.boundary_dup", "conditions": []any{map[string]any{"field": "label", "operator": "in", "values": []any{"bug"}}}},
		map[string]any{"type": "github.issue.boundary_dup", "conditions": []any{map[string]any{"field": "label", "operator": "in", "values": []any{"docs"}}}},
	)
	for i := 2; i < 63; i++ {
		boundaryRules = append(boundaryRules, map[string]any{"type": fmt.Sprintf("github.issue.boundary_%d", i)})
	}
	boundaryConditions := make([]any, 0, 16)
	for i := 0; i < 15; i++ {
		boundaryConditions = append(boundaryConditions, map[string]any{"field": fmt.Sprintf("field_%d", i), "operator": "in", "values": []any{"v"}})
	}
	boundaryConditions = append(boundaryConditions, map[string]any{"field": "Field_16", "operator": "in", "values": []any{strings.Repeat("界", 256), true, false, int64(9007199254740991), int64(-9007199254740991)}})
	boundaryRules = append(boundaryRules, map[string]any{"type": "github.issue.boundary_conditions", "conditions": boundaryConditions})
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Rules boundary subscription",
		"filter": map[string]any{"rules": boundaryRules},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create boundary rules = %d %s", resp.StatusCode, data)
	}
	boundarySubID := decode(t, data)["id"].(string)
	_, gotData := call(t, http.MethodGet, "/api/v1/subscriptions/"+boundarySubID, adminToken, nil, nil)
	gotFilter := scDecodeFilter(t, gotData)
	gotRules, ok := gotFilter["rules"].([]any)
	if !ok || len(gotRules) != 64 {
		t.Fatalf("GET boundary rules = %v", gotFilter)
	}
	dupTypes := 0
	for _, rawRule := range gotRules {
		rule, _ := rawRule.(map[string]any)
		if rule["type"] == "github.issue.boundary_dup" {
			dupTypes++
		}
	}
	if dupTypes != 2 {
		t.Fatalf("GET boundary rules duplicate type count = %d, want 2", dupTypes)
	}
	lastRule, _ := gotRules[63].(map[string]any)
	if conditions, ok := lastRule["conditions"].([]any); !ok || len(conditions) != 16 {
		t.Fatalf("GET boundary rule conditions = %v, want 16", lastRule["conditions"])
	}

	// Replacing the filter replaces rules; explicit empty rule conditions are accepted and omitted in responses.
	replaced := map[string]any{"rules": []any{
		map[string]any{"type": "github.push", "conditions": []any{map[string]any{"field": "ref", "operator": "in", "values": []any{"refs/heads/main"}}}},
	}}
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"filter": replaced}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH replace rules = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), `{"rules":[{"type":"github.push","conditions":[{"field":"ref","operator":"in","values":["refs/heads/main"]}]}]}`)
	resp, data = call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET replaced rules = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), `{"rules":[{"type":"github.push","conditions":[{"field":"ref","operator":"in","values":["refs/heads/main"]}]}]}`)

	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{
		"filter": map[string]any{"rules": []any{map[string]any{"type": "github.push", "conditions": []any{}}}},
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH empty rule conditions = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), `{"rules":[{"type":"github.push"}]}`)

	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{
		"filter": map[string]any{"types": []any{"github.issue.opened"}},
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH replace rules with legacy filter = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), `{"types":["github.issue.opened"]}`)
}

func TestSubscriptionRulesDispatchPreviewReplayParity(t *testing.T) {
	suffix := giSuffix()
	repo := "acme/rules-" + suffix
	sourceID, secret, hookPath := giCreateGitHubSource(t, "rules-github-"+suffix, repo)
	goalConsumer, _ := createConsumer(t, "rules-goal-"+suffix)
	controlConsumer, _ := createConsumer(t, "rules-control-"+suffix)
	overlapConsumer, _ := createConsumer(t, "rules-overlap-"+suffix)
	oldConsumer, _ := createConsumer(t, "rules-old-"+suffix)

	rulesFilter := map[string]any{
		"exclude_actors": []string{"dependabot[bot]"},
		"rules": []any{
			map[string]any{"type": "github.issue.opened"},
			map[string]any{"type": "github.pull_request.*"},
			map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
				map[string]any{"field": "conclusion", "operator": "in", "values": []string{"failure", "startup_failure", "timed_out"}},
			}},
		},
	}
	// Overlap mixes wildcard and exact types, repeats the same type with different condition sets, and leaves one
	// same-type sibling unconditional for issue events.
	overlapFilter := map[string]any{
		"rules": []any{
			map[string]any{"type": "github.pull_request.*"},
			map[string]any{"type": "github.pull_request.opened"},
			map[string]any{"type": "github.issue.*"},
			map[string]any{"type": "github.issue.opened", "conditions": []any{
				map[string]any{"field": "conclusion", "operator": "in", "values": []string{"never"}},
			}},
			map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
				map[string]any{"field": "conclusion", "operator": "in", "values": []string{"success"}},
			}},
			map[string]any{"type": "github.workflow_run.completed", "conditions": []any{
				map[string]any{"field": "conclusion", "operator": "in", "values": []string{"startup_failure"}},
			}},
		},
	}
	oldFilter := map[string]any{
		"types":      []string{"github.workflow_run.completed"},
		"conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []string{"success"}}},
	}
	goalSub := scCreateSub(t, goalConsumer, sourceID, rulesFilter)
	controlSub := scCreateSub(t, controlConsumer, sourceID, map[string]any{"types": []string{"*"}})
	overlapSub := scCreateSub(t, overlapConsumer, sourceID, overlapFilter)
	oldSub := scCreateSub(t, oldConsumer, sourceID, oldFilter)

	type srEvent struct {
		label          string
		eventHeader    string
		body           []byte
		eventID        string
		goalMatched    bool
		goalReasons    []string
		overlapMatched bool
		oldMatched     bool
	}
	events := []srEvent{
		{label: "issue-opened", eventHeader: "issues", body: srIssueBody("opened", 1, repo, "alice"), goalMatched: true, overlapMatched: true},
		{label: "issue-closed", eventHeader: "issues", body: srIssueBody("closed", 1, repo, "alice"), goalReasons: []string{"type"}, overlapMatched: true},
		{label: "pr-opened", eventHeader: "pull_request", body: srPRBody("opened", 10, repo, "alice"), goalMatched: true, overlapMatched: true},
		{label: "pr-synchronize", eventHeader: "pull_request", body: srPRBody("synchronize", 10, repo, "alice"), goalMatched: true, overlapMatched: true},
		{label: "pr-unknown-action", eventHeader: "pull_request", body: srPRBody("auto_merge_enabled", 10, repo, "alice"), goalMatched: true, overlapMatched: true},
		{label: "pr-bot", eventHeader: "pull_request", body: srPRBody("opened", 11, repo, "dependabot[bot]"), goalReasons: []string{"actor"}, overlapMatched: true},
		{label: "workflow-failure", eventHeader: "workflow_run", body: srWorkflowBody("failure", 201, repo, "alice"), goalMatched: true},
		{label: "workflow-startup-failure", eventHeader: "workflow_run", body: srWorkflowBody("startup_failure", 202, repo, "alice"), goalMatched: true, overlapMatched: true},
		{label: "workflow-timed-out", eventHeader: "workflow_run", body: srWorkflowBody("timed_out", 203, repo, "alice"), goalMatched: true},
		{label: "workflow-success", eventHeader: "workflow_run", body: srWorkflowBody("success", 204, repo, "alice"), goalReasons: []string{"condition"}, overlapMatched: true, oldMatched: true},
		{label: "workflow-cancelled", eventHeader: "workflow_run", body: srWorkflowBody("cancelled", 205, repo, "alice"), goalReasons: []string{"condition"}},
		{label: "release-published", eventHeader: "release", body: srReleaseBody(repo, "alice"), goalReasons: []string{"type"}},
	}
	for i := range events {
		ev := &events[i]
		resp, data := giPostSigned(t, hookPath, secret, ev.eventHeader, fmt.Sprintf("rules-%s-%02d", suffix, i), ev.body)
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("signed %s = %d %s", ev.label, resp.StatusCode, data)
		}
		ev.eventID = giEventID(t, data)
		evResp, evData := call(t, http.MethodGet, "/api/v1/events/"+ev.eventID, adminToken, nil, nil)
		if evResp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s event = %d %s", ev.label, evResp.StatusCode, evData)
		}
	}

	// The control subscription receives every persisted event; its count proves all dispatch jobs finished.
	if got := scWaitDeliveries(t, controlSub, len(events)); len(got) != len(events) {
		t.Fatalf("control deliveries = %d, want %d", len(got), len(events))
	}
	allEventIDs := map[string]bool{}
	for _, ev := range events {
		allEventIDs[ev.eventID] = true
	}
	controlIDs := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, controlSub))
	if len(controlIDs) != len(events) {
		t.Fatalf("control deliveries = %d unique events, want %d", len(controlIDs), len(events))
	}
	for id := range allEventIDs {
		if controlIDs[id] != 1 {
			t.Fatalf("control deliveries for event %s = %d, want 1", id, controlIDs[id])
		}
	}

	// Both the success and failure workflow events persist with the expected summary.
	for _, label := range []string{"workflow-failure", "workflow-success"} {
		var found *srEvent
		for i := range events {
			if events[i].label == label {
				found = &events[i]
				break
			}
		}
		_, evData := call(t, http.MethodGet, "/api/v1/events/"+found.eventID, adminToken, nil, nil)
		event := decode(t, evData)
		payload := event["payload"].(map[string]any)
		if event["type"] != "github.workflow_run.completed" || payload["conclusion"] != strings.TrimPrefix(label, "workflow-") {
			t.Fatalf("%s event = %v", label, event)
		}
	}

	// Exact delivery sets: goal gets only its matched events once; overlapping and repeated-type rules also deliver once.
	goalIDs := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, goalSub))
	overlapIDs := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, overlapSub))
	oldIDs := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, oldSub))
	goalWant := map[string]int{}
	overlapWant := map[string]int{}
	oldWant := map[string]int{}
	for _, ev := range events {
		if ev.goalMatched {
			goalWant[ev.eventID] = 1
		}
		if ev.overlapMatched {
			overlapWant[ev.eventID] = 1
		}
		if ev.oldMatched {
			oldWant[ev.eventID] = 1
		}
	}
	if !reflect.DeepEqual(goalIDs, goalWant) {
		t.Fatalf("goal deliveries = %v, want %v", goalIDs, goalWant)
	}
	if !reflect.DeepEqual(overlapIDs, overlapWant) {
		t.Fatalf("overlap deliveries = %v, want %v", overlapIDs, overlapWant)
	}
	if !reflect.DeepEqual(oldIDs, oldWant) {
		t.Fatalf("old-filter deliveries = %v, want only successful workflow %v", oldIDs, oldWant)
	}
	for id, count := range overlapIDs {
		if count != 1 {
			t.Fatalf("overlapping rules delivered event %s %d times, want once", id, count)
		}
	}

	// Preview matches dispatch and reports type vs condition reasons without leaking filter values.
	status, preview, previewData := ghPreviewHTTP(t, baseURL, adminToken, map[string]any{"source_id": sourceID, "filter": rulesFilter, "subscription_id": goalSub})
	if status != http.StatusOK {
		t.Fatalf("preview rules filter = %d %s", status, previewData)
	}
	if preview.SampleSize != len(events) || preview.MatchedCount != len(goalWant) {
		t.Fatalf("preview counts sample=%d matched=%d, want %d/%d", preview.SampleSize, preview.MatchedCount, len(events), len(goalWant))
	}
	previewByEvent := map[string]ghPreviewItem{}
	previewMatched := map[string]int{}
	for _, item := range preview.Items {
		previewByEvent[item.EventID] = item
		if item.Matched {
			previewMatched[item.EventID]++
		}
	}
	if !reflect.DeepEqual(previewMatched, goalIDs) {
		t.Fatalf("preview matched events = %v, want delivered events %v", previewMatched, goalIDs)
	}
	for _, ev := range events {
		item, ok := previewByEvent[ev.eventID]
		if !ok {
			t.Fatalf("preview missing %s", ev.label)
		}
		if item.Type != "" && !strings.HasPrefix(item.Type, "github.") {
			t.Fatalf("preview %s type = %q", ev.label, item.Type)
		}
		if item.Matched != ev.goalMatched {
			t.Fatalf("preview %s matched = %v, want %v", ev.label, item.Matched, ev.goalMatched)
		}
		wantReasons := ev.goalReasons
		if wantReasons == nil {
			wantReasons = []string{}
		}
		if !slices.Equal(item.Reasons, wantReasons) {
			t.Fatalf("preview %s reasons = %v, want %v", ev.label, item.Reasons, wantReasons)
		}
	}
	for _, secretValue := range []string{"conclusion", "startup_failure", "timed_out"} {
		if strings.Contains(string(previewData), secretValue) {
			t.Fatalf("preview response leaked condition field or value %q: %s", secretValue, previewData)
		}
	}

	var successWorkflow *srEvent
	var failureWorkflow *srEvent
	var releaseEvent *srEvent
	for i := range events {
		switch events[i].label {
		case "workflow-success":
			successWorkflow = &events[i]
		case "workflow-failure":
			failureWorkflow = &events[i]
		case "release-published":
			releaseEvent = &events[i]
		}
	}
	status, single, singleData := ghPreviewHTTP(t, baseURL, adminToken, map[string]any{
		"source_id": sourceID, "filter": rulesFilter, "event_id": successWorkflow.eventID,
	})
	if status != http.StatusOK || single.SampleSize != 1 || single.MatchedCount != 0 || len(single.Items) != 1 ||
		single.Items[0].Matched || !slices.Equal(single.Items[0].Reasons, []string{"condition"}) {
		t.Fatalf("single event preview = %d %+v: %s", status, single, singleData)
	}
	// Overlap preview reports condition for workflow types whose rules all miss the condition, even though the
	// same type matched in sibling rules.
	status, overlapPreview, overlapData := ghPreviewHTTP(t, baseURL, adminToken, map[string]any{"source_id": sourceID, "filter": overlapFilter})
	if status != http.StatusOK || overlapPreview.MatchedCount != len(overlapWant) {
		t.Fatalf("overlap preview = %d matched %d, want %d: %s", status, overlapPreview.MatchedCount, len(overlapWant), overlapData)
	}
	for _, item := range overlapPreview.Items {
		if item.EventID == failureWorkflow.eventID {
			if item.Matched || !slices.Equal(item.Reasons, []string{"condition"}) {
				t.Fatalf("overlap preview failure workflow = %+v, want [condition]", item)
			}
		}
	}
	manyPreviewRules := make([]any, 65)
	for i := range manyPreviewRules {
		manyPreviewRules[i] = map[string]any{"type": "github.issue.opened"}
	}
	for _, badFilter := range []map[string]any{
		{"rules": []any{}},
		{"rules": []any{map[string]any{"type": "github.pull_request.*.edited"}}},
		{"rules": []any{map[string]any{"types": []any{"github.issue.opened"}}}},
		{"rules": []any{map[string]any{"type": "github.issue.opened"}, map[string]any{"type": "github.pull_request.*.edited"}}},
		{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "types": []any{}},
		{"rules": []any{map[string]any{"type": "github.issue.opened"}}, "conditions": []any{}},
		{"rules": manyPreviewRules},
	} {
		if status, _, badData := ghPreviewHTTP(t, baseURL, adminToken, map[string]any{"source_id": sourceID, "filter": badFilter}); status != http.StatusBadRequest {
			t.Fatalf("preview invalid rules %v = %d, want 400: %s", badFilter, status, badData)
		}
	}

	// Targeted replay uses the same rules decision: allowed events create one delivery, rejected events 409.
	lateConsumer, _ := createConsumer(t, "rules-late-"+suffix)
	lateOverlapConsumer, _ := createConsumer(t, "rules-late-overlap-"+suffix)
	lateSub := scCreateSub(t, lateConsumer, sourceID, rulesFilter)
	lateOverlapSub := scCreateSub(t, lateOverlapConsumer, sourceID, overlapFilter)
	for _, ev := range events {
		resp, data := grReplay(t, adminToken, ev.eventID, lateSub, fmt.Sprintf("rules-replay-%s-%s", suffix, ev.label), nil)
		wantStatus := http.StatusConflict
		if ev.goalMatched {
			wantStatus = http.StatusOK
		}
		if resp.StatusCode != wantStatus {
			t.Fatalf("replay %s to rules subscription = %d, want %d: %s", ev.label, resp.StatusCode, wantStatus, data)
		}
		if ev.goalMatched {
			delivery := decode(t, data)
			if delivery["event_id"] != ev.eventID || delivery["subscription_id"] != lateSub || delivery["status"] != "pending" {
				t.Fatalf("allowed replay %s delivery = %v", ev.label, delivery)
			}
		}
	}
	lateIDs := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, lateSub))
	if !reflect.DeepEqual(lateIDs, goalWant) {
		t.Fatalf("late replay deliveries = %v, want %v", lateIDs, goalWant)
	}
	resp, data := grReplay(t, adminToken, events[2].eventID, lateOverlapSub, "rules-replay-overlap-"+suffix, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("overlap replay = %d, want 200: %s", resp.StatusCode, data)
	}
	lateOverlapIDs := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, lateOverlapSub))
	if len(lateOverlapIDs) != 1 || lateOverlapIDs[events[2].eventID] != 1 {
		t.Fatalf("overlap replay deliveries = %v, want exactly one delivery for %s", lateOverlapIDs, events[2].eventID)
	}
	// A sibling rule of the same type with a matching condition accepts the replay once.
	resp, data = grReplay(t, adminToken, successWorkflow.eventID, lateOverlapSub, "rules-replay-overlap-success-"+suffix, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("overlap replay of same-type sibling rule = %d, want 200: %s", resp.StatusCode, data)
	}
	lateOverlapIDs = scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, lateOverlapSub))
	if len(lateOverlapIDs) != 2 || lateOverlapIDs[events[2].eventID] != 1 || lateOverlapIDs[successWorkflow.eventID] != 1 {
		t.Fatalf("overlap replay deliveries = %v, want one each for pr-opened and workflow-success", lateOverlapIDs)
	}
	resp, data = grReplay(t, adminToken, releaseEvent.eventID, lateOverlapSub, "rules-replay-overlap-reject-"+suffix, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("overlap replay of unmatched type = %d, want 409: %s", resp.StatusCode, data)
	}
}

func TestSubscriptionRulesGenericExactSemantics(t *testing.T) {
	suffix := giSuffix()
	genericSrc := createSource(t, map[string]any{"name": "rules-generic-" + suffix, "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
	genericSourceID := genericSrc["source"].(map[string]any)["id"].(string)
	genericSecret := genericSrc["webhook_secret"].(string)
	genericPath := strings.TrimPrefix(genericSrc["webhook"].(map[string]any)["url"].(string), "https://events.test")

	exactConsumer, _ := createConsumer(t, "rules-generic-exact-"+suffix)
	conditionalConsumer, _ := createConsumer(t, "rules-generic-conditional-"+suffix)
	overlapConsumer, _ := createConsumer(t, "rules-generic-overlap-"+suffix)
	controlConsumer, _ := createConsumer(t, "rules-generic-control-"+suffix)
	exactSub := scCreateSub(t, exactConsumer, genericSourceID, map[string]any{"rules": []any{map[string]any{"type": "deploy.*"}}})
	conditionalSub := scCreateSub(t, conditionalConsumer, genericSourceID, map[string]any{"rules": []any{map[string]any{
		"type": "deploy.finished", "conditions": []any{map[string]any{"field": "env", "operator": "in", "values": []any{"prod"}}},
	}}})
	overlapSub := scCreateSub(t, overlapConsumer, genericSourceID, map[string]any{"rules": []any{
		map[string]any{"type": "deploy.finished"},
		map[string]any{"type": "deploy.finished", "conditions": []any{map[string]any{"field": "env", "operator": "in", "values": []any{"prod"}}}},
	}})
	controlSub := scCreateSub(t, controlConsumer, genericSourceID, map[string]any{})

	type genericEvent struct {
		label     string
		eventType string
		env       string
		exact     bool
		cond      bool
		overlap   bool
	}
	genericEvents := []genericEvent{
		{"failed", "deploy.failed", "prod", false, false, false},
		{"finished-dev", "deploy.finished", "dev", false, false, true},
		{"finished-prod", "deploy.finished", "prod", false, true, true},
		{"finished-staging", "deploy.finished", "staging", false, false, true},
		{"literal-wildcard", "deploy.*", "dev", true, false, false},
	}
	eventIDs := map[string]string{}
	for i, tc := range genericEvents {
		body := srJSON(t, map[string]any{
			"id": fmt.Sprintf("rules-generic-%s-%d", suffix, i), "type": tc.eventType, "actor": "alice", "env": tc.env,
		})
		resp, data := call(t, http.MethodPost, genericPath, "", body, map[string]string{"Authorization": "Bearer " + genericSecret})
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("generic %s = %d %s", tc.label, resp.StatusCode, data)
		}
		dec := decode(t, data)
		id, _ := dec["event_id"].(string)
		if id == "" {
			t.Fatalf("generic %s response missing event_id: %s", tc.label, data)
		}
		eventIDs[tc.label] = id
	}
	if got := scWaitDeliveries(t, controlSub, len(genericEvents)); len(got) != len(genericEvents) {
		t.Fatalf("generic control deliveries = %d, want %d", len(got), len(genericEvents))
	}
	wantSet := func(match func(genericEvent) bool) map[string]int {
		out := map[string]int{}
		for _, tc := range genericEvents {
			if match(tc) {
				out[eventIDs[tc.label]] = 1
			}
		}
		return out
	}
	for _, tc := range []struct {
		name string
		sub  string
		want map[string]int
	}{
		{"exact wildcard stays literal", exactSub, wantSet(func(ev genericEvent) bool { return ev.exact })},
		{"conditional rule", conditionalSub, wantSet(func(ev genericEvent) bool { return ev.cond })},
		{"repeated type overlap delivers once", overlapSub, wantSet(func(ev genericEvent) bool { return ev.overlap })},
	} {
		if got := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, tc.sub)); !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("generic %s deliveries = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestSubscriptionRulesStoredLegacyAndMalformedFailClosed seeds stored filters that the API no longer accepts and
// verifies signed dispatch never treats them as a match-all filter.
func TestSubscriptionRulesStoredLegacyAndMalformedFailClosed(t *testing.T) {
	suffix := giSuffix()
	repo := "acme/rules-stored-" + suffix
	sourceID, secret, hookPath := giCreateGitHubSource(t, "rules-stored-"+suffix, repo)
	sourceUUID, err := uuid.Parse(sourceID)
	if err != nil {
		t.Fatalf("parse source id: %v", err)
	}
	pool := testApp.Pool()

	controlConsumer := ghSeedConsumer(t, pool, "rules-stored-control-"+suffix)
	controlSub := ghSeedSubscription(t, pool, controlConsumer, sourceUUID, `{}`)
	validSubStr := scCreateSub(t, createConsumerOnly(t, "rules-stored-valid-"+suffix), sourceID, map[string]any{
		"rules": []any{map[string]any{"type": "github.issue.opened"}},
	})

	storedFilters := map[string]string{
		"legacy types rule":          `{"rules":[{"types":["github.issue.opened"]}]}`,
		"legacy wildcard rule":       `{"rules":[{"types":["*"]}]}`,
		"empty rules":                `{"rules":[]}`,
		"null rules":                 `{"rules":null}`,
		"malformed type":             `{"rules":[{"type":123}]}`,
		"malformed conditions":       `{"rules":[{"type":"github.issue.opened","conditions":"bad"}]}`,
		"rule with empty type":       `{"rules":[{"type":""}]}`,
		"valid plus legacy wildcard": `{"rules":[{"type":"github.pull_request.opened"},{"types":["*"]}]}`,
	}
	storedSubs := map[string]uuid.UUID{}
	for name, rawFilter := range storedFilters {
		consumer := ghSeedConsumer(t, pool, "rules-stored-"+name+"-"+suffix)
		storedSubs[name] = ghSeedSubscription(t, pool, consumer, sourceUUID, rawFilter)
	}

	resp, data := giPostSigned(t, hookPath, secret, "issues", "rules-stored-"+suffix, srIssueBody("opened", 42, repo, "alice"))
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("signed stored fail-closed event = %d %s", resp.StatusCode, data)
	}
	eventID := giEventID(t, data)

	// The control subscription proves dispatch ran for this event.
	controlDeliveries := scWaitDeliveries(t, controlSub.String(), 1)
	if got := scDeliveryEventIDs(controlDeliveries); len(got) != 1 || got[eventID] != 1 {
		t.Fatalf("control deliveries = %v, want event %s", got, eventID)
	}
	validIDs := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, validSubStr))
	if len(validIDs) != 1 || validIDs[eventID] != 1 {
		t.Fatalf("valid single-type rule deliveries = %v, want event %s once", validIDs, eventID)
	}
	for name, subID := range storedSubs {
		if got := ghDeliveries(t, baseURL, adminToken, subID.String()); len(got) != 0 {
			t.Fatalf("stored %s delivered %d events, want fail-closed 0: %v", name, len(got), got)
		}
	}
}

// createConsumerOnly creates a consumer without issuing an API key.
func createConsumerOnly(t *testing.T, name string) string {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/consumers", adminToken, map[string]any{"name": name}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create consumer = %d %s", resp.StatusCode, data)
	}
	return decode(t, data)["id"].(string)
}
