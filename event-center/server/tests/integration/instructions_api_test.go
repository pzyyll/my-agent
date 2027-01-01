package integration

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ---- helpers for persistent subscription instructions tests (si* prefix avoids collisions) ----

func siAssertSubFields(t *testing.T, sub map[string]any, wantText string, wantRev int, wantBy string) time.Time {
	t.Helper()
	instructions, ok := sub["instructions"].(string)
	if !ok {
		t.Fatalf("subscription instructions missing or not a string: %v", sub)
	}
	if instructions != wantText {
		t.Fatalf("subscription instructions = %q, want %q", instructions, wantText)
	}
	revRaw, ok := sub["instructions_revision"]
	if !ok {
		t.Fatalf("subscription instructions_revision missing: %v", sub)
	}
	rev, ok := revRaw.(float64)
	if !ok || rev != float64(wantRev) {
		t.Fatalf("subscription instructions_revision = %v, want %d: %v", revRaw, wantRev, sub)
	}
	by, ok := sub["instructions_updated_by"].(string)
	if !ok || by != wantBy {
		t.Fatalf("subscription instructions_updated_by = %v, want %q: %v", sub["instructions_updated_by"], wantBy, sub)
	}
	atRaw, ok := sub["instructions_updated_at"].(string)
	if !ok {
		t.Fatalf("subscription instructions_updated_at missing or not a string: %v", sub)
	}
	at, err := time.Parse(time.RFC3339, atRaw)
	if err != nil {
		t.Fatalf("subscription instructions_updated_at = %q, want RFC3339: %v", atRaw, err)
	}
	return at
}

func siTimeField(t *testing.T, sub map[string]any, key string) time.Time {
	t.Helper()
	raw, ok := sub[key].(string)
	if !ok {
		t.Fatalf("subscription %s missing or not a string: %v", key, sub)
	}
	parsed, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		t.Fatalf("subscription %s = %q, want RFC3339: %v", key, raw, err)
	}
	return parsed
}

func siCreateSub(t *testing.T, consumerID, sourceID string, extra map[string]any) map[string]any {
	t.Helper()
	body := map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Instructions test subscription"}
	for k, v := range extra {
		body[k] = v
	}
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, body, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription: %d %s", resp.StatusCode, data)
	}
	return decode(t, data)
}

func siGetSub(t *testing.T, id string) map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/subscriptions/"+id, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("get subscription %s: %d %s", id, resp.StatusCode, data)
	}
	return decode(t, data)
}

func siPatchSub(t *testing.T, id string, body any) map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, body, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("patch subscription %s: %d %s", id, resp.StatusCode, data)
	}
	return decode(t, data)
}

func siAssertProblemType(t *testing.T, problem map[string]any, suffix string) {
	t.Helper()
	typ, _ := problem["type"].(string)
	if typ != suffix && !strings.HasSuffix(typ, "#"+suffix) {
		t.Fatalf("problem type = %q, want %q (or about:blank#%s): %v", typ, suffix, suffix, problem)
	}
}

func siAssertFilterTypes(t *testing.T, sub map[string]any, want ...string) {
	t.Helper()
	filter, ok := sub["filter"].(map[string]any)
	if !ok {
		t.Fatalf("subscription filter missing: %v", sub)
	}
	raw, _ := filter["types"].([]any)
	if len(raw) != len(want) {
		t.Fatalf("filter types = %v, want %v", raw, want)
	}
	for i := range want {
		if raw[i] != want[i] {
			t.Fatalf("filter types = %v, want %v", raw, want)
		}
	}
}

type siHistoryRow struct {
	Revision     int64
	Instructions string
	UpdatedAt    time.Time
	UpdatedBy    string
}

func siHistoryRows(t *testing.T, pool *pgxpool.Pool, subID string) []siHistoryRow {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		`SELECT revision, instructions, updated_at, updated_by FROM subscription_instruction_revisions WHERE subscription_id=$1 ORDER BY revision`, subID)
	if err != nil {
		t.Fatalf("query instruction history for %s: %v", subID, err)
	}
	defer rows.Close()
	var out []siHistoryRow
	for rows.Next() {
		var r siHistoryRow
		if err := rows.Scan(&r.Revision, &r.Instructions, &r.UpdatedAt, &r.UpdatedBy); err != nil {
			t.Fatalf("scan instruction history: %v", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate instruction history: %v", err)
	}
	return out
}

func siStateJSON(t *testing.T, sub map[string]any) string {
	t.Helper()
	picked := map[string]any{}
	for _, k := range []string{
		"enabled", "filter", "instructions", "instructions_revision", "instructions_updated_at",
		"instructions_updated_by", "updated_at", "scope_mode", "consumer_id", "source_id",
	} {
		picked[k] = sub[k]
	}
	raw, err := json.Marshal(picked)
	if err != nil {
		t.Fatalf("marshal subscription state: %v", err)
	}
	return string(raw)
}

func siAdminClaim(t *testing.T, key, consumerID string, limit, waitSeconds int) []map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/deliveries/claim", key, map[string]any{
		"consumer_id": consumerID, "limit": limit, "wait_seconds": waitSeconds,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("claim deliveries: %d %s", resp.StatusCode, data)
	}
	raw, ok := decode(t, data)["items"].([]any)
	if !ok {
		t.Fatalf("claim response items missing: %s", data)
	}
	out := make([]map[string]any, 0, len(raw))
	for _, it := range raw {
		out = append(out, it.(map[string]any))
	}
	return out
}

