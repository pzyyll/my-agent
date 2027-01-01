package integration

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// gi* helpers are local to this file so M1/M2 test files can evolve independently.

func giSuffix() string { return fmt.Sprintf("%d", time.Now().UnixNano()) }

func giCreateGitHubSource(t *testing.T, name, repo string) (sourceID, secret, hookPath string) {
	t.Helper()
	src := createSource(t, map[string]any{
		"name": name, "kind": "webhook", "provider": "github", "external_id": repo,
	})
	source := src["source"].(map[string]any)
	webhook := src["webhook"].(map[string]any)
	url, _ := webhook["url"].(string)
	return source["id"].(string), src["webhook_secret"].(string), strings.TrimPrefix(url, "https://events.test")
}

func giPRBodyAt(action string, number int, title, createdAt, updatedAt, repo, marker string) []byte {
	return []byte(fmt.Sprintf(
		`{"action":%q,"number":%d,"pull_request":{"number":%d,"title":%q,"html_url":"https://github.com/%s/pull/%d","created_at":%q,"updated_at":%q,"draft":false},"repository":{"full_name":%q,"html_url":"https://github.com/%s"},"sender":{"login":"alice"},"ec_raw_probe":%q}`,
		action, number, number, title, repo, number, createdAt, updatedAt, repo, repo, marker,
	))
}

func giPRBody(action string, number int, title, updatedAt, repo, marker string) []byte {
	return giPRBodyAt(action, number, title, "2026-01-01T00:00:00Z", updatedAt, repo, marker)
}

func giDraftReleaseBody(action, tag, repo, marker string) []byte {
	return []byte(fmt.Sprintf(
		`{"action":%q,"release":{"id":9001,"tag_name":%q,"name":"Draft release","html_url":"https://github.com/%s/releases/tag/%s","draft":true,"prerelease":false,"created_at":"2026-01-02T00:00:00Z","updated_at":"2026-01-02T00:01:00Z"},"repository":{"full_name":%q,"html_url":"https://github.com/%s"},"sender":{"login":"alice"},"ec_raw_probe":%q}`,
		action, tag, repo, tag, repo, repo, marker,
	))
}

func giPostSigned(t *testing.T, path, secret, event, delivery string, body []byte) (*http.Response, []byte) {
	t.Helper()
	return call(t, http.MethodPost, path, "", body, map[string]string{
		"X-GitHub-Event":      event,
		"X-GitHub-Delivery":   delivery,
		"X-Hub-Signature-256": signSecret(secret, body),
	})
}

func giPostSignedConcurrent(path, secret, event, delivery string, body []byte) (int, []byte, error) {
	req, err := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-GitHub-Event", event)
	req.Header.Set("X-GitHub-Delivery", delivery)
	req.Header.Set("X-Hub-Signature-256", signSecret(secret, body))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	return resp.StatusCode, data, err
}

func giEventID(t *testing.T, data []byte) string {
	t.Helper()
	payload := decode(t, data)
	id, _ := payload["event_id"].(string)
	if id == "" {
		t.Fatalf("webhook response has no event_id: %s", data)
	}
	return id
}

func giGetRaw(t *testing.T, eventID, token string) (*http.Response, []byte) {
	t.Helper()
	return call(t, http.MethodGet, "/api/v1/events/"+eventID+"/raw", token, nil, nil)
}

func giHasHeaderToken(value, want string) bool {
	for _, part := range strings.Split(value, ",") {
		token := strings.ToLower(strings.TrimSpace(part))
		if token == want || strings.HasPrefix(token, want+"=") {
			return true
		}
	}
	return false
}

func giAssertRaw(t *testing.T, resp *http.Response, got, want []byte) {
	t.Helper()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET raw = %d, want 200 application/octet-stream attachment no-store: %s", resp.StatusCode, got)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("GET raw body = %q, want exact stored bytes %q", got, want)
	}
	ct := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	if ct != "application/octet-stream" {
		t.Fatalf("GET raw Content-Type = %q, want application/octet-stream", resp.Header.Get("Content-Type"))
	}
	if !strings.Contains(strings.ToLower(resp.Header.Get("Content-Disposition")), "attachment") {
		t.Fatalf("GET raw Content-Disposition = %q, want attachment", resp.Header.Get("Content-Disposition"))
	}
	if !giHasHeaderToken(resp.Header.Get("Cache-Control"), "no-store") {
		t.Fatalf("GET raw Cache-Control = %q, want no-store", resp.Header.Get("Cache-Control"))
	}
}

func giCount(t *testing.T, pool *pgxpool.Pool, query string, args ...any) int64 {
	t.Helper()
	var n int64
	if err := pool.QueryRow(t.Context(), query, args...).Scan(&n); err != nil {
		t.Fatalf("query %q failed: %v", query, err)
	}
	return n
}

func giDeliveryItems(t *testing.T, eventID string) []any {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/deliveries?event_id="+eventID+"&limit=100", adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list deliveries for event %s = %d %s, want 200", eventID, resp.StatusCode, data)
	}
	items, _ := decode(t, data)["items"].([]any)
	return items
}

func giWaitDeliveryCount(t *testing.T, eventID string, want int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	last := -1
	for {
		items := giDeliveryItems(t, eventID)
		last = len(items)
		if last == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("deliveries for event %s = %d, want %d", eventID, last, want)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func giRawTableBytes(t *testing.T, pool *pgxpool.Pool, eventID string) []byte {
	t.Helper()
	var body []byte
	if err := pool.QueryRow(t.Context(), `SELECT body FROM github_raw_events WHERE event_id = $1::uuid`, eventID).Scan(&body); err != nil {
		t.Fatalf("read github_raw_events for event %s: %v", eventID, err)
	}
	return body
}

func giExec(t *testing.T, pool *pgxpool.Pool, sql string) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), sql); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

