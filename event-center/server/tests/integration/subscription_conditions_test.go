package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"
)

func scDecodeFilter(t *testing.T, data []byte) map[string]any {
	t.Helper()
	sub := decode(t, data)
	filter, ok := sub["filter"].(map[string]any)
	if !ok {
		t.Fatalf("subscription has no filter object: %s", data)
	}
	return filter
}

func scAssertJSONEqual(t *testing.T, got any, wantJSON string) {
	t.Helper()
	var want any
	if err := json.Unmarshal([]byte(wantJSON), &want); err != nil {
		t.Fatalf("bad expected JSON: %v", err)
	}
	if !reflect.DeepEqual(got, want) {
		gb, _ := json.Marshal(got)
		wb, _ := json.Marshal(want)
		t.Fatalf("got %s, want %s", gb, wb)
	}
}

func TestSubscriptionConditionsCreateGetPatchAndValidation(t *testing.T) {
	suffix := giSuffix()
	src := createSource(t, map[string]any{"name": "conditions-source-" + suffix, "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
	sourceID := src["source"].(map[string]any)["id"].(string)
	consumerID, _ := createConsumer(t, "conditions-consumer-"+suffix)

	initialFilter := `{"types":["github.workflow_run.completed"],"exclude_actors":["dependabot[bot]"],"conditions":[{"field":"conclusion","operator":"in","values":["failure","cancelled"]},{"field":"run_attempt","operator":"in","values":[1,true,"1"]}]}`
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Conditions test subscription",
		"filter": json.RawMessage(initialFilter),
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create conditional subscription = %d %s", resp.StatusCode, data)
	}
	subID := decode(t, data)["id"].(string)
	scAssertJSONEqual(t, scDecodeFilter(t, data), initialFilter)

	resp, data = call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET subscription = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), initialFilter)

	// PATCH without filter preserves conditions and type rules.
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"enabled": false}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH enabled = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), initialFilter)
	resp, data = call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET after enabled PATCH = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), initialFilter)

	// Invalid PATCH leaves the stored filter and conditions unchanged.
	invalidPatch := []struct {
		name   string
		filter any
	}{
		{"extra condition property", map[string]any{"conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure"}, "extra": true}}}},
		{"bad operator", map[string]any{"conditions": []any{map[string]any{"field": "conclusion", "operator": "equals", "values": []any{"failure"}}}}},
		{"bad field", map[string]any{"conditions": []any{map[string]any{"field": "a.b", "operator": "in", "values": []any{"failure"}}}}},
		{"fractional value", map[string]any{"conditions": []any{map[string]any{"field": "run_attempt", "operator": "in", "values": []any{1.5}}}}},
		{"unsafe integer", map[string]any{"conditions": []any{map[string]any{"field": "run_attempt", "operator": "in", "values": []any{int64(9007199254740992)}}}}},
		{"null conditions", map[string]any{"conditions": nil}},
		{"empty values", map[string]any{"conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []any{}}}}},
	}
	for _, tc := range invalidPatch {
		resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"filter": tc.filter}, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PATCH %s = %d, want 400: %s", tc.name, resp.StatusCode, data)
		}
		_, gotData := call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
		scAssertJSONEqual(t, scDecodeFilter(t, gotData), initialFilter)
	}

	// Replacing the filter replaces all conditions.
	replaced := `{"types":["github.workflow_run.completed"],"conditions":[{"field":"workflow_name","operator":"in","values":["Release"]}]}`
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"filter": json.RawMessage(replaced)}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH replace filter = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), replaced)
	resp, data = call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET replaced = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), replaced)

	// Replacing without conditions clears them; explicit empty conditions also clear.
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"filter": map[string]any{"types": []string{"github.workflow_run.completed"}}}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH remove conditions = %d %s", resp.StatusCode, data)
	}
	scAssertJSONEqual(t, scDecodeFilter(t, data), `{"types":["github.workflow_run.completed"]}`)
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+subID, adminToken, map[string]any{"filter": map[string]any{"types": []string{"github.workflow_run.completed"}, "conditions": []any{}}}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH empty conditions = %d %s", resp.StatusCode, data)
	}
	if got := scDecodeFilter(t, data); got["conditions"] != nil {
		t.Fatalf("empty conditions must be omitted from GET response, got %v", got)
	}

	// Invalid create input is rejected with 400 and creates no subscription.
	manyConditions := make([]any, 17)
	for i := range manyConditions {
		manyConditions[i] = map[string]any{"field": "f", "operator": "in", "values": []any{"v"}}
	}
	manyValues := make([]any, 33)
	for i := range manyValues {
		manyValues[i] = "v"
	}
	invalidFilters := []struct {
		name   string
		filter any
	}{
		{"17 conditions", map[string]any{"conditions": manyConditions}},
		{"33 values", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": manyValues}}}},
		{"missing field", map[string]any{"conditions": []any{map[string]any{"operator": "in", "values": []any{"v"}}}}},
		{"missing operator", map[string]any{"conditions": []any{map[string]any{"field": "f", "values": []any{"v"}}}}},
		{"missing values", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in"}}}},
		{"extra condition property", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{"v"}, "regex": ".*"}}}},
		{"operator not in", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "contains", "values": []any{"v"}}}}},
		{"empty field", map[string]any{"conditions": []any{map[string]any{"field": "", "operator": "in", "values": []any{"v"}}}}},
		{"field too long", map[string]any{"conditions": []any{map[string]any{"field": strings.Repeat("a", 65), "operator": "in", "values": []any{"v"}}}}},
		{"path traversal field", map[string]any{"conditions": []any{map[string]any{"field": "a.b", "operator": "in", "values": []any{"v"}}}}},
		{"empty string value", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{""}}}}},
		{"string value too long", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{strings.Repeat("x", 257)}}}}},
		{"null value", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{nil}}}}},
		{"object value", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{map[string]any{"x": 1}}}}}},
		{"array value", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{[]any{"x"}}}}}},
		{"fractional value", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{1.5}}}}},
		{"unsafe integer value", map[string]any{"conditions": []any{map[string]any{"field": "f", "operator": "in", "values": []any{int64(9007199254740992)}}}}},
		{"null conditions", map[string]any{"conditions": nil}},
		{"non-array conditions", map[string]any{"conditions": map[string]any{"field": "f"}}},
	}
	for _, tc := range invalidFilters {
		beforeResp, beforeData := call(t, http.MethodGet, "/api/v1/subscriptions?consumer_id="+consumerID+"&limit=100", adminToken, nil, nil)
		if beforeResp.StatusCode != http.StatusOK {
			t.Fatalf("list before invalid %s: %d %s", tc.name, beforeResp.StatusCode, beforeData)
		}
		before := len(decode(t, beforeData)["items"].([]any))
		resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
			"consumer_id": consumerID, "source_id": sourceID, "title": "Conditions test subscription",
			"filter": tc.filter,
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

	// Boundary inputs are accepted: 16 conditions, 256-character strings, booleans and max safe integers.
	boundaryConditions := make([]any, 0, 16)
	for i := range 15 {
		boundaryConditions = append(boundaryConditions, map[string]any{"field": fmt.Sprintf("field_%d", i), "operator": "in", "values": []any{"v"}})
	}
	boundaryConditions = append(boundaryConditions, map[string]any{"field": "Field_16", "operator": "in", "values": []any{
		strings.Repeat("界", 256), true, false, int64(9007199254740991), int64(-9007199254740991),
	}})
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Conditions boundary subscription", "filter": map[string]any{"conditions": boundaryConditions},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create boundary conditions = %d %s", resp.StatusCode, data)
	}
	maxValues := make([]any, 32)
	for i := range maxValues {
		maxValues[i] = i
	}
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "Conditions values subscription",
		"filter": map[string]any{"conditions": []any{map[string]any{"field": "n", "operator": "in", "values": maxValues}}},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create 32 values = %d %s", resp.StatusCode, data)
	}
}