func siFindClaimItem(t *testing.T, items []map[string]any, key, value string) map[string]any {
	t.Helper()
	for _, it := range items {
		if it[key] == value {
			return it
		}
	}
	t.Fatalf("claim items have no %s=%s: %v", key, value, items)
	return nil
}

func siAssertClaimSnapshot(t *testing.T, item map[string]any, subID, wantText string, wantRev int) {
	t.Helper()
	if got, _ := item["subscription_id"].(string); got != subID {
		t.Fatalf("claimed item subscription_id = %v, want %q: %v", item["subscription_id"], subID, item)
	}
	instructions, ok := item["instructions"].(string)
	if !ok {
		t.Fatalf("claimed item instructions missing or not a string: %v", item)
	}
	if instructions != wantText {
		t.Fatalf("claimed item instructions = %q, want %q", instructions, wantText)
	}
	rev, ok := item["instructions_revision"].(float64)
	if !ok || rev != float64(wantRev) {
		t.Fatalf("claimed item instructions_revision = %v, want %d: %v", item["instructions_revision"], wantRev, item)
	}
}

func siJSONStrings(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal value: %v", err)
	}
	return string(raw)
}

// TestInstructionsManagementRESTLifecycle covers management REST creation with and without instructions, reads,
// CAS updates, same-value no-ops, clears, regular filter/enabled updates that leave instructions untouched,
// read-only scope preservation, delete, and transactional version history.
func TestInstructionsManagementRESTLifecycle(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "si-mgmt-"+suffix)
	consumer := createConsumerResource(t, "si-mgmt-"+suffix)

	// Creation without instructions: empty text, revision 0, initial timestamp equals created_at, source management.
	plain := siCreateSub(t, consumer, src.sourceID, nil)
	plainID := plain["id"].(string)
	plainAt := siAssertSubFields(t, plain, "", 0, "management")
	if created := siTimeField(t, plain, "created_at"); !plainAt.Equal(created) {
		t.Fatalf("empty subscription instructions_updated_at = %v, want created_at %v", plainAt, created)
	}
	if hist := siHistoryRows(t, testApp.Pool(), plainID); len(hist) != 0 {
		t.Fatalf("empty creation wrote instruction history: %v", hist)
	}

	// Creation with Markdown instructions: revision 1 and one history row written in the same transaction.
	text := "# Review rules\n\n- Check the issue\n- Reply briefly\n"
	created := siCreateSub(t, consumer, src.sourceID, map[string]any{
		"instructions": text,
		"filter":       map[string]any{"types": []string{"deploy.finished"}},
		"enabled":      false,
	})
	id := created["id"].(string)
	at := siAssertSubFields(t, created, text, 1, "management")
	if created := siTimeField(t, created, "created_at"); !at.Equal(created) {
		t.Fatalf("created instructions_updated_at = %v, want created_at %v", at, created)
	}
	if created["enabled"] != false {
		t.Fatalf("created subscription enabled = %v, want false", created["enabled"])
	}
	siAssertFilterTypes(t, created, "deploy.finished")
	hist := siHistoryRows(t, testApp.Pool(), id)
	if len(hist) != 1 || hist[0].Revision != 1 || hist[0].Instructions != text || hist[0].UpdatedBy != "management" || !hist[0].UpdatedAt.Equal(at) {
		t.Fatalf("creation history = %+v, want revision 1 with time %v", hist, at)
	}

	// GET and list return the same instruction fields.
	got := siGetSub(t, id)
	siAssertSubFields(t, got, text, 1, "management")
	if siStateJSON(t, got) != siStateJSON(t, created) {
		t.Fatalf("GET after create differs from create response: get=%v create=%v", got, created)
	}
	listResp, listData := call(t, http.MethodGet, "/api/v1/subscriptions?consumer_id="+consumer, adminToken, nil, nil)
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("list subscriptions: %d %s", listResp.StatusCode, listData)
	}
	var found bool
	for _, raw := range decode(t, listData)["items"].([]any) {
		item := raw.(map[string]any)
		if item["id"] == id {
			found = true
			siAssertSubFields(t, item, text, 1, "management")
		}
	}
	if !found {
		t.Fatalf("created subscription %s missing from list: %s", id, listData)
	}

	// Update instructions only: revision increments, filter and enabled stay unchanged.
	time.Sleep(5 * time.Millisecond)
	updatedText := "New rules\n\n1. Only deployments\n"
	updated := siPatchSub(t, id, map[string]any{"instructions": updatedText, "expected_revision": 1})
	upAt := siAssertSubFields(t, updated, updatedText, 2, "management")
	if !upAt.After(at) {
		t.Fatalf("instructions_updated_at did not advance: %v -> %v", at, upAt)
	}
	if updated["enabled"] != false {
		t.Fatalf("instructions-only patch changed enabled: %v", updated["enabled"])
	}
	siAssertFilterTypes(t, updated, "deploy.finished")
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != 2 || hist[1].Revision != 2 || hist[1].Instructions != updatedText || hist[1].UpdatedBy != "management" || !hist[1].UpdatedAt.Equal(upAt) {
		t.Fatalf("update history = %+v", hist)
	}

	// Same value with the current revision: 200, no revision bump, no new history, same timestamp.
	same := siPatchSub(t, id, map[string]any{"instructions": updatedText, "expected_revision": 2})
	sameAt := siAssertSubFields(t, same, updatedText, 2, "management")
	if !sameAt.Equal(upAt) {
		t.Fatalf("same-value patch changed instructions_updated_at: %v -> %v", upAt, sameAt)
	}
	if siStateJSON(t, same) != siStateJSON(t, updated) {
		t.Fatalf("same-value patch changed subscription state: %s -> %s", siStateJSON(t, updated), siStateJSON(t, same))
	}
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != 2 {
		t.Fatalf("same-value patch wrote history: %+v", hist)
	}

	// Stale revision with a filter/enabled change: 409 instructions_conflict and no partial write; body never echoed.
	beforeStale := siGetSub(t, id)
	problem, rawProblem := rxExpectProblem(t, http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, map[string]any{
		"instructions":      "stale secret instructions body",
		"expected_revision": 1,
		"filter":            map[string]any{"types": []string{"deploy.failed"}},
		"enabled":           true,
	}, http.StatusConflict)
	siAssertProblemType(t, problem, "instructions_conflict")
	if strings.Contains(string(rawProblem), "stale secret instructions body") {
		t.Fatalf("409 problem echoed the instructions body: %s", rawProblem)
	}
	afterStale := siGetSub(t, id)
	if siStateJSON(t, afterStale) != siStateJSON(t, beforeStale) {
		t.Fatalf("stale revision patch partially wrote state: before=%s after=%s", siStateJSON(t, beforeStale), siStateJSON(t, afterStale))
	}
	siAssertSubFields(t, afterStale, updatedText, 2, "management")
	siAssertFilterTypes(t, afterStale, "deploy.finished")

	// Invalid patches are rejected without changing state.
	tooLong := strings.Repeat("a", 16001)
	invalid := []struct {
		name string
		body any
	}{
		{"missing expected_revision", map[string]any{"instructions": "x"}},
		{"missing instructions", map[string]any{"expected_revision": 2}},
		{"null instructions", map[string]any{"instructions": nil, "expected_revision": 2}},
		{"null expected_revision", map[string]any{"instructions": "x", "expected_revision": nil}},
		{"negative expected_revision", map[string]any{"instructions": "x", "expected_revision": -1}},
		{"string expected_revision", map[string]any{"instructions": "x", "expected_revision": "2"}},
		{"fractional expected_revision", map[string]any{"instructions": "x", "expected_revision": 1.5}},
		{"nul instructions", map[string]any{"instructions": "a\x00b", "expected_revision": 2}},
		{"too long instructions", map[string]any{"instructions": tooLong, "expected_revision": 2}},
	}
	for _, tc := range invalid {
		rxExpectProblem(t, http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, tc.body, http.StatusBadRequest)
		if after := siGetSub(t, id); siStateJSON(t, after) != siStateJSON(t, beforeStale) {
			t.Fatalf("invalid patch %q changed state: %s", tc.name, siStateJSON(t, after))
		}
	}

	// Create validation rejects null, NUL and >16000 code points.
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"null instructions", map[string]any{"consumer_id": consumer, "source_id": src.sourceID, "title": "Instructions test subscription", "instructions": nil}},
		{"nul instructions", map[string]any{"consumer_id": consumer, "source_id": src.sourceID, "title": "Instructions test subscription", "instructions": "a\x00b"}},
		{"too long instructions", map[string]any{"consumer_id": consumer, "source_id": src.sourceID, "title": "Instructions test subscription", "instructions": tooLong}},
	} {
		rxExpectProblem(t, http.MethodPost, "/api/v1/subscriptions", adminToken, tc.body, http.StatusBadRequest)
	}

	// Exactly 16000 Unicode code points are accepted (multibyte characters count as code points, not bytes).
	maxText := strings.Repeat("界", 16000)
	maxCreated := siCreateSub(t, consumer, src.sourceID, map[string]any{"instructions": maxText})
	siAssertSubFields(t, maxCreated, maxText, 1, "management")

	// Clear with the current revision: revision increments and history records the empty body.
	time.Sleep(5 * time.Millisecond)
	cleared := siPatchSub(t, id, map[string]any{"instructions": "", "expected_revision": 2})
	clearAt := siAssertSubFields(t, cleared, "", 3, "management")
	if !clearAt.After(upAt) {
		t.Fatalf("clear did not advance instructions_updated_at: %v -> %v", upAt, clearAt)
	}
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != 3 || hist[2].Revision != 3 || hist[2].Instructions != "" || hist[2].UpdatedBy != "management" || !hist[2].UpdatedAt.Equal(clearAt) {
		t.Fatalf("clear history = %+v", hist)
	}

	// Ordinary enable and filter patches do not change instructions, revision, source or instruction timestamp.
	beforeRegular := siGetSub(t, id)
	enabled := siPatchSub(t, id, map[string]any{"enabled": true})
	siAssertSubFields(t, enabled, "", 3, "management")
	if enabled["enabled"] != true {
		t.Fatalf("enable patch did not apply: %v", enabled)
	}
	if !siTimeField(t, enabled, "instructions_updated_at").Equal(clearAt) {
		t.Fatalf("enable patch changed instructions_updated_at")
	}
	filtered := siPatchSub(t, id, map[string]any{"filter": map[string]any{"types": []string{"deploy.failed"}}})
	siAssertSubFields(t, filtered, "", 3, "management")
	siAssertFilterTypes(t, filtered, "deploy.failed")
	if !siTimeField(t, filtered, "instructions_updated_at").Equal(clearAt) {
		t.Fatalf("filter patch changed instructions_updated_at")
	}
	if got := siStateJSON(t, siGetSub(t, id)); !strings.Contains(got, `"instructions_revision":3`) {
		t.Fatalf("regular patches changed instructions state: %s", got)
	}
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != 3 {
		t.Fatalf("regular patches wrote instruction history: %+v", hist)
	}
	_ = beforeRegular

	// Read-only key keeps read access but cannot change instructions.
	_, readKey := issueAPIKey(t, "si-read-"+suffix, "subscriptions:read")
	resp, data := call(t, http.MethodGet, "/api/v1/subscriptions/"+id, readKey, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("read-only key GET subscription: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPatch, "/api/v1/subscriptions/"+id, readKey, map[string]any{"instructions": "viewer edit", "expected_revision": 3}, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("read-only key PATCH instructions: %d %s, want 403", resp.StatusCode, data)
	}
	if after := siGetSub(t, id); siStateJSON(t, after) != siStateJSON(t, filtered) {
		t.Fatalf("forbidden patch changed state: %s", siStateJSON(t, after))
	}

	// Delete removes the subscription and cascades its history.
	delResp, delData := call(t, http.MethodDelete, "/api/v1/subscriptions/"+id, adminToken, nil, nil)
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete subscription: %d %s", delResp.StatusCode, delData)
	}
	rxExpectProblem(t, http.MethodGet, "/api/v1/subscriptions/"+id, adminToken, nil, http.StatusNotFound)
	if hist := siHistoryRows(t, testApp.Pool(), id); len(hist) != 0 {
		t.Fatalf("deleted subscription kept instruction history: %+v", hist)
	}
}

