package integration

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
)

func tiSubCount(t *testing.T, consumerID, sourceID string) int {
	t.Helper()
	var count int
	if err := testApp.Pool().QueryRow(t.Context(), `SELECT count(*) FROM subscriptions WHERE consumer_id=$1 AND source_id=$2`, uuid.MustParse(consumerID), uuid.MustParse(sourceID)).Scan(&count); err != nil {
		t.Fatalf("count subscriptions: %v", err)
	}
	return count
}

func tiDBTitle(t *testing.T, id string) string {
	t.Helper()
	var title string
	if err := testApp.Pool().QueryRow(t.Context(), `SELECT title FROM subscriptions WHERE id=$1`, uuid.MustParse(id)).Scan(&title); err != nil {
		t.Fatalf("read subscription title %s: %v", id, err)
	}
	return title
}

func tiExpectProblem(t *testing.T, resp *http.Response, data []byte, wantStatus int) map[string]any {
	t.Helper()
	if resp.StatusCode != wantStatus {
		t.Fatalf("status = %d, want %d: %s", resp.StatusCode, wantStatus, data)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/problem+json") {
		t.Fatalf("Content-Type = %q, want application/problem+json: %s", ct, data)
	}
	var problem map[string]any
	if err := json.Unmarshal(data, &problem); err != nil {
		t.Fatalf("decode problem %s: %v", data, err)
	}
	return problem
}