func scWaitDeliveries(t *testing.T, subID string, want int) []map[string]any {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for {
		got := ghDeliveries(t, baseURL, adminToken, subID)
		if len(got) >= want {
			return got
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d deliveries on subscription %s (have %d)", want, subID, len(got))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func scCreateSub(t *testing.T, consumerID, sourceID string, filter any) string {
	t.Helper()
	body := map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Conditions test subscription"}
	if filter != nil {
		body["filter"] = filter
	}
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, body, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription = %d %s", resp.StatusCode, data)
	}
	return decode(t, data)["id"].(string)
}

func scDeliveryEventIDs(deliveries []map[string]any) map[string]int {
	out := map[string]int{}
	for _, d := range deliveries {
		if id, ok := d["event_id"].(string); ok {
			out[id]++
		}
	}
	return out
}

func TestSubscriptionConditionsDispatchPreviewAndReplay(t *testing.T) {
	suffix := giSuffix()
	repo := "acme/conditions-" + suffix
	sourceID, secret, hookPath := giCreateGitHubSource(t, "conditions-github-"+suffix, repo)
	filteredConsumer, _ := createConsumer(t, "conditions-filtered-"+suffix)
	unfilteredConsumer, _ := createConsumer(t, "conditions-unfiltered-"+suffix)
	rawOnlyConsumer, _ := createConsumer(t, "conditions-raw-only-"+suffix)

	conditionalFilter := map[string]any{
		"types":      []string{"github.workflow_run.completed"},
		"conditions": []any{map[string]any{"field": "conclusion", "operator": "in", "values": []any{"failure"}}},
	}
	filteredSub := scCreateSub(t, filteredConsumer, sourceID, conditionalFilter)
	unfilteredSub := scCreateSub(t, unfilteredConsumer, sourceID, map[string]any{"types": []string{"github.workflow_run.completed"}})
	rawMarker := "raw-only-marker-" + suffix
	rawOnlySub := scCreateSub(t, rawOnlyConsumer, sourceID, map[string]any{
		"types":      []string{"github.workflow_run.completed"},
		"conditions": []any{map[string]any{"field": "ec_raw_probe", "operator": "in", "values": []any{rawMarker}}},
	})

	workflowBody := func(conclusion string, run int64) []byte {
		return []byte(fmt.Sprintf(`{"action":"completed","ec_raw_probe":%q,"workflow_run":{"id":%d,"name":"Release","run_number":%d,"run_attempt":1,"event":"push","status":"completed","conclusion":%q,"html_url":"https://github.com/%s/actions/runs/%d","head_branch":"main","head_sha":"abc123","path":".github/workflows/release.yml","display_title":"Release","updated_at":"2026-12-31T10:07:35Z","workflow_id":77},"repository":{"full_name":%q},"sender":{"login":"alice"}}`, rawMarker, run, run, conclusion, repo, run, repo))
	}
	eventID := map[string]string{}
	for _, tc := range []struct {
		conclusion string
		run        int64
	}{{"failure", 176}, {"success", 177}} {
		resp, data := giPostSigned(t, hookPath, secret, "workflow_run", fmt.Sprintf("cond-wf-%s-%d", suffix, tc.run), workflowBody(tc.conclusion, tc.run))
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("signed %s webhook = %d %s", tc.conclusion, resp.StatusCode, data)
		}
		eventID[tc.conclusion] = giEventID(t, data)
		evResp, evData := call(t, http.MethodGet, "/api/v1/events/"+eventID[tc.conclusion], adminToken, nil, nil)
		if evResp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s event = %d %s", tc.conclusion, evResp.StatusCode, evData)
		}
		payload := decode(t, evData)["payload"].(map[string]any)
		if payload["conclusion"] != tc.conclusion {
			t.Fatalf("%s event payload conclusion = %v", tc.conclusion, payload["conclusion"])
		}
		if _, exists := payload["ec_raw_probe"]; exists {
			t.Fatalf("raw-only field leaked into stored summary: %v", payload)
		}
	}

	// Both events persist; the unfiltered consumer gets both, the filtered consumer only failure.
	if got := scWaitDeliveries(t, unfilteredSub, 2); len(got) != 2 {
		t.Fatalf("unfiltered deliveries = %d, want 2", len(got))
	}
	gotFiltered := ghDeliveries(t, baseURL, adminToken, filteredSub)
	if ids := scDeliveryEventIDs(gotFiltered); len(gotFiltered) != 1 || ids[eventID["failure"]] != 1 || ids[eventID["success"]] != 0 {
		t.Fatalf("filtered deliveries = %d %v, want only failure %s", len(gotFiltered), ids, eventID["failure"])
	}
	gotUnfiltered := scDeliveryEventIDs(ghDeliveries(t, baseURL, adminToken, unfilteredSub))
	if gotUnfiltered[eventID["failure"]] != 1 || gotUnfiltered[eventID["success"]] != 1 {
		t.Fatalf("unfiltered delivery event ids = %v, want both %v", gotUnfiltered, eventID)
	}
	if got := ghDeliveries(t, baseURL, adminToken, rawOnlySub); len(got) != 0 {
		t.Fatalf("raw-only condition matched %d deliveries, want 0 (summary only)", len(got))
	}

	// Preview uses the saved summary and reports the condition reason without values.
	status, preview, data := ghPreviewHTTP(t, baseURL, adminToken, map[string]any{"source_id": sourceID, "filter": conditionalFilter})
	if status != http.StatusOK {
		t.Fatalf("preview conditional filter = %d %s", status, data)
	}
	if preview.SampleSize != 2 || preview.MatchedCount != 1 {
		t.Fatalf("preview counts = sample %d matched %d, want 2 and 1 (%s)", preview.SampleSize, preview.MatchedCount, data)
	}
	for _, item := range preview.Items {
		switch item.EventID {
		case eventID["failure"]:
			if !item.Matched || len(item.Reasons) != 0 {
				t.Fatalf("failure preview = %+v, want matched without reasons", item)
			}
		case eventID["success"]:
			if item.Matched || !reflect.DeepEqual(item.Reasons, []string{"condition"}) {
				t.Fatalf("success preview = %+v, want rejected with [condition]", item)
			}
		default:
			t.Fatalf("unexpected preview event %s", item.EventID)
		}
	}
	if strings.Contains(string(data), "failure\"") || strings.Contains(string(data), "conclusion") {
		t.Fatalf("preview response leaked condition field or values: %s", data)
	}

	// Another GitHub attribute matches through the summary.
	status, preview, data = ghPreviewHTTP(t, baseURL, adminToken, map[string]any{"source_id": sourceID, "filter": map[string]any{
		"types":      []string{"github.workflow_run.completed"},
		"conditions": []any{map[string]any{"field": "workflow_name", "operator": "in", "values": []any{"Release"}}},
	}})
	if status != http.StatusOK || preview.MatchedCount != 2 {
		t.Fatalf("preview workflow_name = %d matched %d: %s", status, preview.MatchedCount, data)
	}

	// A field present only in the raw body never matches the saved summary in preview.
	status, preview, data = ghPreviewHTTP(t, baseURL, adminToken, map[string]any{"source_id": sourceID, "filter": map[string]any{
		"types":      []string{"github.workflow_run.completed"},
		"conditions": []any{map[string]any{"field": "ec_raw_probe", "operator": "in", "values": []any{rawMarker}}},
	}})
	if status != http.StatusOK || preview.MatchedCount != 0 {
		t.Fatalf("preview raw-only field = %d matched %d: %s", status, preview.MatchedCount, data)
	}
	for _, item := range preview.Items {
		if item.Matched || !reflect.DeepEqual(item.Reasons, []string{"condition"}) {
			t.Fatalf("raw-only preview item = %+v, want [condition]", item)
		}
	}
	if status, _, data := ghPreviewHTTP(t, baseURL, adminToken, map[string]any{"source_id": sourceID, "filter": map[string]any{
		"conditions": []any{map[string]any{"field": "conclusion", "operator": "equals", "values": []any{"failure"}}},
	}}); status != http.StatusBadRequest {
		t.Fatalf("preview invalid operator = %d, want 400: %s", status, data)
	}

	// Replay to a conditional subscription accepts failure and rejects success with 409.
	lateConsumer, _ := createConsumer(t, "conditions-late-"+suffix)
	lateSub := scCreateSub(t, lateConsumer, sourceID, conditionalFilter)
	resp, data := grReplay(t, adminToken, eventID["success"], lateSub, "cond-replay-success-"+suffix, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("replay success event to conditional subscription = %d, want 409: %s", resp.StatusCode, data)
	}
	if got := ghDeliveries(t, baseURL, adminToken, lateSub); len(got) != 0 {
		t.Fatalf("rejected replay created %d deliveries", len(got))
	}
	resp, data = grReplay(t, adminToken, eventID["success"], filteredSub, "cond-replay-existing-"+suffix, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("replay success event to existing conditional subscription = %d, want 409: %s", resp.StatusCode, data)
	}
	resp, data = grReplay(t, adminToken, eventID["failure"], lateSub, "cond-replay-failure-"+suffix, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("replay failure event to conditional subscription = %d, want 200: %s", resp.StatusCode, data)
	}
	if got := decode(t, data); got["event_id"] != eventID["failure"] || got["subscription_id"] != lateSub || got["status"] != "pending" {
		t.Fatalf("allowed replay delivery = %v", got)
	}
	if got := ghDeliveries(t, baseURL, adminToken, lateSub); len(got) != 1 || got[0]["event_id"] != eventID["failure"] {
		t.Fatalf("allowed replay deliveries = %v, want only failure", got)
	}

	// Another source: generic webhook conditions with string, numeric and boolean values.
	genericSrc := createSource(t, map[string]any{"name": "conditions-generic-" + suffix, "kind": "webhook", "provider": "generic", "config": map[string]any{"verification_type": "bearer"}})
	genericSourceID := genericSrc["source"].(map[string]any)["id"].(string)
	genericSecret := genericSrc["webhook_secret"].(string)
	genericPath := strings.TrimPrefix(genericSrc["webhook"].(map[string]any)["url"].(string), "https://events.test")
	genericConsumer, _ := createConsumer(t, "conditions-generic-"+suffix)
	genericControl, _ := createConsumer(t, "conditions-generic-control-"+suffix)
	genericSub := scCreateSub(t, genericConsumer, genericSourceID, map[string]any{
		"types": []string{"deploy.finished"},
		"conditions": []any{
			map[string]any{"field": "severity", "operator": "in", "values": []any{"critical"}},
			map[string]any{"field": "attempt", "operator": "in", "values": []any{2}},
			map[string]any{"field": "dry_run", "operator": "in", "values": []any{false}},
		},
	})
	genericControlSub := scCreateSub(t, genericControl, genericSourceID, map[string]any{"types": []string{"deploy.finished"}})
	genericEvents := []struct {
		body      map[string]any
		wantMatch bool
		label     string
	}{
		{map[string]any{"severity": "critical", "attempt": 2, "dry_run": false}, true, "all match"},
		{map[string]any{"severity": "low", "attempt": 2, "dry_run": false}, false, "string mismatch"},
		{map[string]any{"severity": "CRITICAL", "attempt": 2, "dry_run": false}, false, "case mismatch"},
		{map[string]any{"severity": "critical", "attempt": "2", "dry_run": false}, false, "string is not number"},
		{map[string]any{"severity": "critical", "attempt": 2, "dry_run": true}, false, "boolean mismatch"},
	}
	for i, tc := range genericEvents {
		body, _ := json.Marshal(map[string]any{"id": fmt.Sprintf("cond-generic-%s-%d", suffix, i), "type": "deploy.finished", "actor": "alice", "severity": tc.body["severity"], "attempt": tc.body["attempt"], "dry_run": tc.body["dry_run"]})
		resp, data := call(t, http.MethodPost, genericPath, "", body, map[string]string{"Authorization": "Bearer " + genericSecret})
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("generic %s event = %d %s", tc.label, resp.StatusCode, data)
		}
	}
	if got := scWaitDeliveries(t, genericControlSub, len(genericEvents)); len(got) != len(genericEvents) {
		t.Fatalf("generic control deliveries = %d, want %d", len(got), len(genericEvents))
	}
	if got := ghDeliveries(t, baseURL, adminToken, genericSub); len(got) != 1 {
		t.Fatalf("generic conditional deliveries = %d, want only the all-match event", len(got))
	}
}