func TestGitHubDurableReceipt(t *testing.T) {
	suffix := giSuffix()
	pool := testApp.Pool()
	repo := "acme/intake-" + suffix
	sourceID, secret, hookPath := giCreateGitHubSource(t, "github-intake-"+suffix, repo)
	consumerID, consumerKey := createConsumer(t, "github-intake-consumer-"+suffix)

	subResp, subData := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID,
		"source_id":   sourceID,
		"title":       "GitHub intake subscription",
		"filter": map[string]any{
			"types": []string{"github.pull_request.edited", "github.pull_request.synchronize"},
		},
	}, nil)
	if subResp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription = %d %s, want 201", subResp.StatusCode, subData)
	}
	subID := decode(t, subData)["id"].(string)

	delSync := "gi-" + suffix + "-sync"
	delEdit1 := "gi-" + suffix + "-edit-1"
	delEdit2 := "gi-" + suffix + "-edit-2"
	markerSync := "RAWONLY-SYNC-" + suffix
	markerEdit1 := "RAWONLY-EDIT1-" + suffix
	markerEdit2 := "RAWONLY-EDIT2-" + suffix
	bodySync := giPRBody("synchronize", 42, "Durable sync", "2026-12-29T10:00:00Z", repo, markerSync)
	bodyEdit1 := giPRBody("edited", 42, "Durable edit one", "2026-12-29T10:05:00Z", repo, markerEdit1)
	bodyEdit2 := giPRBody("edited", 42, "Durable edit two", "2026-12-29T10:10:00Z", repo, markerEdit2)

	known := []struct {
		action   string
		delivery string
		body     []byte
		wantType string
		marker   string
	}{
		{"synchronize", delSync, bodySync, "github.pull_request.synchronize", markerSync},
		{"edited", delEdit1, bodyEdit1, "github.pull_request.edited", markerEdit1},
		{"edited", delEdit2, bodyEdit2, "github.pull_request.edited", markerEdit2},
	}
	for _, tc := range known {
		resp, data := giPostSigned(t, hookPath, secret, "pull_request", tc.delivery, tc.body)
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("signed %s delivery %s = %d %s, want 202", tc.action, tc.delivery, resp.StatusCode, data)
		}
	}

	eventsByExternal := func() (map[string]map[string]any, []byte) {
		resp, data := call(t, http.MethodGet, "/api/v1/events?source_id="+sourceID+"&limit=100", adminToken, nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("list events = %d %s, want 200", resp.StatusCode, data)
		}
		out := map[string]map[string]any{}
		items, _ := decode(t, data)["items"].([]any)
		for _, raw := range items {
			item, ok := raw.(map[string]any)
			if !ok {
				t.Fatalf("event item is not an object: %s", data)
			}
			ext, _ := item["external_id"].(string)
			out[ext] = item
		}
		return out, data
	}

	events, listData := eventsByExternal()
	for _, tc := range known {
		if bytes.Contains(listData, []byte(tc.marker)) {
			t.Fatalf("event list leaked raw-only marker %q: %s", tc.marker, listData)
		}
		ev, ok := events[tc.delivery]
		if !ok {
			t.Fatalf("event summary for delivery %s missing: %s", tc.delivery, listData)
		}
		if ev["type"] != tc.wantType {
			t.Fatalf("event %s type = %v, want %s", tc.delivery, ev["type"], tc.wantType)
		}
		id := ev["id"].(string)
		detailResp, detailData := call(t, http.MethodGet, "/api/v1/events/"+id, adminToken, nil, nil)
		if detailResp.StatusCode != http.StatusOK || decode(t, detailData)["type"] != tc.wantType {
			t.Fatalf("event detail %s = %d %s", id, detailResp.StatusCode, detailData)
		}
		if bytes.Contains(detailData, []byte(tc.marker)) {
			t.Fatalf("event detail leaked raw-only marker %q: %s", tc.marker, detailData)
		}
		// The exact original bytes must be retrievable for every accepted delivery.
		rawResp, rawBody := giGetRaw(t, id, adminToken)
		giAssertRaw(t, rawResp, rawBody, tc.body)
		if stored := giRawTableBytes(t, pool, id); !bytes.Equal(stored, tc.body) {
			t.Fatalf("github_raw_events.body for %s = %q, want exact %q", tc.delivery, stored, tc.body)
		}
	}

	// Unknown action: valid business event stored even with no matching subscription.
	delUnknown := "gi-" + suffix + "-unknown"
	markerUnknown := "RAWONLY-UNKNOWN-" + suffix
	bodyUnknown := giPRBody("auto_merge_enabled", 43, "Unknown action", "2026-12-29T10:15:00Z", repo, markerUnknown)
	unknownResp, unknownData := giPostSigned(t, hookPath, secret, "pull_request", delUnknown, bodyUnknown)
	if unknownResp.StatusCode != http.StatusAccepted {
		t.Fatalf("unknown pull_request action = %d %s, want 202 accepted and stored", unknownResp.StatusCode, unknownData)
	}
	unknownID := giEventID(t, unknownData)

	// Draft releases are valid business events and keep their exact body.
	delDraft := "gi-" + suffix + "-draft"
	markerDraft := "RAWONLY-DRAFT-" + suffix
	bodyDraft := giDraftReleaseBody("edited", "v0.0.1-draft", repo, markerDraft)
	draftResp, draftData := giPostSigned(t, hookPath, secret, "release", delDraft, bodyDraft)
	if draftResp.StatusCode != http.StatusAccepted {
		t.Fatalf("draft release event = %d %s, want 202 accepted and stored", draftResp.StatusCode, draftData)
	}
	draftID := giEventID(t, draftData)

	events, listData = eventsByExternal()
	if len(events) != 5 {
		t.Fatalf("stored events for source = %d, want 5 (sync, two edits, unknown action, draft); body=%s", len(events), listData)
	}
	wantExtra := []struct {
		delivery string
		id       string
		wantType string
		body     []byte
		marker   string
	}{
		{delUnknown, unknownID, "github.pull_request.auto_merge_enabled", bodyUnknown, markerUnknown},
		{delDraft, draftID, "github.release.edited", bodyDraft, markerDraft},
	}
	for _, tc := range wantExtra {
		ev, ok := events[tc.delivery]
		if !ok {
			t.Fatalf("unknown/draft event summary for %s missing: %s", tc.delivery, listData)
		}
		if ev["id"] != tc.id || ev["type"] != tc.wantType {
			t.Fatalf("event %s summary = %v, want id=%s type=%s", tc.delivery, ev, tc.id, tc.wantType)
		}
		if bytes.Contains(listData, []byte(tc.marker)) {
			t.Fatalf("event list leaked raw-only marker %q", tc.marker)
		}
		exportResp, exportData := giGetRaw(t, tc.id, adminToken)
		giAssertRaw(t, exportResp, exportData, tc.body)
		if stored := giRawTableBytes(t, pool, tc.id); !bytes.Equal(stored, tc.body) {
			t.Fatalf("github_raw_events.body for %s = %q, want exact %q", tc.delivery, stored, tc.body)
		}
	}

	// Matched events notify once; unmatched unknown/draft events have zero deliveries.
	for _, tc := range known {
		id := events[tc.delivery]["id"].(string)
		giWaitDeliveryCount(t, id, 1)
		if n := giCount(t, pool, `SELECT count(*) FROM deliveries WHERE event_id = $1::uuid`, id); n != 1 {
			t.Fatalf("delivery rows for %s = %d, want 1", tc.delivery, n)
		}
	}
	for _, id := range []string{unknownID, draftID} {
		if items := giDeliveryItems(t, id); len(items) != 0 {
			t.Fatalf("unmatched event %s created %d deliveries, want 0", id, len(items))
		}
	}

	for _, tc := range known {
		id := events[tc.delivery]["id"].(string)
		if n := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch' AND args->>'event_id' = $1`, id); n != 1 {
			t.Fatalf("dispatch jobs for %s = %d, want 1", tc.delivery, n)
		}
	}
	for _, id := range []string{unknownID, draftID} {
		if n := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch' AND args->>'event_id' = $1`, id); n != 1 {
			t.Fatalf("dispatch jobs for unmatched event %s = %d, want 1", id, n)
		}
	}

	// Consumer notifications, summaries and audit output never include raw-only fields.
	claimResp, claimData := call(t, http.MethodPost, "/api/v1/deliveries/claim", consumerKey, map[string]any{"consumer_id": consumerID, "limit": 10, "wait_seconds": 0}, nil)
	if claimResp.StatusCode != http.StatusOK {
		t.Fatalf("consumer claim = %d %s, want 200", claimResp.StatusCode, claimData)
	}
	auditResp, auditData := call(t, http.MethodGet, "/api/v1/audit-logs?limit=100", adminToken, nil, nil)
	if auditResp.StatusCode != http.StatusOK {
		t.Fatalf("list audit logs = %d %s, want 200", auditResp.StatusCode, auditData)
	}
	for _, marker := range []string{markerSync, markerEdit1, markerEdit2, markerUnknown, markerDraft} {
		for name, payload := range map[string][]byte{"claim": claimData, "audit": auditData, "events": listData} {
			if bytes.Contains(payload, []byte(marker)) {
				t.Fatalf("%s response leaked raw-only marker %q", name, marker)
			}
		}
	}

	// Concurrent duplicate delivery IDs: one accepted, the rest duplicates, one event/job/delivery.
	delConcurrent := "gi-" + suffix + "-concurrent"
	markerConcurrent := "RAWONLY-CONCURRENT-" + suffix
	bodyConcurrent := giPRBody("edited", 44, "Concurrent edit", "2026-12-29T10:20:00Z", repo, markerConcurrent)
	const concurrency = 8
	start := make(chan struct{})
	statuses := make(chan int, concurrency)
	errs := make(chan error, concurrency)
	var wg sync.WaitGroup
	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			status, _, err := giPostSignedConcurrent(hookPath, secret, "pull_request", delConcurrent, bodyConcurrent)
			if err != nil {
				errs <- err
				return
			}
			statuses <- status
		}()
	}
	close(start)
	wg.Wait()
	close(errs)
	close(statuses)
	for err := range errs {
		t.Fatalf("concurrent signed delivery: %v", err)
	}
	accepted, duplicates := 0, 0
	for status := range statuses {
		switch status {
		case http.StatusAccepted:
			accepted++
		case http.StatusOK:
			duplicates++
		default:
			t.Fatalf("concurrent duplicate delivery = %d, want 202 once and 200 for duplicates", status)
		}
	}
	if accepted != 1 || duplicates != concurrency-1 {
		t.Fatalf("concurrent duplicate statuses: accepted=%d duplicate=%d, want 1/%d", accepted, duplicates, concurrency-1)
	}

	events, listData = eventsByExternal()
	if len(events) != 6 {
		t.Fatalf("events after concurrent duplicate = %d, want 6; body=%s", len(events), listData)
	}
	if bytes.Contains(listData, []byte(markerConcurrent)) {
		t.Fatalf("event list leaked concurrent raw marker")
	}
	concurrentID := events[delConcurrent]["id"].(string)
	if n := giCount(t, pool, `SELECT count(*) FROM events WHERE source_id = $1::uuid AND external_id = $2`, sourceID, delConcurrent); n != 1 {
		t.Fatalf("events rows for concurrent delivery = %d, want 1", n)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM github_raw_events WHERE event_id = $1::uuid`, concurrentID); n != 1 {
		t.Fatalf("github_raw_events rows for concurrent delivery = %d, want 1", n)
	}
	if stored := giRawTableBytes(t, pool, concurrentID); !bytes.Equal(stored, bodyConcurrent) {
		t.Fatalf("concurrent raw row = %q, want exact %q", stored, bodyConcurrent)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch' AND args->>'event_id' = $1`, concurrentID); n != 1 {
		t.Fatalf("dispatch jobs for concurrent delivery = %d, want 1", n)
	}
	giWaitDeliveryCount(t, concurrentID, 1)
	if n := giCount(t, pool, `SELECT count(*) FROM deliveries WHERE event_id = $1::uuid`, concurrentID); n != 1 {
		t.Fatalf("deliveries for concurrent delivery = %d, want 1", n)
	}
	rawResp, rawBody := giGetRaw(t, concurrentID, adminToken)
	giAssertRaw(t, rawResp, rawBody, bodyConcurrent)

	// Duplicate request must not refresh raw retention or add work.
	var expiryBefore, receivedBefore time.Time
	if err := pool.QueryRow(t.Context(), `SELECT r.expires_at, e.received_at FROM github_raw_events r JOIN events e ON e.id = r.event_id WHERE r.event_id = $1::uuid`, concurrentID).Scan(&expiryBefore, &receivedBefore); err != nil {
		t.Fatalf("read expiry before duplicate: %v", err)
	}
	dupResp, dupData := giPostSigned(t, hookPath, secret, "pull_request", delConcurrent, bodyConcurrent)
	if dupResp.StatusCode != http.StatusOK || decode(t, dupData)["duplicate"] != true || decode(t, dupData)["event_id"] != concurrentID {
		t.Fatalf("duplicate delivery response = %d %s, want 200 duplicate=true event_id=%s", dupResp.StatusCode, dupData, concurrentID)
	}
	var expiryAfter, receivedAfter time.Time
	if err := pool.QueryRow(t.Context(), `SELECT r.expires_at, e.received_at FROM github_raw_events r JOIN events e ON e.id = r.event_id WHERE r.event_id = $1::uuid`, concurrentID).Scan(&expiryAfter, &receivedAfter); err != nil {
		t.Fatalf("read expiry after duplicate: %v", err)
	}
	if !expiryAfter.Equal(expiryBefore) || !receivedAfter.Equal(receivedBefore) {
		t.Fatalf("duplicate refreshed retention: expiry %s -> %s, received %s -> %s", expiryBefore, expiryAfter, receivedBefore, receivedAfter)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM github_raw_events WHERE event_id = $1::uuid`, concurrentID); n != 1 {
		t.Fatalf("raw rows after duplicate = %d, want 1", n)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch' AND args->>'event_id' = $1`, concurrentID); n != 1 {
		t.Fatalf("dispatch jobs after duplicate = %d, want 1", n)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM deliveries WHERE event_id = $1::uuid`, concurrentID); n != 1 {
		t.Fatalf("deliveries after duplicate = %d, want 1", n)
	}

	// Invalid requests are rejected before any event, raw data or job is stored.
	eventsBeforeInvalid := giCount(t, pool, `SELECT count(*) FROM events WHERE source_id = $1::uuid`, sourceID)
	rawBeforeInvalid := giCount(t, pool, `SELECT count(*) FROM github_raw_events r JOIN events e ON e.id = r.event_id WHERE e.source_id = $1::uuid`, sourceID)
	dispatchBeforeInvalid := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch'`)
	invalidMarkers := []string{}

	addInvalidMarker := func(marker string) { invalidMarkers = append(invalidMarkers, marker) }

	badSigMarker := "RAWONLY-BADSIG-" + suffix
	badSigBody := giPRBody("edited", 51, "Bad signature", "2026-12-29T11:00:00Z", repo, badSigMarker)
	addInvalidMarker(badSigMarker)
	resp, data := call(t, http.MethodPost, hookPath, "", badSigBody, map[string]string{
		"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "gi-" + suffix + "-badsig", "X-Hub-Signature-256": "sha256=deadbeef",
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid signature = %d %s, want 401", resp.StatusCode, data)
	}

	missingDeliveryMarker := "RAWONLY-NODELIVERY-" + suffix
	missingDeliveryBody := giPRBody("edited", 52, "Missing delivery", "2026-12-29T11:01:00Z", repo, missingDeliveryMarker)
	addInvalidMarker(missingDeliveryMarker)
	resp, data = call(t, http.MethodPost, hookPath, "", missingDeliveryBody, map[string]string{
		"X-GitHub-Event": "pull_request", "X-Hub-Signature-256": signSecret(secret, missingDeliveryBody),
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing delivery ID = %d %s, want 400", resp.StatusCode, data)
	}

	missingEventMarker := "RAWONLY-NOEVENT-" + suffix
	missingEventBody := giPRBody("edited", 53, "Missing event", "2026-12-29T11:02:00Z", repo, missingEventMarker)
	addInvalidMarker(missingEventMarker)
	resp, data = call(t, http.MethodPost, hookPath, "", missingEventBody, map[string]string{
		"X-GitHub-Delivery": "gi-" + suffix + "-noevent", "X-Hub-Signature-256": signSecret(secret, missingEventBody),
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing event header = %d %s, want 400", resp.StatusCode, data)
	}

	badJSONMarker := "RAWONLY-BADJSON-" + suffix
	badJSONBody := []byte(`{"action":"edited","ec_raw_probe":` + `"` + badJSONMarker + `"`)
	addInvalidMarker(badJSONMarker)
	resp, data = giPostSigned(t, hookPath, secret, "pull_request", "gi-"+suffix+"-badjson", badJSONBody)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid JSON = %d %s, want 400", resp.StatusCode, data)
	}

	mismatchMarker := "RAWONLY-MISMATCH-" + suffix
	mismatchBody := giPRBody("edited", 54, "Wrong repository", "2026-12-29T11:03:00Z", "acme/other-"+suffix, mismatchMarker)
	addInvalidMarker(mismatchMarker)
	resp, data = giPostSigned(t, hookPath, secret, "pull_request", "gi-"+suffix+"-mismatch", mismatchBody)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("repository mismatch = %d %s, want 400", resp.StatusCode, data)
	}

	oversizeMarker := "RAWONLY-OVERSIZE-" + suffix
	oversizeBody := giPRBody("edited", 55, strings.Repeat("x", 5000), "2026-12-29T11:04:00Z", repo, oversizeMarker)
	addInvalidMarker(oversizeMarker)
	resp, data = giPostSigned(t, hookPath, secret, "pull_request", "gi-"+suffix+"-oversize", oversizeBody)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized webhook = %d %s, want 413", resp.StatusCode, data)
	}

	pingMarker := "RAWONLY-PING-" + suffix
	addInvalidMarker(pingMarker)
	pingBody := []byte(`{"zen":"Keep it logically awesome.","hook_id":1,"ec_raw_probe":"` + pingMarker + `"}`)
	pingResp, pingData := giPostSigned(t, hookPath, secret, "ping", "gi-"+suffix+"-ping", pingBody)
	if pingResp.StatusCode != http.StatusOK || decode(t, pingData)["status"] != "ping" {
		t.Fatalf("verified ping = %d %s, want 200 status ping", pingResp.StatusCode, pingData)
	}
	whResp, whData := call(t, http.MethodGet, "/api/v1/sources/"+sourceID+"/webhook", adminToken, nil, nil)
	if whResp.StatusCode != http.StatusOK || decode(t, whData)["verified_at"] == nil {
		t.Fatalf("webhook not marked verified after ping: %d %s", whResp.StatusCode, whData)
	}

	if after := giCount(t, pool, `SELECT count(*) FROM events WHERE source_id = $1::uuid`, sourceID); after != eventsBeforeInvalid {
		t.Fatalf("invalid requests changed event count: before=%d after=%d", eventsBeforeInvalid, after)
	}
	if after := giCount(t, pool, `SELECT count(*) FROM github_raw_events r JOIN events e ON e.id = r.event_id WHERE e.source_id = $1::uuid`, sourceID); after != rawBeforeInvalid {
		t.Fatalf("invalid requests changed raw count: before=%d after=%d", rawBeforeInvalid, after)
	}
	if after := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch'`); after != dispatchBeforeInvalid {
		t.Fatalf("invalid requests enqueued dispatch jobs: before=%d after=%d", dispatchBeforeInvalid, after)
	}
	for _, marker := range invalidMarkers {
		if n := giCount(t, pool, `SELECT count(*) FROM github_raw_events WHERE position($1::bytea in body) > 0`, []byte(marker)); n != 0 {
			t.Fatalf("rejected request marker %q stored in github_raw_events", marker)
		}
	}

	// Forced enqueue failure: the whole intake transaction rolls back and returns a retryable 5xx.
	delRollback := "gi-" + suffix + "-rollback"
	markerRollback := "RAWONLY-ROLLBACK-" + suffix
	bodyRollback := giPRBody("synchronize", 45, "Rollback attempt", "2026-12-29T10:30:00Z", repo, markerRollback)
	triggerSuffix := strings.ReplaceAll(suffix, "-", "_")
	triggerName := "ec_gi_fail_enqueue_" + triggerSuffix
	funcName := triggerName + "_fn"
	rollbackCleanup := func() {
		_, _ = pool.Exec(context.Background(), fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON river_job`, triggerName))
		_, _ = pool.Exec(context.Background(), fmt.Sprintf(`DROP FUNCTION IF EXISTS %s()`, funcName))
	}
	t.Cleanup(rollbackCleanup)
	giExec(t, pool, fmt.Sprintf(`
CREATE OR REPLACE FUNCTION %s() RETURNS trigger AS $$
BEGIN
  IF NEW.kind = 'event_dispatch' AND EXISTS (
    SELECT 1 FROM events e
    WHERE e.id::text = NEW.args->>'event_id'
      AND e.source_id = '%s'::uuid
      AND e.external_id = '%s'
  ) THEN
    RAISE EXCEPTION 'forced enqueue failure for integration test';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql`, funcName, sourceID, delRollback))
	giExec(t, pool, fmt.Sprintf(`CREATE TRIGGER %s BEFORE INSERT ON river_job FOR EACH ROW EXECUTE FUNCTION %s()`, triggerName, funcName))

	eventsBeforeRollback := giCount(t, pool, `SELECT count(*) FROM events WHERE source_id = $1::uuid`, sourceID)
	deliveriesBeforeRollback := giCount(t, pool, `SELECT count(*) FROM deliveries WHERE subscription_id = $1::uuid`, subID)
	dispatchBeforeRollback := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch'`)

	rollbackResp, rollbackData := giPostSigned(t, hookPath, secret, "pull_request", delRollback, bodyRollback)
	if rollbackResp.StatusCode < 500 || rollbackResp.StatusCode > 599 {
		t.Fatalf("forced enqueue failure = %d %s, want retryable 5xx", rollbackResp.StatusCode, rollbackData)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM events WHERE source_id = $1::uuid AND external_id = $2`, sourceID, delRollback); n != 0 {
		t.Fatalf("rolled-back event row persisted: count=%d", n)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM github_raw_events WHERE position($1::bytea in body) > 0`, bodyRollback); n != 0 {
		t.Fatalf("rolled-back raw body persisted: count=%d", n)
	}
	if after := giCount(t, pool, `SELECT count(*) FROM events WHERE source_id = $1::uuid`, sourceID); after != eventsBeforeRollback {
		t.Fatalf("rollback changed event count: before=%d after=%d", eventsBeforeRollback, after)
	}
	if after := giCount(t, pool, `SELECT count(*) FROM deliveries WHERE subscription_id = $1::uuid`, subID); after != deliveriesBeforeRollback {
		t.Fatalf("rollback changed delivery count: before=%d after=%d", deliveriesBeforeRollback, after)
	}
	if after := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch'`); after != dispatchBeforeRollback {
		t.Fatalf("rollback left dispatch job: before=%d after=%d", dispatchBeforeRollback, after)
	}

	rollbackCleanup()
	retryResp, retryData := giPostSigned(t, hookPath, secret, "pull_request", delRollback, bodyRollback)
	if retryResp.StatusCode != http.StatusAccepted {
		t.Fatalf("retry after removing enqueue failure = %d %s, want 202", retryResp.StatusCode, retryData)
	}
	retryID := giEventID(t, retryData)
	rawResp, rawBody = giGetRaw(t, retryID, adminToken)
	giAssertRaw(t, rawResp, rawBody, bodyRollback)
	if stored := giRawTableBytes(t, pool, retryID); !bytes.Equal(stored, bodyRollback) {
		t.Fatalf("retried raw row = %q, want exact %q", stored, bodyRollback)
	}
	events, listData = eventsByExternal()
	if len(events) != 7 || events[delRollback]["id"] != retryID || events[delRollback]["type"] != "github.pull_request.synchronize" {
		t.Fatalf("retried event summary missing or wrong: count=%d body=%s", len(events), listData)
	}
	giWaitDeliveryCount(t, retryID, 1)
	if n := giCount(t, pool, `SELECT count(*) FROM river_job WHERE kind = 'event_dispatch' AND args->>'event_id' = $1`, retryID); n != 1 {
		t.Fatalf("dispatch jobs after retry = %d, want 1", n)
	}
}