// TestInstructionsConcurrentCASUniqueWinner sends two concurrent management patches with the same expected_revision.
// The row lock plus revision compare must produce exactly one winner and one 409 instructions_conflict.
func TestInstructionsConcurrentCASUniqueWinner(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "si-cas-"+suffix)
	consumer := createConsumerResource(t, "si-cas-"+suffix)
	created := siCreateSub(t, consumer, src.sourceID, map[string]any{"instructions": "base"})
	id := created["id"].(string)
	siAssertSubFields(t, created, "base", 1, "management")

	ctx := context.Background()
	start := make(chan struct{})
	results := make(chan rxAsyncResult, 2)
	var wg sync.WaitGroup
	for _, text := range []string{"winner-a", "winner-b"} {
		wg.Add(1)
		go func(text string) {
			defer wg.Done()
			<-start
			results <- rxDoAsync(ctx, http.MethodPatch, "/api/v1/subscriptions/"+id, adminToken, map[string]any{
				"instructions": text, "expected_revision": 1,
			})
		}(text)
	}
	close(start)
	wg.Wait()
	close(results)

	var winnerText string
	okCount, conflictCount := 0, 0
	for res := range results {
		if res.err != nil {
			t.Fatalf("concurrent patch request: %v", res.err)
		}
		switch res.status {
		case http.StatusOK:
			okCount++
			body := decode(t, res.body)
			winnerText, _ = body["instructions"].(string)
			siAssertSubFields(t, body, winnerText, 2, "management")
		case http.StatusConflict:
			conflictCount++
			problem := decode(t, res.body)
			siAssertProblemType(t, problem, "instructions_conflict")
			if strings.Contains(string(res.body), "winner-") {
				t.Fatalf("conflict response echoed an instructions body: %s", res.body)
			}
		default:
			t.Fatalf("concurrent patch status = %d, want 200 or 409: %s", res.status, res.body)
		}
	}
	if okCount != 1 || conflictCount != 1 || winnerText == "" {
		t.Fatalf("concurrent CAS results: ok=%d conflict=%d winner=%q", okCount, conflictCount, winnerText)
	}
	final := siGetSub(t, id)
	siAssertSubFields(t, final, winnerText, 2, "management")
	hist := siHistoryRows(t, testApp.Pool(), id)
	if len(hist) != 2 || hist[1].Revision != 2 || hist[1].Instructions != winnerText {
		t.Fatalf("concurrent CAS history = %+v, want base plus %q", hist, winnerText)
	}
}

