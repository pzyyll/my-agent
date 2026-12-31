package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/store"
)

type ghPreviewItem struct {
	EventID string   `json:"event_id"`
	Type    string   `json:"type"`
	Matched bool     `json:"matched"`
	Reasons []string `json:"reasons"`
}

type ghPreviewResponse struct {
	SampleSize   int             `json:"sample_size"`
	MatchedCount int             `json:"matched_count"`
	Items        []ghPreviewItem `json:"items"`
}

type ghPreviewWant struct {
	Matched bool
	Reasons []string
}

func ghPreviewHTTP(t *testing.T, base, token string, body map[string]any) (int, ghPreviewResponse, []byte) {
	t.Helper()
	resp, data := ghCall(t, base, http.MethodPost, "/api/v1/subscriptions/preview", token, body, nil)
	var out ghPreviewResponse
	if resp.StatusCode == http.StatusOK {
		if err := json.Unmarshal(data, &out); err != nil {
			t.Fatalf("decode preview response: %v (%s)", err, data)
		}
		ghAssertPreviewShape(t, data)
	}
	return resp.StatusCode, out, data
}

func ghAssertPreviewShape(t *testing.T, data []byte) {
	t.Helper()
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatalf("decode preview shape: %v", err)
	}
	if len(raw) != 3 {
		t.Fatalf("preview response keys = %v, want only sample_size, matched_count, items", raw)
	}
	for _, key := range []string{"sample_size", "matched_count", "items"} {
		if _, ok := raw[key]; !ok {
			t.Fatalf("preview response missing %q: %s", key, data)
		}
	}
	items, ok := raw["items"].([]any)
	if !ok {
		t.Fatalf("preview items must be an array: %s", data)
	}
	for i, rawItem := range items {
		item, ok := rawItem.(map[string]any)
		if !ok {
			t.Fatalf("preview item %d is not an object: %s", i, data)
		}
		if len(item) != 4 {
			t.Fatalf("preview item %d keys = %v, want only event_id, type, matched, reasons", i, item)
		}
		for _, key := range []string{"event_id", "type", "matched", "reasons"} {
			if _, ok := item[key]; !ok {
				t.Fatalf("preview item %d missing %q: %s", i, key, data)
			}
		}
		if _, ok := item["reasons"].([]any); !ok {
			t.Fatalf("preview item %d reasons must be an array, got %T", i, item["reasons"])
		}
	}
}

func ghCheckPreview(t *testing.T, res ghPreviewResponse, info map[string]ghEventInfo, want map[string]ghPreviewWant) {
	t.Helper()
	if res.Items == nil {
		t.Fatalf("preview items is null/omitted, want array")
	}
	if res.SampleSize != len(want) || len(res.Items) != len(want) {
		t.Fatalf("preview sample_size=%d items=%d, want %d", res.SampleSize, len(res.Items), len(want))
	}
	seen := map[string]bool{}
	matched := 0
	for _, item := range res.Items {
		ev, ok := info[item.EventID]
		if !ok {
			t.Fatalf("preview returned unknown event_id %q", item.EventID)
		}
		if seen[ev.ExternalID] {
			t.Fatalf("preview returned duplicate event %q", ev.ExternalID)
		}
		seen[ev.ExternalID] = true
		if item.Type != ev.Type {
			t.Fatalf("preview item %s type = %q, want %q", ev.ExternalID, item.Type, ev.Type)
		}
		w, ok := want[ev.ExternalID]
		if !ok {
			t.Fatalf("preview unexpectedly included event %q", ev.ExternalID)
		}
		if item.Reasons == nil {
			t.Fatalf("preview %s reasons is null/missing, want array", ev.ExternalID)
		}
		if item.Matched != w.Matched || !slices.Equal(item.Reasons, w.Reasons) {
			t.Fatalf("preview %s = matched %v reasons %v, want matched %v reasons %v", ev.ExternalID, item.Matched, item.Reasons, w.Matched, w.Reasons)
		}
		if item.Matched {
			matched++
		}
	}
	if res.MatchedCount != matched {
		t.Fatalf("preview matched_count = %d, want %d", res.MatchedCount, matched)
	}
}