func TestGitHubRawExpiry(t *testing.T) {
	suffix := giSuffix()
	pool := testApp.Pool()
	repo := "acme/raw-expiry-" + suffix
	sourceID, secret, hookPath := giCreateGitHubSource(t, "github-raw-expiry-"+suffix, repo)
	consumerID, consumerKey := createConsumer(t, "github-raw-expiry-consumer-"+suffix)

	subResp, subData := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID,
		"source_id":   sourceID,
		"title":       "GitHub raw expiry subscription",
		"filter":      map[string]any{"types": []string{"github.pull_request.edited"}},
	}, nil)
	if subResp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription = %d %s, want 201", subResp.StatusCode, subData)
	}
	subID := decode(t, subData)["id"].(string)

	// Event A: provider time is years in the past; retention must still be receive-based.
	markerA := "RAWONLY-EXPIRY-A-" + suffix
	bodyA := giPRBodyAt("edited", 60, "Expiry A", "2020-01-01T00:00:00Z", "2020-01-02T03:04:05Z", repo, markerA)
	delA := "gi-" + suffix + "-expiry-a"
	respA, dataA := giPostSigned(t, hookPath, secret, "pull_request", delA, bodyA)
	if respA.StatusCode != http.StatusAccepted {
		t.Fatalf("send expiry event A = %d %s, want 202", respA.StatusCode, dataA)
	}
	eventA := giEventID(t, dataA)

	var auditBefore int64
	if err := pool.QueryRow(t.Context(), `SELECT COALESCE(max(id), 0) FROM audit_logs`).Scan(&auditBefore); err != nil {
		t.Fatalf("read audit high-water mark: %v", err)
	}

	// Authorized admin GET raw returns exact bytes as a non-cacheable attachment.
	rawResp, rawBody := giGetRaw(t, eventA, adminToken)
	giAssertRaw(t, rawResp, rawBody, bodyA)

	// Raw access is audited without logging the content.
	var newAudit int64
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM audit_logs WHERE id > $1`, auditBefore).Scan(&newAudit); err != nil {
		t.Fatalf("count new audit rows: %v", err)
	}
	if newAudit < 1 {
		t.Fatalf("admin raw read created no audit row")
	}
	if n := giCount(t, pool, `SELECT count(*) FROM audit_logs WHERE id > $1 AND concat_ws(' ', action, resource_type, resource_id, metadata::text) LIKE '%' || $2 || '%'`, auditBefore, markerA); n != 0 {
		t.Fatalf("audit row leaked raw content for marker %q", markerA)
	}
	auditResp, auditData := call(t, http.MethodGet, "/api/v1/audit-logs?limit=100", adminToken, nil, nil)
	if auditResp.StatusCode != http.StatusOK {
		t.Fatalf("list audit logs = %d %s, want 200", auditResp.StatusCode, auditData)
	}
	if bytes.Contains(auditData, []byte(markerA)) {
		t.Fatalf("audit log API leaked raw content: %s", auditData)
	}

	// Raw storage schema: keyed by event_id, bytea body, timestamptz expiry with an index.
	rows, err := pool.Query(t.Context(), `SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'github_raw_events'`)
	if err != nil {
		t.Fatalf("inspect github_raw_events columns: %v", err)
	}
	columns := map[string][2]string{}
	for rows.Next() {
		var name, dataType, udt string
		if err := rows.Scan(&name, &dataType, &udt); err != nil {
			rows.Close()
			t.Fatalf("scan github_raw_events column: %v", err)
		}
		columns[name] = [2]string{dataType, udt}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate github_raw_events columns: %v", err)
	}
	if cols, ok := columns["event_id"]; !ok || cols[1] != "uuid" {
		t.Fatalf("github_raw_events.event_id = %v, want uuid", cols)
	}
	if cols, ok := columns["body"]; !ok || cols[1] != "bytea" {
		t.Fatalf("github_raw_events.body = %v, want bytea", cols)
	}
	if cols, ok := columns["expires_at"]; !ok || (cols[0] != "timestamp with time zone" && cols[1] != "timestamptz") {
		t.Fatalf("github_raw_events.expires_at = %v, want timestamp with time zone", cols)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage k ON tc.constraint_schema = k.constraint_schema AND tc.constraint_name = k.constraint_name WHERE tc.table_schema = 'public' AND tc.table_name = 'github_raw_events' AND tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE') AND k.column_name = 'event_id'`); n < 1 {
		t.Fatalf("github_raw_events has no primary/unique key on event_id")
	}
	if n := giCount(t, pool, `SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'github_raw_events' AND indexdef ILIKE '%expires_at%'`); n < 1 {
		t.Fatalf("github_raw_events has no expiry index on expires_at")
	}

	var storedA []byte
	var receivedA, expiresA time.Time
	if err := pool.QueryRow(t.Context(), `SELECT r.body, e.received_at, r.expires_at FROM github_raw_events r JOIN events e ON e.id = r.event_id WHERE r.event_id = $1::uuid`, eventA).Scan(&storedA, &receivedA, &expiresA); err != nil {
		t.Fatalf("read raw expiry for event A: %v", err)
	}
	if !bytes.Equal(storedA, bodyA) {
		t.Fatalf("stored raw body = %q, want exact %q", storedA, bodyA)
	}
	const thirtyDays = 30 * 24 * time.Hour
	if diff := expiresA.Sub(receivedA); diff < thirtyDays-2*time.Second || diff > thirtyDays+2*time.Second {
		t.Fatalf("raw expiry is %s after receipt, want 30 days", diff)
	}
	if receivedA.Before(time.Now().Add(-2*time.Minute)) || expiresA.Before(time.Now().Add(29*24*time.Hour)) {
		t.Fatalf("raw expiry is not receive-based (received=%s expires=%s)", receivedA, expiresA)
	}

	// Summaries do not include raw-only data; consumers and anonymous callers are denied raw access.
	detailResp, detailData := call(t, http.MethodGet, "/api/v1/events/"+eventA, adminToken, nil, nil)
	if detailResp.StatusCode != http.StatusOK || bytes.Contains(detailData, []byte(markerA)) {
		t.Fatalf("event summary = %d %s (must not contain raw-only marker)", detailResp.StatusCode, detailData)
	}
	listResp, listData := call(t, http.MethodGet, "/api/v1/events?source_id="+sourceID+"&limit=100", adminToken, nil, nil)
	if listResp.StatusCode != http.StatusOK || bytes.Contains(listData, []byte(markerA)) {
		t.Fatalf("event list = %d (must not contain raw-only marker)", listResp.StatusCode)
	}
	deniedResp, deniedBody := giGetRaw(t, eventA, consumerKey)
	if deniedResp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumer GET raw = %d %s, want 403", deniedResp.StatusCode, deniedBody)
	}
	if bytes.Contains(deniedBody, []byte(markerA)) {
		t.Fatalf("denied consumer response leaked raw bytes")
	}
	anonResp, anonBody := giGetRaw(t, eventA, "")
	if anonResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous GET raw = %d %s, want 401", anonResp.StatusCode, anonBody)
	}
	if bytes.Contains(anonBody, []byte(markerA)) {
		t.Fatalf("anonymous response leaked raw bytes")
	}

	// Missing raw data returns 404.
	var missingID string
	if err := pool.QueryRow(t.Context(), `SELECT gen_random_uuid()::text`).Scan(&missingID); err != nil {
		t.Fatalf("generate missing event id: %v", err)
	}
	missingResp, missingBody := giGetRaw(t, missingID, adminToken)
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET raw for unknown event = %d %s, want 404", missingResp.StatusCode, missingBody)
	}

	// Legacy event row without raw data keeps its summary; raw is 404.
	var legacyID string
	legacyPayload := fmt.Sprintf(`{"repository":%q,"actor":"alice"}`, repo)
	if err := pool.QueryRow(t.Context(),
		`INSERT INTO events (id, source_id, external_id, type, subject, payload, source_uri, occurred_at, received_at)
		 VALUES (gen_random_uuid(), $1::uuid, $2, 'github.pull_request.opened', 'pull/1', $3::jsonb, $4, now(), now())
		 RETURNING id::text`,
		sourceID, "legacy-"+suffix, legacyPayload, "https://github.com/"+repo,
	).Scan(&legacyID); err != nil {
		t.Fatalf("insert legacy event row: %v", err)
	}
	legacySummaryResp, legacySummary := call(t, http.MethodGet, "/api/v1/events/"+legacyID, adminToken, nil, nil)
	if legacySummaryResp.StatusCode != http.StatusOK || decode(t, legacySummary)["type"] != "github.pull_request.opened" {
		t.Fatalf("legacy event summary = %d %s, want 200", legacySummaryResp.StatusCode, legacySummary)
	}
	if legacyRawResp, legacyRawBody := giGetRaw(t, legacyID, adminToken); legacyRawResp.StatusCode != http.StatusNotFound {
		t.Fatalf("legacy event raw = %d %s, want 404", legacyRawResp.StatusCode, legacyRawBody)
	}

	// Event B: read-time expiry boundary (before expiry allowed, at expiry 404 even before cleanup).
	markerB := "RAWONLY-EXPIRY-B-" + suffix
	bodyB := giPRBodyAt("edited", 61, "Expiry B", "2020-02-01T00:00:00Z", "2020-02-02T00:00:00Z", repo, markerB)
	delB := "gi-" + suffix + "-expiry-b"
	respB, dataB := giPostSigned(t, hookPath, secret, "pull_request", delB, bodyB)
	if respB.StatusCode != http.StatusAccepted {
		t.Fatalf("send expiry event B = %d %s, want 202", respB.StatusCode, dataB)
	}
	eventB := giEventID(t, dataB)
	rawBResp, rawBBody := giGetRaw(t, eventB, adminToken)
	giAssertRaw(t, rawBResp, rawBBody, bodyB)

	var boundaryExpiry time.Time
	if err := pool.QueryRow(t.Context(),
		`UPDATE github_raw_events SET expires_at = now() + interval '4 seconds' WHERE event_id = $1::uuid RETURNING expires_at`,
		eventB,
	).Scan(&boundaryExpiry); err != nil {
		t.Fatalf("set boundary expiry: %v", err)
	}
	beforeExpiryResp, beforeExpiryBody := giGetRaw(t, eventB, adminToken)
	giAssertRaw(t, beforeExpiryResp, beforeExpiryBody, bodyB)
	deadline := time.Now().Add(10 * time.Second)
	for {
		var passed bool
		if err := pool.QueryRow(t.Context(), `SELECT now() >= expires_at FROM github_raw_events WHERE event_id = $1::uuid`, eventB).Scan(&passed); err != nil {
			t.Fatalf("check expiry boundary: %v", err)
		}
		if passed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("database time did not reach expiry %s", boundaryExpiry)
		}
		time.Sleep(50 * time.Millisecond)
	}
	atExpiryResp, atExpiryBody := giGetRaw(t, eventB, adminToken)
	if atExpiryResp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET raw at expiry = %d %s, want 404", atExpiryResp.StatusCode, atExpiryBody)
	}
	if n := giCount(t, pool, `SELECT count(*) FROM github_raw_events WHERE event_id = $1::uuid`, eventB); n != 1 {
		t.Fatalf("expired raw row was removed before cleanup: count=%d, want read-time 404 only", n)
	}
	if summaryResp, summaryData := call(t, http.MethodGet, "/api/v1/events/"+eventB, adminToken, nil, nil); summaryResp.StatusCode != http.StatusOK || bytes.Contains(summaryData, []byte(markerB)) {
		t.Fatalf("expired event summary = %d %s, want readable 200 without raw marker", summaryResp.StatusCode, summaryData)
	}

	// Event C: already expired, to verify batch cleanup and rollback of a failed cleanup attempt.
	markerC := "RAWONLY-EXPIRY-C-" + suffix
	bodyC := giPRBody("edited", 62, "Expiry C", "2020-03-02T00:00:00Z", repo, markerC)
	delC := "gi-" + suffix + "-expiry-c"
	respC, dataC := giPostSigned(t, hookPath, secret, "pull_request", delC, bodyC)
	if respC.StatusCode != http.StatusAccepted {
		t.Fatalf("send expiry event C = %d %s, want 202", respC.StatusCode, dataC)
	}
	eventC := giEventID(t, dataC)
	rawCResp, rawCBody := giGetRaw(t, eventC, adminToken)
	giAssertRaw(t, rawCResp, rawCBody, bodyC)
	if _, err := pool.Exec(t.Context(), `UPDATE github_raw_events SET expires_at = now() - interval '1 hour' WHERE event_id = $1::uuid`, eventC); err != nil {
		t.Fatalf("expire raw row C: %v", err)
	}
	if expiredResp, expiredBody := giGetRaw(t, eventC, adminToken); expiredResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expired raw event C = %d %s, want 404", expiredResp.StatusCode, expiredBody)
	}

	// Age A's acknowledged delivery beyond delivery retention; cleanup must not remove A's unexpired raw data.
	giWaitDeliveryCount(t, eventA, 1)
	if _, err := pool.Exec(t.Context(),
		`UPDATE deliveries SET status = 'acknowledged', acked_at = now() - interval '48 hours', lease_token = NULL, lease_expires_at = NULL, updated_at = now() WHERE subscription_id = $1::uuid AND event_id = $2::uuid`,
		subID, eventA,
	); err != nil {
		t.Fatalf("age acknowledged delivery for event A: %v", err)
	}

	// Cleanup fails once on target row B (sequence survives rollback), retries, then removes B and C.
	failSuffix := strings.ReplaceAll(suffix, "-", "_")
	triggerName := "ec_gi_cleanup_fail_" + failSuffix
	funcName := triggerName + "_fn"
	seqName := triggerName + "_seq"
	cleanupTriggerCleanup := func() {
		_, _ = pool.Exec(context.Background(), fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON github_raw_events`, triggerName))
		_, _ = pool.Exec(context.Background(), fmt.Sprintf(`DROP FUNCTION IF EXISTS %s()`, funcName))
		_, _ = pool.Exec(context.Background(), fmt.Sprintf(`DROP SEQUENCE IF EXISTS %s`, seqName))
	}
	t.Cleanup(cleanupTriggerCleanup)
	giExec(t, pool, fmt.Sprintf(`CREATE SEQUENCE %s START 1`, seqName))
	giExec(t, pool, fmt.Sprintf(`
CREATE OR REPLACE FUNCTION %s() RETURNS trigger AS $$
BEGIN
  IF OLD.event_id = '%s'::uuid THEN
    IF nextval('%s') = 1 THEN
      RAISE EXCEPTION 'forced cleanup failure for integration test';
    END IF;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql`, funcName, eventB, seqName))
	giExec(t, pool, fmt.Sprintf(`CREATE TRIGGER %s BEFORE DELETE ON github_raw_events FOR EACH ROW EXECUTE FUNCTION %s()`, triggerName, funcName))

	var cleanupJobID int64
	if err := pool.QueryRow(t.Context(),
		`INSERT INTO river_job (kind, args, state, max_attempts, priority, queue, scheduled_at, created_at)
		 VALUES ('delivery_cleanup', '{}'::jsonb, 'available', 2, 1, 'default', now(), now())
		 RETURNING id`,
	).Scan(&cleanupJobID); err != nil {
		t.Fatalf("insert cleanup job: %v", err)
	}
	deadline = time.Now().Add(15 * time.Second)
	var jobState string
	var attempts int
	for {
		if err := pool.QueryRow(t.Context(), `SELECT state::text, attempt FROM river_job WHERE id = $1`, cleanupJobID).Scan(&jobState, &attempts); err != nil {
			t.Fatalf("read cleanup job: %v", err)
		}
		if jobState == "completed" || jobState == "discarded" || jobState == "cancelled" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("cleanup job still %s after %d attempts", jobState, attempts)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if jobState != "completed" {
		t.Fatalf("cleanup job state = %s, want completed after retry; attempts=%d", jobState, attempts)
	}
	if attempts < 2 {
		t.Fatalf("cleanup job attempts = %d, want >= 2 after injected failure", attempts)
	}

	for _, id := range []string{eventB, eventC} {
		if n := giCount(t, pool, `SELECT count(*) FROM github_raw_events WHERE event_id = $1::uuid`, id); n != 0 {
			t.Fatalf("expired raw row %s remains after cleanup: count=%d", id, n)
		}
		expiredResp, expiredBody := giGetRaw(t, id, adminToken)
		if expiredResp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET raw for cleaned event %s = %d %s, want 404", id, expiredResp.StatusCode, expiredBody)
		}
	}
	// Unexpired raw data survives cleanup even though its acknowledged delivery expired.
	surviveResp, surviveBody := giGetRaw(t, eventA, adminToken)
	giAssertRaw(t, surviveResp, surviveBody, bodyA)
	if n := giCount(t, pool, `SELECT count(*) FROM deliveries WHERE subscription_id = $1::uuid AND event_id = $2::uuid`, subID, eventA); n != 0 {
		t.Fatalf("aged acknowledged delivery for event A remains after cleanup: count=%d", n)
	}

	// Event summaries remain readable after raw cleanup; legacy row still has no raw.
	for id, marker := range map[string]string{eventA: markerA, eventB: markerB, eventC: markerC} {
		summaryResp, summaryData := call(t, http.MethodGet, "/api/v1/events/"+id, adminToken, nil, nil)
		if summaryResp.StatusCode != http.StatusOK {
			t.Fatalf("event summary %s after cleanup = %d %s, want 200", id, summaryResp.StatusCode, summaryData)
		}
		if bytes.Contains(summaryData, []byte(marker)) {
			t.Fatalf("event summary %s leaked raw marker", id)
		}
	}
	legacyAgainResp, legacyAgain := call(t, http.MethodGet, "/api/v1/events/"+legacyID, adminToken, nil, nil)
	if legacyAgainResp.StatusCode != http.StatusOK || decode(t, legacyAgain)["type"] != "github.pull_request.opened" {
		t.Fatalf("legacy summary after cleanup = %d %s, want 200", legacyAgainResp.StatusCode, legacyAgain)
	}
	if legacyRawResp, legacyRawBody := giGetRaw(t, legacyID, adminToken); legacyRawResp.StatusCode != http.StatusNotFound {
		t.Fatalf("legacy raw after cleanup = %d %s, want 404", legacyRawResp.StatusCode, legacyRawBody)
	}
}