func TestSubscriptionTitleRESTCreateAndValidation(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "ti-create-"+suffix)
	consumerID := createConsumerResource(t, "ti-create-"+suffix)
	_, readKey := issueAPIKey(t, "ti-create-read-"+suffix, "subscriptions:read")

	// Create trims surrounding spaces and returns the stored title in create/list/get responses.
	body := map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": "  Release alerts  "}
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, body, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create trimmed title: %d %s", resp.StatusCode, data)
	}
	created := decode(t, data)
	id := created["id"].(string)
	if created["title"] != "Release alerts" {
		t.Fatalf("create title = %v, want trimmed", created["title"])
	}
	if got := tiDBTitle(t, id); got != "Release alerts" {
		t.Fatalf("stored title = %q, want trimmed", got)
	}
	if got := siGetSub(t, id); got["title"] != "Release alerts" {
		t.Fatalf("GET title = %v, want trimmed", got["title"])
	}
	resp, data = call(t, http.MethodGet, "/api/v1/subscriptions?source_id="+src.sourceID+"&limit=100", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list subscriptions: %d %s", resp.StatusCode, data)
	}
	foundListTitle := false
	for _, raw := range decode(t, data)["items"].([]any) {
		item := raw.(map[string]any)
		if item["id"] == id {
			foundListTitle = item["title"] == "Release alerts"
		}
	}
	if !foundListTitle {
		t.Fatalf("list subscriptions missing trimmed title: %s", data)
	}

	// Create requires a title and rejects invalid values without writing rows.
	before := tiSubCount(t, consumerID, src.sourceID)
	maxAstral := strings.Repeat("😀", 120)
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID, "source_id": src.sourceID, "title": maxAstral,
	}, nil)
	if resp.StatusCode != http.StatusCreated || decode(t, data)["title"] != maxAstral {
		t.Fatalf("create 120 astral title: %d %s", resp.StatusCode, data)
	}
	before++
	invalidCreates := []struct {
		name string
		body map[string]any
	}{
		{"missing", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID}},
		{"null", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": nil}},
		{"empty", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": ""}},
		{"spaces", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": "   "}},
		{"over ASCII", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": strings.Repeat("a", 121)}},
		{"over astral", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": strings.Repeat("😀", 121)}},
		{"newline", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": "a\nb"}},
		{"tab", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": "a\tb"}},
		{"NUL", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": "SECRET\x00title"}},
		{"DEL", map[string]any{"consumer_id": consumerID, "source_id": src.sourceID, "title": "a\x7fb"}},
	}
	for _, tc := range invalidCreates {
		resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, tc.body, nil)
		tiExpectProblem(t, resp, data, http.StatusBadRequest)
		if strings.Contains(string(data), "SECRET") {
			t.Fatalf("%s create error echoed submitted title: %s", tc.name, data)
		}
	}
	if after := tiSubCount(t, consumerID, src.sourceID); after != before {
		t.Fatalf("invalid creates changed subscription count: %d -> %d", before, after)
	}

	// Subscription write scope is required for create.
	resp, data = call(t, http.MethodPost, "/api/v1/subscriptions", readKey, map[string]any{
		"consumer_id": consumerID, "source_id": src.sourceID, "title": "Read-only create",
	}, nil)
	tiExpectProblem(t, resp, data, http.StatusForbidden)
	if after := tiSubCount(t, consumerID, src.sourceID); after != before {
		t.Fatalf("forbidden create changed subscription count: %d -> %d", before, after)
	}
}

func TestSubscriptionTitleRESTPatchAtomicAndMetadata(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "ti-patch-"+suffix)
	consumerID := createConsumerResource(t, "ti-patch-"+suffix)
	_, readKey := issueAPIKey(t, "ti-patch-read-"+suffix, "subscriptions:read")
	initialFilter := map[string]any{"types": []any{"deploy.finished"}}
	created := siCreateSub(t, consumerID, src.sourceID, map[string]any{
		"title": "Initial title", "filter": initialFilter, "instructions": "initial instructions",
	})
	id := created["id"].(string)
	if created["title"] != "Initial title" {
		t.Fatalf("created title = %v, want Initial title", created["title"])
	}
	siAssertSubFields(t, created, "initial instructions", 1, "management")
	historyBefore := len(siHistoryRows(t, testApp.Pool(), id))

	// Title-only update trims input and leaves instruction metadata, filter, enabled and scope untouched.
	before := siGetSub(t, id)
	patched := siPatchSub(t, id, map[string]any{"title": "  Renamed title  "})
	if patched["title"] != "Renamed title" {
		t.Fatalf("title-only patch title = %v", patched["title"])
	}
	after := siGetSub(t, id)
	for _, key := range []string{"instructions", "instructions_revision", "instructions_updated_at", "instructions_updated_by", "filter", "enabled", "scope_mode"} {
		if !jsonEqual(after[key], before[key]) {
			t.Fatalf("title-only patch changed %s: %v -> %v", key, before[key], after[key])
		}
	}
	if got := tiDBTitle(t, id); got != "Renamed title" {
		t.Fatalf("DB title after patch = %q", got)
	}
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != historyBefore {
		t.Fatalf("title-only patch wrote instruction history: %+v", hist)
	}

	// Omitted title preserves the stored title for filter, instructions and enabled updates.
	siPatchSub(t, id, map[string]any{"filter": map[string]any{"exclude_actors": []any{"bot"}}})
	if got := siGetSub(t, id)["title"]; got != "Renamed title" {
		t.Fatalf("filter-only patch title = %v", got)
	}
	siPatchSub(t, id, map[string]any{"enabled": false})
	if got := siGetSub(t, id)["title"]; got != "Renamed title" {
		t.Fatalf("enabled-only patch title = %v", got)
	}
	current := siGetSub(t, id)
	siPatchSub(t, id, map[string]any{"instructions": "updated instructions", "expected_revision": 1})
	current = siGetSub(t, id)
	siAssertSubFields(t, current, "updated instructions", 2, "management")
	if current["title"] != "Renamed title" {
		t.Fatalf("instructions-only patch title = %v", current["title"])
	}

	// Title combines atomically with filter and instructions.
	siPatchSub(t, id, map[string]any{"title": "  Combined title  ", "filter": map[string]any{"types": []any{"deploy.other"}}})
	combined := siGetSub(t, id)
	if combined["title"] != "Combined title" || !jsonEqual(combined["filter"], map[string]any{"types": []any{"deploy.other"}}) {
		t.Fatalf("title+filter patch = %v", combined)
	}
	siAssertSubFields(t, combined, "updated instructions", 2, "management")
	siPatchSub(t, id, map[string]any{"title": "Title with instructions", "instructions": "third", "expected_revision": 2})
	combined = siGetSub(t, id)
	if combined["title"] != "Title with instructions" {
		t.Fatalf("title+instructions patch title = %v", combined["title"])
	}
	siAssertSubFields(t, combined, "third", 3, "management")

	// A stale instructions revision with title in the same PATCH writes neither title nor instructions/filter.
	snapshot := siGetSub(t, id)
	historyBefore = len(siHistoryRows(t, testApp.Pool(), id))
	staleResp, staleData := call(t, http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, map[string]any{
		"title": "Must not stick", "filter": map[string]any{"types": []any{"deploy.stale"}},
		"instructions": "stale write", "expected_revision": 1,
	}, nil)
	problem := tiExpectProblem(t, staleResp, staleData, http.StatusConflict)
	if problem["type"] != "about:blank#instructions_conflict" {
		t.Fatalf("stale title+instructions problem type = %v", problem["type"])
	}
	afterStale := siGetSub(t, id)
	if !jsonEqual(afterStale, snapshot) {
		t.Fatalf("stale title+instructions partially wrote:\nbefore=%v\nafter=%v", snapshot, afterStale)
	}
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != historyBefore {
		t.Fatalf("stale title+instructions wrote history: %+v", hist)
	}

	// Invalid title patches are rejected and leave the subscription unchanged.
	invalidPatches := []struct {
		name string
		body map[string]any
	}{
		{"empty", map[string]any{"title": ""}},
		{"spaces", map[string]any{"title": "   "}},
		{"null", map[string]any{"title": nil}},
		{"over", map[string]any{"title": strings.Repeat("a", 121)}},
		{"newline", map[string]any{"title": "SECRET\n"}},
		{"NUL", map[string]any{"title": "SECRET\x00"}},
		{"tab", map[string]any{"title": "SECRET\t"}},
		{"DEL", map[string]any{"title": "SECRET\x7f"}},
	}
	for _, tc := range invalidPatches {
		resp, data := call(t, http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, tc.body, nil)
		tiExpectProblem(t, resp, data, http.StatusBadRequest)
		if strings.Contains(string(data), "SECRET") {
			t.Fatalf("%s patch error echoed submitted title: %s", tc.name, data)
		}
	}
	if got := siGetSub(t, id); !jsonEqual(got, snapshot) {
		t.Fatalf("invalid title patches changed subscription:\nbefore=%v\nafter=%v", snapshot, got)
	}

	// Read-only keys cannot change titles.
	resp, data := call(t, http.MethodPatch, "/api/v1/subscriptions/"+id, readKey, map[string]any{"title": "Forbidden title"}, nil)
	tiExpectProblem(t, resp, data, http.StatusForbidden)
	if got := siGetSub(t, id); !jsonEqual(got, snapshot) {
		t.Fatalf("forbidden title patch changed subscription: %v", got)
	}
}

func TestSubscriptionTitleValidationWhenGlobalValidationDisabled(t *testing.T) {
	srv, admin := startValidationDisabledApp(t)
	base := srv.URL
	suffix := uuid.NewString()[:8]

	resp, data := validationHTTP(t, base, http.MethodPost, "/api/v1/sources", admin, map[string]any{
		"name": "ti-off-src-" + suffix, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create source: %d %s", resp.StatusCode, data)
	}
	sourceID := decode(t, data)["source"].(map[string]any)["id"].(string)
	resp, data = validationHTTP(t, base, http.MethodPost, "/api/v1/consumers", admin, map[string]any{"name": "ti-off-" + suffix}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create consumer: %d %s", resp.StatusCode, data)
	}
	consumerID := decode(t, data)["id"].(string)

	invalidCreates := []struct {
		name string
		body map[string]any
	}{
		{"missing", map[string]any{"consumer_id": consumerID, "source_id": sourceID}},
		{"null", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": nil}},
		{"empty", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": ""}},
		{"spaces", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "   "}},
		{"control", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "SECRET\nline"}},
		{"NUL", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "SECRET\x00"}},
		{"over", map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": strings.Repeat("a", 121)}},
	}
	for _, tc := range invalidCreates {
		resp, data := validationHTTP(t, base, http.MethodPost, "/api/v1/subscriptions", admin, tc.body, nil)
		tiExpectProblem(t, resp, data, http.StatusBadRequest)
		if strings.Contains(string(data), "SECRET") {
			t.Fatalf("%s create error echoed title: %s", tc.name, data)
		}
	}
	resp, data = validationHTTP(t, base, http.MethodPost, "/api/v1/subscriptions", admin, map[string]any{
		"consumer_id": consumerID, "source_id": sourceID, "title": "  Trimmed offline  ",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("valid create with validation off: %d %s", resp.StatusCode, data)
	}
	created := decode(t, data)
	id := created["id"].(string)
	if created["title"] != "Trimmed offline" {
		t.Fatalf("validation-off create title = %v", created["title"])
	}

	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"empty", map[string]any{"title": ""}},
		{"spaces", map[string]any{"title": "   "}},
		{"null", map[string]any{"title": nil}},
		{"newline", map[string]any{"title": "SECRET\n"}},
		{"NUL", map[string]any{"title": "SECRET\x00"}},
		{"over", map[string]any{"title": strings.Repeat("界", 121)}},
	} {
		resp, data := validationHTTP(t, base, http.MethodPatch, "/api/v1/subscriptions/"+id, admin, tc.body, nil)
		tiExpectProblem(t, resp, data, http.StatusBadRequest)
	}
	resp, data = validationHTTP(t, base, http.MethodPatch, "/api/v1/subscriptions/"+id, admin, map[string]any{"title": "  Offline update  "}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["title"] != "Offline update" {
		t.Fatalf("valid offline title patch: %d %s", resp.StatusCode, data)
	}
}

func TestSubscriptionTitleReceiverContractAndIsolation(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "ti-rx-"+suffix)
	consumerA := createConsumerResource(t, "ti-rx-a-"+suffix)
	consumerB := createConsumerResource(t, "ti-rx-b-"+suffix)
	_, tokenA := rxBind(t, consumerA)
	_, tokenB := rxBind(t, consumerB)
	sub := siCreateSub(t, consumerA, src.sourceID, map[string]any{
		"title": "Alice private title", "instructions": "receiver rules",
	})
	id := sub["id"].(string)

	// Receiver reads include title and the exact subscription response fields.
	got := rxGetJSON(t, "/api/v1/receiver/subscriptions/"+id, tokenA, http.StatusOK)
	if got["title"] != "Alice private title" {
		t.Fatalf("receiver GET title = %v", got["title"])
	}
	siAssertSubFields(t, got, "receiver rules", 1, "management")
	list := rxGetJSON(t, "/api/v1/receiver/subscriptions?limit=100", tokenA, http.StatusOK)
	found := false
	for _, raw := range list["items"].([]any) {
		item := raw.(map[string]any)
		if item["id"] == id {
			found = item["title"] == "Alice private title"
		}
	}
	if !found {
		t.Fatalf("receiver list missing title: %v", list)
	}

	// Receiver PATCH contract is unchanged: title is rejected in every shape and nothing changes.
	before := siGetSub(t, id)
	for _, body := range []map[string]any{
		{"title": "Hijack"},
		{"enabled": true, "title": "Hijack"},
		{"instructions": "new", "expected_revision": 1, "title": "Hijack"},
	} {
		resp, data := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, body, nil)
		tiExpectProblem(t, resp, data, http.StatusBadRequest)
	}
	if after := siGetSub(t, id); !jsonEqual(after, before) {
		t.Fatalf("rejected receiver title patch changed subscription: %v", after)
	}

	// Receiver pause and resume responses keep the title, and instructions updates keep the title.
	pauseResp, pauseData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{"enabled": false}, nil)
	if pauseResp.StatusCode != http.StatusOK || decode(t, pauseData)["title"] != "Alice private title" {
		t.Fatalf("receiver pause: %d %s", pauseResp.StatusCode, pauseData)
	}
	resumeResp, resumeData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{"enabled": true}, nil)
	if resumeResp.StatusCode != http.StatusOK || decode(t, resumeData)["title"] != "Alice private title" {
		t.Fatalf("receiver resume: %d %s", resumeResp.StatusCode, resumeData)
	}
	instrResp, instrData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{
		"instructions": "receiver updated", "expected_revision": 1,
	}, nil)
	if instrResp.StatusCode != http.StatusOK || decode(t, instrData)["title"] != "Alice private title" {
		t.Fatalf("receiver instructions update: %d %s", instrResp.StatusCode, instrData)
	}
	siAssertSubFields(t, decode(t, instrData), "receiver updated", 2, "receiver")

	// Another consumer's receiver token cannot read or patch the subscription or see its title.
	_, otherGet := rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/subscriptions/"+id, tokenB, nil, http.StatusNotFound)
	if strings.Contains(string(otherGet), "Alice private title") {
		t.Fatalf("cross-consumer receiver GET leaked title: %s", otherGet)
	}
	_, otherPatch := rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenB, map[string]any{"enabled": false}, http.StatusNotFound)
	if strings.Contains(string(otherPatch), "Alice private title") {
		t.Fatalf("cross-consumer receiver PATCH leaked title: %s", otherPatch)
	}
	otherList := rxGetJSON(t, "/api/v1/receiver/subscriptions?limit=100", tokenB, http.StatusOK)
	for _, raw := range otherList["items"].([]any) {
		if raw.(map[string]any)["id"] == id {
			t.Fatalf("cross-consumer receiver list returned subscription %s: %v", id, otherList)
		}
	}
}

