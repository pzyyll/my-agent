package integration

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/store"
)

func TestGitHubFilterPreviewByEventID(t *testing.T) {
	ctx := context.Background()
	dbName, adminPool := ghTempDB(t)
	ghMigrateTo(t, adminPool, 5)

	const repo = "acme/preview-event-id"
	const legacyFilterJSON = `{"types":["github.pull_request.opened","github.release.published"],"exclude_actors":["dependabot[bot]"]}`
	legacySource, _ := ghSeedGitHubWebhookSource(t, adminPool, "preview-event-legacy-source", repo, "whsec_preview_event_legacy")
	legacyConsumer := ghSeedConsumer(t, adminPool, "preview-event-legacy-consumer")
	legacySub := ghSeedSubscription(t, adminPool, legacyConsumer, legacySource, legacyFilterJSON)

	upgradePool := ghPoolWithBaseline(t, dbName, ghScopeLegacyV1)
	if err := ghGooseUpTo(upgradePool, 6); err != nil {
		t.Fatalf("upgrade preview event database with legacy_v1: %v", err)
	}

	inst, srv, admin := ghStartTempApp(t, dbName)
	base := srv.URL

	legacyFilter := map[string]any{
		"types":          []string{"github.pull_request.opened", "github.release.published"},
		"exclude_actors": []string{"dependabot[bot]"},
	}
	wildcardFilter := map[string]any{"types": []string{"github.pull_request.*"}, "exclude_actors": []string{"dependabot[bot]"}}

	legacySubView := ghGetSub(t, base, admin, legacySub.String())
	ghAssertScope(t, legacySubView, ghScopeLegacyV1, "preview event legacy subscription")

	otherSource := ghSeedSource(t, inst.Pool(), "preview-event-other-source", "webhook", "github", "acme/preview-event-other")
	otherEventID := ghSeedPreviewEventAt(t, inst.Pool(), otherSource, "other-open-alice", "github.pull_request.opened",
		time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), map[string]any{"actor": "alice", "raw_marker": "RAW_PREVIEW_SHOULD_NOT_LEAK"})
	otherConsumer := ghSeedConsumer(t, inst.Pool(), "preview-event-other-consumer")
	otherSub := ghSeedSubscription(t, inst.Pool(), otherConsumer, otherSource, `{"types":["*"]}`)

	// Historical events outside the latest-50 sample window.
	oldBase := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	seeded := map[string]uuid.UUID{}
	oldEvents := []struct {
		externalID string
		typeName   string
		actor      string
		draft      bool
	}{
		{"old-open-alice", "github.pull_request.opened", "alice", false},
		{"old-open-bot", "github.pull_request.opened", "dependabot[bot]", false},
		{"old-edit-alice", "github.pull_request.edited", "alice", false},
		{"old-draft-release", "github.release.published", "alice", true},
		{"old-push-bot", "github.push", "dependabot[bot]", false},
	}
	for i, ev := range oldEvents {
		seeded[ev.externalID] = ghSeedPreviewEventAt(t, inst.Pool(), legacySource, ev.externalID, ev.typeName,
			oldBase.Add(time.Duration(i)*time.Minute),
			map[string]any{"actor": ev.actor, "draft": ev.draft, "repository": repo, "raw_marker": "RAW_PREVIEW_SHOULD_NOT_LEAK"})
	}
	for i := 0; i < 55; i++ {
		ghSeedPreviewEventAt(t, inst.Pool(), legacySource, fmt.Sprintf("recent-%02d", i), "github.issue.opened",
			oldBase.Add(time.Hour+time.Duration(i)*time.Minute), map[string]any{"actor": "alice", "repository": repo})
	}
	info := ghEventsByID(t, base, admin, legacySource.String())

	genericSource := ghSeedSource(t, inst.Pool(), "preview-event-generic-source", "webhook", "generic", "")
	consumerKey := ghIssueKey(t, base, admin, legacyConsumer.String())
	subscriptionKey, _, err := auth.CreateKey(ctx, store.New(inst.Pool()), "preview-event-subscription-manager", []string{"subscriptions:read", "subscriptions:write"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	nonSubscriptionKey, _, err := auth.CreateKey(ctx, store.New(inst.Pool()), "preview-event-no-subscription-scope", []string{"events:read", "sources:read", "deliveries:consume"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	subsQuery := `SELECT id::text || '|' || consumer_id::text || '|' || source_id::text || '|' || enabled::text || '|' || filter::text || '|' || scope_mode || '|' || updated_at::text FROM subscriptions ORDER BY id`
	deliveriesQuery := `SELECT id::text || '|' || subscription_id::text || '|' || event_id::text || '|' || status || '|' || attempt_count::text || '|' || coalesce(lease_token,'') || '|' || coalesce(lease_expires_at::text,'') || '|' || coalesce(acked_at::text,'') || '|' || coalesce(last_error,'') || '|' || updated_at::text FROM deliveries ORDER BY id`
	eventsQuery := `SELECT id::text || '|' || external_id || '|' || type || '|' || payload::text || '|' || received_at::text FROM events ORDER BY id`
	subsBefore := ghSnapshotRows(t, inst.Pool(), subsQuery)
	deliveriesBefore := ghSnapshotRows(t, inst.Pool(), deliveriesQuery)
	eventsBefore := ghSnapshotRows(t, inst.Pool(), eventsQuery)

	// Without event_id the preview still samples only the latest 50 events, so the old events are absent.
	{
		status, recent, data := ghPreviewHTTP(t, base, admin, map[string]any{
			"source_id": legacySource.String(), "filter": wildcardFilter,
		})
		if status != http.StatusOK {
			t.Fatalf("default preview: status %d: %s", status, data)
		}
		if recent.SampleSize != 50 || len(recent.Items) != 50 || recent.MatchedCount != 0 {
			t.Fatalf("default preview sample_size=%d items=%d matched_count=%d, want 50/50/0", recent.SampleSize, len(recent.Items), recent.MatchedCount)
		}
		oldIDs := map[uuid.UUID]bool{}
		for _, id := range seeded {
			oldIDs[id] = true
		}
		for _, item := range recent.Items {
			ev, ok := info[item.EventID]
			if !ok {
				t.Fatalf("default preview returned unknown event_id %q", item.EventID)
			}
			if oldIDs[uuid.MustParse(item.EventID)] {
				t.Fatalf("default preview included historical event %q outside the latest 50", ev.ExternalID)
			}
		}
	}

	emptyReasons := []string{}
	previewBody := func(filter map[string]any, eventID uuid.UUID, subscriptionID *uuid.UUID, upgrade bool) map[string]any {
		body := map[string]any{
			"source_id": legacySource.String(),
			"filter":    filter,
			"event_id":  eventID.String(),
		}
		if subscriptionID != nil {
			body["subscription_id"] = subscriptionID.String()
		}
		if upgrade {
			body["upgrade_scope"] = true
		}
		return body
	}
	expectSingle := func(label, token string, body map[string]any, wantID uuid.UUID, wantType string, wantMatched bool, wantReasons []string) {
		t.Helper()
		status, got, data := ghPreviewHTTP(t, base, token, body)
		if status != http.StatusOK {
			t.Fatalf("%s: status %d, want 200: %s", label, status, data)
		}
		if bytes.Contains(data, []byte("RAW_PREVIEW_SHOULD_NOT_LEAK")) || bytes.Contains(data, []byte("raw_marker")) {
			t.Fatalf("%s leaked raw event payload: %s", label, data)
		}
		if got.SampleSize != 1 || len(got.Items) != 1 {
			t.Fatalf("%s: sample_size=%d items=%d, want single event sample", label, got.SampleSize, len(got.Items))
		}
		item := got.Items[0]
		if item.Reasons == nil {
			t.Fatalf("%s: reasons is null/missing, want array", label)
		}
		if item.EventID != wantID.String() || item.Type != wantType || item.Matched != wantMatched || !slices.Equal(item.Reasons, wantReasons) {
			t.Fatalf("%s: item = %+v, want event_id=%s type=%s matched=%v reasons=%v", label, item, wantID, wantType, wantMatched, wantReasons)
		}
		wantCount := 0
		if wantMatched {
			wantCount = 1
		}
		if got.MatchedCount != wantCount {
			t.Fatalf("%s: matched_count=%d, want %d", label, got.MatchedCount, wantCount)
		}
	}

	legacySubID := legacySub
	// event_id selects one historical event outside the latest-50 window; other rules stay the same.
	expectSingle("current wildcard old opened", admin,
		previewBody(wildcardFilter, seeded["old-open-alice"], nil, false),
		seeded["old-open-alice"], "github.pull_request.opened", true, emptyReasons)
	expectSingle("current wildcard old bot opened", admin,
		previewBody(wildcardFilter, seeded["old-open-bot"], nil, false),
		seeded["old-open-bot"], "github.pull_request.opened", false, []string{"actor"})
	expectSingle("legacy stored exact old edited", admin,
		previewBody(legacyFilter, seeded["old-edit-alice"], &legacySubID, false),
		seeded["old-edit-alice"], "github.pull_request.edited", false, []string{"legacy_scope", "type"})
	expectSingle("legacy upgraded exact old edited", admin,
		previewBody(legacyFilter, seeded["old-edit-alice"], &legacySubID, true),
		seeded["old-edit-alice"], "github.pull_request.edited", false, []string{"type"})
	expectSingle("legacy stored draft release", admin,
		previewBody(legacyFilter, seeded["old-draft-release"], &legacySubID, false),
		seeded["old-draft-release"], "github.release.published", false, []string{"legacy_scope"})
	expectSingle("legacy upgraded draft release", admin,
		previewBody(legacyFilter, seeded["old-draft-release"], &legacySubID, true),
		seeded["old-draft-release"], "github.release.published", true, emptyReasons)
	expectSingle("legacy wildcard unbumped edit", admin,
		previewBody(wildcardFilter, seeded["old-edit-alice"], &legacySubID, false),
		seeded["old-edit-alice"], "github.pull_request.edited", false, []string{"legacy_scope", "type"})
	expectSingle("legacy wildcard unbumped excluded bot", admin,
		previewBody(wildcardFilter, seeded["old-open-bot"], &legacySubID, false),
		seeded["old-open-bot"], "github.pull_request.opened", false, []string{"type", "actor"})
	expectSingle("legacy wildcard upgraded opened", admin,
		previewBody(wildcardFilter, seeded["old-open-alice"], &legacySubID, true),
		seeded["old-open-alice"], "github.pull_request.opened", true, emptyReasons)
	expectSingle("legacy wildcard upgraded excluded bot", admin,
		previewBody(wildcardFilter, seeded["old-open-bot"], &legacySubID, true),
		seeded["old-open-bot"], "github.pull_request.opened", false, []string{"actor"})
	expectSingle("all exclusion reasons", admin,
		previewBody(legacyFilter, seeded["old-push-bot"], &legacySubID, false),
		seeded["old-push-bot"], "github.push", false, []string{"legacy_scope", "type", "actor"})
	expectSingle("subscription-scoped key single event", subscriptionKey,
		previewBody(wildcardFilter, seeded["old-open-alice"], nil, false),
		seeded["old-open-alice"], "github.pull_request.opened", true, emptyReasons)

	expectStatus := func(label, token string, body map[string]any, want int) {
		t.Helper()
		status, _, data := ghPreviewHTTP(t, base, token, body)
		if status != want {
			t.Fatalf("%s: status %d, want %d: %s", label, status, want, data)
		}
	}

	// event_id not found or owned by another source is 404.
	expectStatus("cross-source event", admin,
		previewBody(wildcardFilter, otherEventID, nil, false), http.StatusNotFound)
	expectStatus("event under other source", admin, map[string]any{
		"source_id": otherSource.String(), "filter": wildcardFilter, "event_id": seeded["old-open-alice"].String(),
	}, http.StatusNotFound)
	expectStatus("unknown event", admin,
		previewBody(wildcardFilter, uuid.New(), nil, false), http.StatusNotFound)
	expectStatus("cross-source subscription with event_id", admin,
		previewBody(wildcardFilter, seeded["old-open-alice"], &otherSub, false), http.StatusNotFound)
	expectStatus("unknown subscription with event_id", admin,
		previewBody(wildcardFilter, seeded["old-open-alice"], ptrUUID(uuid.New()), false), http.StatusNotFound)

	// Source, filter and permission rules are unchanged when event_id is present.
	expectStatus("generic source with event_id", admin, map[string]any{
		"source_id": genericSource.String(), "filter": wildcardFilter, "event_id": seeded["old-open-alice"].String(),
	}, http.StatusBadRequest)
	expectStatus("malformed filter with event_id", admin, map[string]any{
		"source_id": legacySource.String(), "filter": map[string]any{"types": []string{"github.pull_request.*.edited"}},
		"event_id": seeded["old-open-alice"].String(),
	}, http.StatusBadRequest)
	expectStatus("unauthenticated event_id preview", "",
		previewBody(wildcardFilter, seeded["old-open-alice"], nil, false), http.StatusUnauthorized)
	expectStatus("consumer key event_id preview", consumerKey,
		previewBody(wildcardFilter, seeded["old-open-alice"], nil, false), http.StatusForbidden)
	expectStatus("key without subscription scopes event_id preview", nonSubscriptionKey,
		previewBody(wildcardFilter, seeded["old-open-alice"], nil, false), http.StatusForbidden)

	ghAssertScope(t, ghGetSub(t, base, admin, legacySub.String()), ghScopeLegacyV1, "preview event subscription after previews")

	subsAfter := ghSnapshotRows(t, inst.Pool(), subsQuery)
	deliveriesAfter := ghSnapshotRows(t, inst.Pool(), deliveriesQuery)
	eventsAfter := ghSnapshotRows(t, inst.Pool(), eventsQuery)
	if !slices.Equal(subsBefore, subsAfter) {
		t.Fatalf("preview with event_id mutated subscriptions:\nbefore=%v\nafter=%v", subsBefore, subsAfter)
	}
	if !slices.Equal(deliveriesBefore, deliveriesAfter) {
		t.Fatalf("preview with event_id mutated deliveries:\nbefore=%v\nafter=%v", deliveriesBefore, deliveriesAfter)
	}
	if !slices.Equal(eventsBefore, eventsAfter) {
		t.Fatalf("preview with event_id mutated events:\nbefore=%v\nafter=%v", eventsBefore, eventsAfter)
	}
	if len(deliveriesAfter) != 0 {
		t.Fatalf("preview with event_id created deliveries: %v", deliveriesAfter)
	}
}

func ptrUUID(id uuid.UUID) *uuid.UUID { return &id }