// TestInstructionsReceiverPatchAndPermissions covers Receiver PATCH strict either-or requests, mutual reads with
// management, CAS conflicts, ownership isolation, revocation, and preserved receiver permissions.
func TestInstructionsReceiverPatchAndPermissions(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "si-rx-"+suffix)
	consumerA := createConsumerResource(t, "si-rx-a-"+suffix)
	consumerB := createConsumerResource(t, "si-rx-b-"+suffix)
	connA, tokenA := rxBind(t, consumerA)
	_, tokenB := rxBind(t, consumerB)

	created := siCreateSub(t, consumerA, src.sourceID, map[string]any{
		"filter": map[string]any{"types": []string{"deploy.finished"}},
	})
	id := created["id"].(string)
	createdAt := siAssertSubFields(t, created, "", 0, "management")
	if !createdAt.Equal(siTimeField(t, created, "created_at")) {
		t.Fatalf("initial instructions_updated_at != created_at")
	}

	// Receiver reads and management reads agree on the instruction fields.
	recvGet := rxGetJSON(t, "/api/v1/receiver/subscriptions/"+id, tokenA, http.StatusOK)
	siAssertSubFields(t, recvGet, "", 0, "management")
	recvList := rxGetJSON(t, "/api/v1/receiver/subscriptions", tokenA, http.StatusOK)
	var listed bool
	for _, raw := range recvList["items"].([]any) {
		item := raw.(map[string]any)
		if item["id"] == id {
			listed = true
			siAssertSubFields(t, item, "", 0, "management")
		}
	}
	if !listed {
		t.Fatalf("receiver list missing own subscription: %v", recvList)
	}
	if admin := siGetSub(t, id); siStateJSON(t, admin) != siStateJSON(t, recvGet) {
		t.Fatalf("receiver and management read differ: receiver=%s admin=%s", siStateJSON(t, recvGet), siStateJSON(t, admin))
	}

	// Receiver bearer tokens cannot use management write endpoints.
	rxExpectProblem(t, http.MethodPatch, "/api/v1/subscriptions/"+id, tokenA, map[string]any{
		"instructions": "elevated", "expected_revision": 0,
	}, http.StatusUnauthorized)

	// Enabled-only receiver patch leaves instructions untouched.
	enabledPatch, enabledData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{"enabled": false}, nil)
	if enabledPatch.StatusCode != http.StatusOK {
		t.Fatalf("receiver pause: %d %s", enabledPatch.StatusCode, enabledData)
	}
	paused := decode(t, enabledData)
	siAssertSubFields(t, paused, "", 0, "management")
	if paused["enabled"] != false {
		t.Fatalf("receiver pause did not disable: %v", paused)
	}
	if !siTimeField(t, paused, "instructions_updated_at").Equal(createdAt) {
		t.Fatalf("receiver pause changed instructions_updated_at")
	}
	siAssertFilterTypes(t, paused, "deploy.finished")

	// Receiver instructions patch: revision 1, source receiver, enabled/filter unchanged.
	time.Sleep(5 * time.Millisecond)
	text1 := "Receiver rule\nline 2"
	setResp, setData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{
		"instructions": text1, "expected_revision": 0,
	}, nil)
	if setResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver instructions patch: %d %s", setResp.StatusCode, setData)
	}
	set := decode(t, setData)
	at1 := siAssertSubFields(t, set, text1, 1, "receiver")
	if !at1.After(createdAt) {
		t.Fatalf("receiver instructions patch did not advance timestamp: %v -> %v", createdAt, at1)
	}
	if set["enabled"] != false {
		t.Fatalf("receiver instructions patch changed enabled: %v", set["enabled"])
	}
	siAssertFilterTypes(t, set, "deploy.finished")
	if admin := siGetSub(t, id); siStateJSON(t, admin) != siStateJSON(t, set) {
		t.Fatalf("management read after receiver patch differs: admin=%s receiver=%s", siStateJSON(t, admin), siStateJSON(t, set))
	}
	if recv := rxGetJSON(t, "/api/v1/receiver/subscriptions/"+id, tokenA, http.StatusOK); siStateJSON(t, recv) != siStateJSON(t, set) {
		t.Fatalf("receiver read after patch differs: %s", siStateJSON(t, recv))
	}

	// Same value with current revision: no bump, same timestamp.
	sameResp, sameData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{
		"instructions": text1, "expected_revision": 1,
	}, nil)
	if sameResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver same-value patch: %d %s", sameResp.StatusCode, sameData)
	}
	same := decode(t, sameData)
	if sameAt := siAssertSubFields(t, same, text1, 1, "receiver"); !sameAt.Equal(at1) {
		t.Fatalf("receiver same-value patch changed timestamp: %v -> %v", at1, sameAt)
	}
	if siStateJSON(t, same) != siStateJSON(t, set) {
		t.Fatalf("receiver same-value patch changed state: %s -> %s", siStateJSON(t, set), siStateJSON(t, same))
	}

	// Stale receiver revision: 409 instructions_conflict, state unchanged, body not echoed.
	beforeStale := siGetSub(t, id)
	problem, rawProblem := rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{
		"instructions": "stale receiver secret body", "expected_revision": 0,
	}, http.StatusConflict)
	siAssertProblemType(t, problem, "instructions_conflict")
	if strings.Contains(string(rawProblem), "stale receiver secret body") {
		t.Fatalf("receiver 409 echoed instructions body: %s", rawProblem)
	}
	if after := siGetSub(t, id); siStateJSON(t, after) != siStateJSON(t, beforeStale) {
		t.Fatalf("stale receiver patch changed state: %s", siStateJSON(t, after))
	}

	// Invalid either-or bodies are rejected and leave state unchanged.
	invalid := []struct {
		name string
		body any
	}{
		{"empty object", map[string]any{}},
		{"instructions without expected", map[string]any{"instructions": "x"}},
		{"expected without instructions", map[string]any{"expected_revision": 1}},
		{"mixed all three", map[string]any{"enabled": true, "instructions": "x", "expected_revision": 1}},
		{"mixed enabled and instructions", map[string]any{"enabled": true, "instructions": "x"}},
		{"mixed enabled and expected", map[string]any{"enabled": true, "expected_revision": 1}},
		{"null instructions", map[string]any{"instructions": nil, "expected_revision": 1}},
		{"null expected", map[string]any{"instructions": "x", "expected_revision": nil}},
		{"negative expected", map[string]any{"instructions": "x", "expected_revision": -1}},
		{"string expected", map[string]any{"instructions": "x", "expected_revision": "1"}},
		{"fractional expected", map[string]any{"instructions": "x", "expected_revision": 1.5}},
		{"nul instructions", map[string]any{"instructions": "a\x00b", "expected_revision": 1}},
		{"enabled wrong type", map[string]any{"enabled": "false"}},
		{"enabled with filter", map[string]any{"enabled": false, "filter": map[string]any{"types": []string{"deploy.finished"}}}},
		{"instructions with filter", map[string]any{"instructions": "x", "expected_revision": 1, "filter": map[string]any{"types": []string{"deploy.finished"}}}},
		{"instructions with consumer_id", map[string]any{"instructions": "x", "expected_revision": 1, "consumer_id": consumerB}},
		{"instructions with upgrade_scope", map[string]any{"instructions": "x", "expected_revision": 1, "upgrade_scope": true}},
		{"instructions with scope_mode", map[string]any{"instructions": "x", "expected_revision": 1, "scope_mode": "current"}},
	}
	for _, tc := range invalid {
		rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, tc.body, http.StatusBadRequest)
		if after := siGetSub(t, id); siStateJSON(t, after) != siStateJSON(t, beforeStale) {
			t.Fatalf("invalid receiver body %q changed state: %s", tc.name, siStateJSON(t, after))
		}
	}

	// Another receiver cannot read or edit the subscription; ownership failure is 404 and changes nothing.
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/subscriptions/"+id, tokenB, nil, http.StatusNotFound)
	rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenB, map[string]any{
		"instructions": "cross consumer write", "expected_revision": 1,
	}, http.StatusNotFound)
	if after := siGetSub(t, id); siStateJSON(t, after) != siStateJSON(t, beforeStale) {
		t.Fatalf("cross-consumer receiver patch changed state: %s", siStateJSON(t, after))
	}

	// Clear through the receiver.
	time.Sleep(5 * time.Millisecond)
	clearResp, clearData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{
		"instructions": "", "expected_revision": 1,
	}, nil)
	if clearResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver clear instructions: %d %s", clearResp.StatusCode, clearData)
	}
	cleared := decode(t, clearData)
	clearAt := siAssertSubFields(t, cleared, "", 2, "receiver")
	if !clearAt.After(at1) {
		t.Fatalf("receiver clear did not advance timestamp: %v -> %v", at1, clearAt)
	}
	if cleared["enabled"] != false {
		t.Fatalf("receiver clear changed enabled: %v", cleared["enabled"])
	}
	siAssertFilterTypes(t, cleared, "deploy.finished")
	hist := siHistoryRows(t, testApp.Pool(), id)
	if len(hist) != 2 || hist[0].Revision != 1 || hist[0].Instructions != text1 || hist[0].UpdatedBy != "receiver" || hist[1].Revision != 2 || hist[1].Instructions != "" || hist[1].UpdatedBy != "receiver" {
		t.Fatalf("receiver instruction history = %+v", hist)
	}

	// Revoking the connection makes receiver reads and writes return 401 and changes nothing.
	beforeRevoke := siGetSub(t, id)
	rxRevokeConnection(t, consumerA, connA)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/subscriptions/"+id, tokenA, nil, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{
		"instructions": "after revoke", "expected_revision": 2,
	}, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+id, tokenA, map[string]any{"enabled": true}, http.StatusUnauthorized)
	if after := siGetSub(t, id); siStateJSON(t, after) != siStateJSON(t, beforeRevoke) {
		t.Fatalf("revoked receiver request changed state: %s", siStateJSON(t, after))
	}
}