func TestSubscriptionTitleConcurrentUpdatesPreserveFields(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "ti-conc-"+suffix)
	consumerID := createConsumerResource(t, "ti-conc-"+suffix)
	created := siCreateSub(t, consumerID, src.sourceID, map[string]any{
		"title": "Concurrent start", "instructions": "stay", "filter": map[string]any{"types": []any{"deploy.finished"}},
	})
	id := created["id"].(string)

	start := make(chan struct{})
	results := make(chan rxAsyncResult, 2)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		results <- rxDoAsync(t.Context(), http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, map[string]any{"title": "Concurrent title"})
	}()
	go func() {
		defer wg.Done()
		<-start
		results <- rxDoAsync(t.Context(), http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, map[string]any{"filter": map[string]any{"types": []any{"deploy.other"}}})
	}()
	close(start)
	wg.Wait()
	close(results)
	for res := range results {
		if res.err != nil {
			t.Fatalf("concurrent patch: %v", res.err)
		}
		if res.status != http.StatusOK {
			t.Fatalf("concurrent patch status = %d: %s", res.status, res.body)
		}
	}
	final := siGetSub(t, id)
	if final["title"] != "Concurrent title" {
		t.Fatalf("concurrent final title = %v", final["title"])
	}
	if !jsonEqual(final["filter"], map[string]any{"types": []any{"deploy.other"}}) {
		t.Fatalf("concurrent final filter = %v", final["filter"])
	}
	siAssertSubFields(t, final, "stay", 1, "management")
}

func jsonEqual(a, b any) bool {
	left, err := json.Marshal(a)
	if err != nil {
		return false
	}
	right, err := json.Marshal(b)
	if err != nil {
		return false
	}
	return string(left) == string(right)
}