func ghPreviewMatchedIDs(res ghPreviewResponse) map[string]bool {
	out := map[string]bool{}
	for _, item := range res.Items {
		if item.Matched {
			out[item.EventID] = true
		}
	}
	return out
}

func ghClaimedEventIDs(items []map[string]any) map[string]bool {
	out := map[string]bool{}
	for _, it := range items {
		ev := it["event"].(map[string]any)
		out[ev["id"].(string)] = true
	}
	return out
}

func ghSeedPreviewEventAt(t *testing.T, pool *pgxpool.Pool, sourceID uuid.UUID, externalID, eventType string, receivedAt time.Time, payload map[string]any) uuid.UUID {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.New()
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO events(id, source_id, external_id, type, payload, source_uri, occurred_at, received_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)`,
		id, sourceID, externalID, eventType, string(raw), "https://github.com/test", receivedAt, receivedAt); err != nil {
		t.Fatalf("seed preview event %s: %v", externalID, err)
	}
	return id
}

func ghSnapshotRows(t *testing.T, pool *pgxpool.Pool, query string) []string {
	t.Helper()
	rows, err := pool.Query(context.Background(), query)
	if err != nil {
		t.Fatalf("snapshot query: %v", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var row string
		if err := rows.Scan(&row); err != nil {
			t.Fatalf("snapshot scan: %v", err)
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("snapshot rows: %v", err)
	}
	return out
}

func TestGitHubFilterPreview(t *testing.T) {
	ctx := context.Background()
	dbName, adminPool := ghTempDB(t)
	ghMigrateTo(t, adminPool, 5)

	const repo = "acme/preview-legacy"
	const legacyFilterJSON = `{"types":["github.pull_request.opened","github.pull_request.edited","github.release.published"],"exclude_actors":["dependabot[bot]"]}`
	legacySource, _ := ghSeedGitHubWebhookSource(t, adminPool, "preview-legacy-source", repo, "whsec_preview_legacy")
	legacyConsumer := ghSeedConsumer(t, adminPool, "preview-legacy-consumer")
	legacySub := ghSeedSubscription(t, adminPool, legacyConsumer, legacySource, legacyFilterJSON)

	upgradePool := ghPoolWithBaseline(t, dbName, ghScopeLegacyV1)
	if err := ghGooseUpTo(upgradePool, 6); err != nil {
		t.Fatalf("upgrade preview database with legacy_v1: %v", err)
	}

	inst, srv, admin := ghStartTempApp(t, dbName)
	base := srv.URL
	legacyKey := ghIssueKey(t, base, admin, legacyConsumer.String())

	legacyFilter := map[string]any{
		"types":          []string{"github.pull_request.opened", "github.pull_request.edited", "github.release.published"},
		"exclude_actors": []string{"dependabot[bot]"},
	}
	wildcardFilter := map[string]any{"types": []string{"github.pull_request.*"}, "exclude_actors": []string{"dependabot[bot]"}}

	legacySubView := ghGetSub(t, base, admin, legacySub.String())
	ghAssertScope(t, legacySubView, ghScopeLegacyV1, "preview legacy subscription")

	currentConsumer, currentKey := ghCreateConsumerHTTP(t, base, admin, "preview-current-consumer")
	currentSub := ghCreateSub(t, base, admin, map[string]any{
		"consumer_id": currentConsumer, "source_id": legacySource.String(), "filter": wildcardFilter,
	})
	currentSubID := currentSub["id"].(string)
	ghAssertScope(t, currentSub, ghScopeCurrent, "preview current subscription")

	otherSource := ghSeedSource(t, inst.Pool(), "preview-other-source", "webhook", "github", "acme/preview-other")
	otherConsumer, _ := ghCreateConsumerHTTP(t, base, admin, "preview-other-consumer")
	otherSub := ghCreateSub(t, base, admin, map[string]any{
		"consumer_id": otherConsumer, "source_id": otherSource.String(), "filter": map[string]any{"types": []string{"*"}},
	})
	otherSubID := otherSub["id"].(string)
	genericSource := ghSeedSource(t, inst.Pool(), "preview-generic-source", "webhook", "generic", "")
	watcherSource := ghSeedSource(t, inst.Pool(), "preview-watcher-source", "watcher", "github", "")
	orderSource := ghSeedSource(t, inst.Pool(), "preview-order-source", "webhook", "github", "acme/preview-order")

	events := []struct {
		id, typ, actor string
		draft          bool
	}{
		{"ev-open-alice", "github.pull_request.opened", "alice", false},
		{"ev-open-bot", "github.pull_request.opened", "dependabot[bot]", false},
		{"ev-edit-alice", "github.pull_request.edited", "alice", false},
		{"ev-edit-bot", "github.pull_request.edited", "dependabot[bot]", false},
		{"ev-labeled-alice", "github.pull_request.labeled", "alice", false},
		{"ev-issue-alice", "github.issue.opened", "alice", false},
		{"ev-draft-release", "github.release.published", "alice", true},
		{"ev-stable-release", "github.release.published", "alice", false},
		{"ev-push-bot", "github.push", "dependabot[bot]", false},
	}
	for _, ev := range events {
		ghInsertEvent(t, inst.Pool(), legacySource, ev.id, ev.typ, map[string]any{
			"actor": ev.actor, "draft": ev.draft, "repository": repo, "raw_marker": "RAW_PREVIEW_SHOULD_NOT_LEAK",
		})
	}
	info := ghEventsByID(t, base, admin, legacySource.String())

	orderBase := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	orderIDs := make([]string, 55)
	for i := range orderIDs {
		typ := "github.issue.opened"
		if i%2 == 1 {
			typ = "github.pull_request.opened"
		}
		orderIDs[i] = ghSeedPreviewEventAt(t, inst.Pool(), orderSource,
			fmt.Sprintf("order-%02d", i), typ, orderBase.Add(time.Duration(i)*time.Minute),
			map[string]any{"actor": "alice"}).String()
	}

	subscriptionKey, _, err := auth.CreateKey(ctx, store.New(inst.Pool()), "preview-subscription-manager", []string{"subscriptions:read", "subscriptions:write"})
	if err != nil {
		t.Fatal(err)
	}
	nonSubscriptionKey, _, err := auth.CreateKey(ctx, store.New(inst.Pool()), "preview-no-subscription-scope", []string{"events:read", "sources:read", "deliveries:consume"})
	if err != nil {
		t.Fatal(err)
	}

	subsQuery := `SELECT id::text || '|' || consumer_id::text || '|' || source_id::text || '|' || enabled::text || '|' || filter::text || '|' || scope_mode || '|' || updated_at::text FROM subscriptions ORDER BY id`
	deliveriesQuery := `SELECT id::text || '|' || subscription_id::text || '|' || event_id::text || '|' || status || '|' || attempt_count::text || '|' || coalesce(lease_token,'') || '|' || coalesce(lease_expires_at::text,'') || '|' || coalesce(acked_at::text,'') || '|' || coalesce(last_error,'') || '|' || updated_at::text FROM deliveries ORDER BY id`
	eventsQuery := `SELECT id::text || '|' || external_id || '|' || type || '|' || payload::text || '|' || received_at::text FROM events ORDER BY id`
	subsBefore := ghSnapshotRows(t, inst.Pool(), subsQuery)
	deliveriesBefore := ghSnapshotRows(t, inst.Pool(), deliveriesQuery)
	eventsBefore := ghSnapshotRows(t, inst.Pool(), eventsQuery)

	emptyReasons := []string{}
	legacyStoredWant := map[string]ghPreviewWant{
		"ev-open-alice":     {true, emptyReasons},
		"ev-open-bot":       {false, []string{"actor"}},
		"ev-edit-alice":     {false, []string{"legacy_scope"}},
		"ev-edit-bot":       {false, []string{"legacy_scope", "actor"}},
		"ev-labeled-alice":  {false, []string{"legacy_scope", "type"}},
		"ev-issue-alice":    {false, []string{"type"}},
		"ev-draft-release":  {false, []string{"legacy_scope"}},
		"ev-stable-release": {true, emptyReasons},
		"ev-push-bot":       {false, []string{"legacy_scope", "type", "actor"}},
	}
	legacyStoredUpgradedWant := map[string]ghPreviewWant{
		"ev-open-alice":     {true, emptyReasons},
		"ev-open-bot":       {false, []string{"actor"}},
		"ev-edit-alice":     {true, emptyReasons},
		"ev-edit-bot":       {false, []string{"actor"}},
		"ev-labeled-alice":  {false, []string{"type"}},
		"ev-issue-alice":    {false, []string{"type"}},
		"ev-draft-release":  {true, emptyReasons},
		"ev-stable-release": {true, emptyReasons},
		"ev-push-bot":       {false, []string{"type", "actor"}},
	}
	legacyWildcardWant := map[string]ghPreviewWant{
		"ev-open-alice":     {false, []string{"type"}},
		"ev-open-bot":       {false, []string{"type", "actor"}},
		"ev-edit-alice":     {false, []string{"legacy_scope", "type"}},
		"ev-edit-bot":       {false, []string{"legacy_scope", "type", "actor"}},
		"ev-labeled-alice":  {false, []string{"legacy_scope", "type"}},
		"ev-issue-alice":    {false, []string{"type"}},
		"ev-draft-release":  {false, []string{"legacy_scope", "type"}},
		"ev-stable-release": {false, []string{"type"}},
		"ev-push-bot":       {false, []string{"legacy_scope", "type", "actor"}},
	}
	currentWildcardWant := map[string]ghPreviewWant{
		"ev-open-alice":     {true, emptyReasons},
		"ev-open-bot":       {false, []string{"actor"}},
		"ev-edit-alice":     {true, emptyReasons},
		"ev-edit-bot":       {false, []string{"actor"}},
		"ev-labeled-alice":  {true, emptyReasons},
		"ev-issue-alice":    {false, []string{"type"}},
		"ev-draft-release":  {false, []string{"type"}},
		"ev-stable-release": {false, []string{"type"}},
		"ev-push-bot":       {false, []string{"type", "actor"}},
	}

	previewBody := func(sourceID string, filter map[string]any) map[string]any {
		return map[string]any{"source_id": sourceID, "filter": filter}
	}
	noRaw := func(label string, data []byte) {
		t.Helper()
		if bytes.Contains(data, []byte("RAW_PREVIEW_SHOULD_NOT_LEAK")) || bytes.Contains(data, []byte("raw_marker")) {
			t.Fatalf("%s leaked raw event payload: %s", label, data)
		}
	}
	expectPreview := func(label, token string, body map[string]any, want map[string]ghPreviewWant) ghPreviewResponse {
		t.Helper()
		status, got, data := ghPreviewHTTP(t, base, token, body)
		if status != http.StatusOK {
			t.Fatalf("%s: status %d, want 200: %s", label, status, data)
		}
		noRaw(label, data)
		ghCheckPreview(t, got, info, want)
		return got
	}
	expectStatus := func(label, token string, body map[string]any, want int) {
		t.Helper()
		status, _, data := ghPreviewHTTP(t, base, token, body)
		if status != want {
			t.Fatalf("%s: status %d, want %d: %s", label, status, want, data)
		}
	}

	// Legacy stored filter keeps legacy scope, draft exclusion and old exact semantics.
	gotLegacyStored := expectPreview("legacy stored filter", admin, map[string]any{
		"source_id": legacySource.String(), "filter": legacyFilter, "subscription_id": legacySub.String(),
	}, legacyStoredWant)
	// upgrade_scope previews the current matcher without changing the stored subscription.
	expectPreview("legacy upgraded stored filter", admin, map[string]any{
		"source_id": legacySource.String(), "filter": legacyFilter, "subscription_id": legacySub.String(), "upgrade_scope": true,
	}, legacyStoredUpgradedWant)
	// Wildcards stay inert in legacy scope and activate only with upgrade_scope.
	expectPreview("legacy wildcard not upgraded", admin, map[string]any{
		"source_id": legacySource.String(), "filter": wildcardFilter, "subscription_id": legacySub.String(), "upgrade_scope": false,
	}, legacyWildcardWant)
	gotLegacyUpgradedWildcard := expectPreview("legacy wildcard upgraded", admin, map[string]any{
		"source_id": legacySource.String(), "filter": wildcardFilter, "subscription_id": legacySub.String(), "upgrade_scope": true,
	}, currentWildcardWant)
	gotCurrentSub := expectPreview("current subscription", admin, map[string]any{
		"source_id": legacySource.String(), "filter": wildcardFilter, "subscription_id": currentSubID,
	}, currentWildcardWant)
	// A key with only subscription scopes can preview; no source/event scope is needed.
	gotCurrentDefault := expectPreview("current default with subscription key", subscriptionKey,
		previewBody(legacySource.String(), wildcardFilter), currentWildcardWant)

	// Empty source returns an empty array and zero counts.
	{
		status, empty, data := ghPreviewHTTP(t, base, admin, map[string]any{
			"source_id": otherSource.String(), "filter": map[string]any{"types": []string{"*"}}, "subscription_id": otherSubID,
		})
		if status != http.StatusOK || empty.SampleSize != 0 || empty.MatchedCount != 0 || empty.Items == nil || len(empty.Items) != 0 {
			t.Fatalf("empty source preview = %d %+v (%s), want sample_size=0 matched_count=0 items=[]", status, empty, data)
		}
	}

	// Latest 50 source events in descending receive order, including unmatched events in the sample.
	orderStatus, orderResult, orderData := ghPreviewHTTP(t, base, admin, map[string]any{
		"source_id": orderSource.String(), "filter": map[string]any{"types": []string{"github.pull_request.*"}},
	})
	if orderStatus != http.StatusOK {
		t.Fatalf("ordered preview: status %d: %s", orderStatus, orderData)
	}
	if orderResult.SampleSize != 50 || orderResult.MatchedCount != 25 || len(orderResult.Items) != 50 {
		t.Fatalf("ordered preview sample_size=%d matched_count=%d items=%d, want 50/25/50", orderResult.SampleSize, orderResult.MatchedCount, len(orderResult.Items))
	}
	for pos, item := range orderResult.Items {
		i := 54 - pos
		if item.EventID != orderIDs[i] {
			t.Fatalf("ordered preview item %d event_id = %s, want order-%02d (%s)", pos, item.EventID, i, orderIDs[i])
		}
		wantType := "github.issue.opened"
		wantReasons := []string{"type"}
		wantMatched := false
		if i%2 == 1 {
			wantType = "github.pull_request.opened"
			wantReasons = []string{}
			wantMatched = true
		}
		if item.Type != wantType || item.Matched != wantMatched || item.Reasons == nil || !slices.Equal(item.Reasons, wantReasons) {
			t.Fatalf("ordered preview item %d (order-%02d) = %+v, want type=%s matched=%v reasons=%v", pos, i, item, wantType, wantMatched, wantReasons)
		}
	}

	// Permission isolation, validation and cross-source rejection caused no business-state writes.
	expectStatus("unauthenticated preview", "", previewBody(legacySource.String(), wildcardFilter), http.StatusUnauthorized)
	expectStatus("consumer key preview", currentKey, previewBody(legacySource.String(), wildcardFilter), http.StatusForbidden)
	expectStatus("key without subscription scopes", nonSubscriptionKey, previewBody(legacySource.String(), wildcardFilter), http.StatusForbidden)
	expectStatus("generic webhook source", admin, previewBody(genericSource.String(), wildcardFilter), http.StatusBadRequest)
	expectStatus("watcher source", admin, previewBody(watcherSource.String(), wildcardFilter), http.StatusBadRequest)
	expectStatus("malformed wildcard action", admin, previewBody(legacySource.String(), map[string]any{"types": []string{"github.pull_request.*.edited"}}), http.StatusBadRequest)
	expectStatus("malformed wildcard event", admin, previewBody(legacySource.String(), map[string]any{"types": []string{"github.*.opened"}}), http.StatusBadRequest)
	expectStatus("null types", admin, previewBody(legacySource.String(), map[string]any{"types": nil}), http.StatusBadRequest)
	expectStatus("invalid filter with upgrade", admin, map[string]any{
		"source_id": legacySource.String(), "subscription_id": legacySub.String(), "upgrade_scope": true,
		"filter": map[string]any{"types": []string{"github.pull_request.*.edited"}},
	}, http.StatusBadRequest)
	expectStatus("cross-source subscription A", admin, map[string]any{
		"source_id": legacySource.String(), "filter": wildcardFilter, "subscription_id": otherSubID,
	}, http.StatusNotFound)
	expectStatus("cross-source subscription B", admin, map[string]any{
		"source_id": otherSource.String(), "filter": wildcardFilter, "subscription_id": legacySub.String(),
	}, http.StatusNotFound)
	expectStatus("unknown subscription", admin, map[string]any{
		"source_id": legacySource.String(), "filter": wildcardFilter, "subscription_id": uuid.NewString(),
	}, http.StatusNotFound)
	expectStatus("unknown source", admin, previewBody(uuid.NewString(), wildcardFilter), http.StatusNotFound)

	subsAfter := ghSnapshotRows(t, inst.Pool(), subsQuery)
	deliveriesAfter := ghSnapshotRows(t, inst.Pool(), deliveriesQuery)
	eventsAfter := ghSnapshotRows(t, inst.Pool(), eventsQuery)
	if !slices.Equal(subsBefore, subsAfter) {
		t.Fatalf("preview mutated subscriptions:\nbefore=%v\nafter=%v", subsBefore, subsAfter)
	}
	if !slices.Equal(deliveriesBefore, deliveriesAfter) {
		t.Fatalf("preview mutated deliveries:\nbefore=%v\nafter=%v", deliveriesBefore, deliveriesAfter)
	}
	if !slices.Equal(eventsBefore, eventsAfter) {
		t.Fatalf("preview mutated events:\nbefore=%v\nafter=%v", eventsBefore, eventsAfter)
	}

	// Preview matches agree with deliveries actually claimed by each consumer.
	legacyClaimed := ghClaimedEventIDs(ghClaim(t, base, legacyConsumer.String(), legacyKey))
	currentClaimed := ghClaimedEventIDs(ghClaim(t, base, currentConsumer, currentKey))
	if !maps.Equal(legacyClaimed, ghPreviewMatchedIDs(gotLegacyStored)) {
		t.Fatalf("legacy claim = %v, preview matched = %v", legacyClaimed, ghPreviewMatchedIDs(gotLegacyStored))
	}
	if !maps.Equal(currentClaimed, ghPreviewMatchedIDs(gotCurrentSub)) {
		t.Fatalf("current claim = %v, preview matched = %v", currentClaimed, ghPreviewMatchedIDs(gotCurrentSub))
	}
	if !maps.Equal(ghPreviewMatchedIDs(gotLegacyUpgradedWildcard), currentClaimed) ||
		!maps.Equal(ghPreviewMatchedIDs(gotCurrentDefault), currentClaimed) {
		t.Fatalf("preview match sets disagree: upgraded=%v default=%v claim=%v",
			ghPreviewMatchedIDs(gotLegacyUpgradedWildcard), ghPreviewMatchedIDs(gotCurrentDefault), currentClaimed)
	}
}