// TestInstructionsClaimSnapshotsAndPendingEdits covers shared ClaimedDelivery snapshots: two subscriptions matching
// one event, edits while deliveries are pending, retry and technical replay keeping the same delivery_id, receiver
// claim parity, and empty instructions always being present.
func TestInstructionsClaimSnapshotsAndPendingEdits(t *testing.T) {
	t.Run("two subscriptions same event", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		src := rxSource(t, "si-claim2-"+suffix)
		consumer, key := createConsumer(t, "si-claim2-"+suffix)
		subA := siCreateSub(t, consumer, src.sourceID, map[string]any{
			"instructions": "Rules A", "filter": map[string]any{"types": []string{"deploy.finished"}},
		})["id"].(string)
		subB := siCreateSub(t, consumer, src.sourceID, map[string]any{
			"instructions": "Rules B", "filter": map[string]any{"types": []string{"deploy.finished"}},
		})["id"].(string)
		src.postEvent(t, "same-"+suffix, "deploy.finished", "subject")
		rxWaitDeliveries(t, subA, 1)
		rxWaitDeliveries(t, subB, 1)

		// Edit A while its delivery is still pending: the claim snapshot must use the current revision.
		time.Sleep(5 * time.Millisecond)
		edited := siPatchSub(t, subA, map[string]any{"instructions": "Rules A edited", "expected_revision": 1})
		siAssertSubFields(t, edited, "Rules A edited", 2, "management")

		items := siAdminClaim(t, key, consumer, 10, 0)
		if len(items) != 2 {
			t.Fatalf("claim returned %d items, want 2: %v", len(items), items)
		}
		itemA := siFindClaimItem(t, items, "subscription_id", subA)
		itemB := siFindClaimItem(t, items, "subscription_id", subB)
		siAssertClaimSnapshot(t, itemA, subA, "Rules A edited", 2)
		siAssertClaimSnapshot(t, itemB, subB, "Rules B", 1)
		if itemA["delivery_id"] == itemB["delivery_id"] {
			t.Fatalf("different subscriptions shared delivery_id: %v", itemA["delivery_id"])
		}
		evA, _ := itemA["event"].(map[string]any)
		evB, _ := itemB["event"].(map[string]any)
		if evA == nil || evB == nil || evA["id"] == "" || evA["id"] != evB["id"] {
			t.Fatalf("claim items do not share the same event: A=%v B=%v", evA, evB)
		}
		if itemA["lease_token"] == "" || itemB["lease_token"] == "" {
			t.Fatalf("claim items missing lease tokens: %v", items)
		}
	})

	t.Run("retry and replay keep delivery id", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		src := rxSource(t, "si-claim1-"+suffix)
		consumer, key := createConsumer(t, "si-claim1-"+suffix)
		sub := siCreateSub(t, consumer, src.sourceID, map[string]any{
			"instructions": "R v1", "filter": map[string]any{"types": []string{"deploy.finished"}},
		})["id"].(string)
		src.postEvent(t, "retry-"+suffix, "deploy.finished", "")
		rxWaitDeliveries(t, sub, 1)

		first := siAdminClaim(t, key, consumer, 10, 0)
		if len(first) != 1 {
			t.Fatalf("first claim returned %d items, want 1: %v", len(first), first)
		}
		item := first[0]
		siAssertClaimSnapshot(t, item, sub, "R v1", 1)
		deliveryID, _ := item["delivery_id"].(string)
		lease, _ := item["lease_token"].(string)
		if deliveryID == "" || lease == "" {
			t.Fatalf("first claim item incomplete: %v", item)
		}

		// NACK schedules a retry; edit instructions before the retry is claimed.
		nackResp, nackData := call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/nack", key, map[string]any{
			"consumer_id": consumer, "lease_token": lease, "error": "retry",
		}, nil)
		if nackResp.StatusCode != http.StatusOK {
			t.Fatalf("nack: %d %s", nackResp.StatusCode, nackData)
		}
		time.Sleep(5 * time.Millisecond)
		edited := siPatchSub(t, sub, map[string]any{"instructions": "R v2", "expected_revision": 1})
		siAssertSubFields(t, edited, "R v2", 2, "management")

		// Long poll waits for the retry backoff and returns the same delivery_id with the current snapshot.
		retried := siAdminClaim(t, key, consumer, 10, 3)
		retryItem := siFindClaimItem(t, retried, "delivery_id", deliveryID)
		siAssertClaimSnapshot(t, retryItem, sub, "R v2", 2)
		newLease, _ := retryItem["lease_token"].(string)
		if newLease == "" || newLease == lease {
			t.Fatalf("retry claim lease token = %q, want a new token", newLease)
		}

		// Acknowledge, then replay the same delivery: the row and delivery_id stay the same.
		ackResp, ackData := call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/ack", key, map[string]any{
			"consumer_id": consumer, "lease_token": newLease,
		}, nil)
		if ackResp.StatusCode != http.StatusOK {
			t.Fatalf("ack: %d %s", ackResp.StatusCode, ackData)
		}
		replayResp, replayData := call(t, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/replay", adminToken, nil, nil)
		if replayResp.StatusCode != http.StatusOK {
			t.Fatalf("admin replay: %d %s", replayResp.StatusCode, replayData)
		}
		if replayBody := decode(t, replayData); replayBody["id"] != deliveryID || replayBody["status"] != "pending" {
			t.Fatalf("replay response = %s, want same id pending", replayData)
		}
		time.Sleep(5 * time.Millisecond)
		edited3 := siPatchSub(t, sub, map[string]any{"instructions": "R v3", "expected_revision": 2})
		siAssertSubFields(t, edited3, "R v3", 3, "management")

		replayed := siAdminClaim(t, key, consumer, 10, 0)
		replayItem := siFindClaimItem(t, replayed, "delivery_id", deliveryID)
		siAssertClaimSnapshot(t, replayItem, sub, "R v3", 3)

		// Replay must not have created a second delivery row for the same subscription and event.
		deliveries := rxAllDeliveries(t, "&subscription_id="+sub)
		if len(deliveries) != 1 || deliveries[0]["id"] != deliveryID {
			t.Fatalf("replay changed delivery rows: %v", deliveries)
		}
	})

	t.Run("receiver claim snapshot", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		src := rxSource(t, "si-claimrx-"+suffix)
		consumer := createConsumerResource(t, "si-claimrx-"+suffix)
		_, token := rxBind(t, consumer)
		sub := siCreateSub(t, consumer, src.sourceID, map[string]any{
			"instructions": "C v1", "filter": map[string]any{"types": []string{"deploy.finished"}},
		})["id"].(string)
		src.postEvent(t, "rxclaim-"+suffix, "deploy.finished", "")
		rxWaitDeliveries(t, sub, 1)
		time.Sleep(5 * time.Millisecond)
		edited := siPatchSub(t, sub, map[string]any{"instructions": "C v2", "expected_revision": 1})
		siAssertSubFields(t, edited, "C v2", 2, "management")

		items := rxReceiverClaim(t, token, map[string]any{"limit": 10, "wait_seconds": 0})
		if len(items) != 1 {
			t.Fatalf("receiver claim returned %d items, want 1: %v", len(items), items)
		}
		siAssertClaimSnapshot(t, items[0], sub, "C v2", 2)
		if items[0]["delivery_id"] == "" || items[0]["lease_token"] == "" {
			t.Fatalf("receiver claim item incomplete: %v", items[0])
		}
	})

	t.Run("empty instructions always present", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		src := rxSource(t, "si-claimempty-"+suffix)
		consumer, key := createConsumer(t, "si-claimempty-"+suffix)
		sub := siCreateSub(t, consumer, src.sourceID, map[string]any{
			"filter": map[string]any{"types": []string{"deploy.finished"}},
		})["id"].(string)
		src.postEvent(t, "empty-"+suffix, "deploy.finished", "")
		rxWaitDeliveries(t, sub, 1)
		items := siAdminClaim(t, key, consumer, 10, 0)
		if len(items) != 1 {
			t.Fatalf("claim returned %d items, want 1: %v", len(items), items)
		}
		siAssertClaimSnapshot(t, items[0], sub, "", 0)
	})
}
