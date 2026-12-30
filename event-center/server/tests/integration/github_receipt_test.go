package integration

import (
	"bytes"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/store"
)

func grEventDetail(t *testing.T, eventID string) map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/events/"+eventID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("get event %s = %d %s, want 200", eventID, resp.StatusCode, data)
	}
	return decode(t, data)
}

func TestGitHubRawAdminAccess(t *testing.T) {
	suffix := giSuffix()
	repo := "acme/raw-access-" + suffix
	_, secret, hookPath := giCreateGitHubSource(t, "github-raw-access-"+suffix, repo)
	marker := "RAWONLY-AUTH-" + suffix
	body := giPRBody("edited", 70, "Raw auth", "2026-12-30T00:00:00Z", repo, marker)
	resp, data := giPostSigned(t, hookPath, secret, "pull_request", "gr-"+suffix, body)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("create raw auth event = %d %s, want 202", resp.StatusCode, data)
	}
	eventID := giEventID(t, data)

	// The all-scopes management key remains allowed.
	rawResp, rawBody := giGetRaw(t, eventID, adminToken)
	giAssertRaw(t, rawResp, rawBody, body)

	// A read-only management key with only events:read can read summaries but must not download raw bodies.
	roResp, roData := call(t, http.MethodPost, "/api/v1/keys", adminToken, map[string]any{
		"name": "raw-readonly-" + suffix, "scopes": []string{"events:read"},
	}, nil)
	if roResp.StatusCode != http.StatusCreated {
		t.Fatalf("create read-only key = %d %s, want 201", roResp.StatusCode, roData)
	}
	readOnlyKey := decode(t, roData)["key"].(string)
	summaryResp, summaryData := call(t, http.MethodGet, "/api/v1/events/"+eventID, readOnlyKey, nil, nil)
	if summaryResp.StatusCode != http.StatusOK {
		t.Fatalf("read-only key event summary = %d %s, want 200", summaryResp.StatusCode, summaryData)
	}
	deniedResp, deniedBody := giGetRaw(t, eventID, readOnlyKey)
	if deniedResp.StatusCode != http.StatusForbidden {
		t.Fatalf("read-only key GET raw = %d %s, want 403", deniedResp.StatusCode, deniedBody)
	}
	if bytes.Contains(deniedBody, []byte(marker)) {
		t.Fatalf("read-only key denial leaked raw body")
	}

	// A non-consumer key carrying every admin management scope is allowed.
	adminKeyResp, adminKeyData := call(t, http.MethodPost, "/api/v1/keys", adminToken, map[string]any{
		"name": "raw-admin-key-" + suffix, "scopes": auth.AdminManagementScopes,
	}, nil)
	if adminKeyResp.StatusCode != http.StatusCreated {
		t.Fatalf("create admin-scope key = %d %s, want 201", adminKeyResp.StatusCode, adminKeyData)
	}
	adminScopedKey := decode(t, adminKeyData)["key"].(string)
	allowedResp, allowedBody := giGetRaw(t, eventID, adminScopedKey)
	giAssertRaw(t, allowedResp, allowedBody, body)

	// A full administrator cookie session is allowed.
	st := store.New(testApp.Pool())
	hash, err := auth.HashPassword("Correct-Horse-Battery-Staple-99!")
	if err != nil {
		t.Fatalf("hash password: %v", err)
	}
	user, err := st.CreateAdminUser(t.Context(), "raw-admin-"+suffix, nil, hash)
	if err != nil {
		t.Fatalf("create admin user: %v", err)
	}
	sessionToken, tokenHash, err := auth.GenerateSessionToken()
	if err != nil {
		t.Fatalf("generate session token: %v", err)
	}
	if _, err := st.CreateAdminSession(t.Context(), user.ID, tokenHash, "full", "", "", time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("create admin session: %v", err)
	}
	cookieResp, cookieBody := call(t, http.MethodGet, "/api/v1/events/"+eventID+"/raw", "", nil, map[string]string{
		"Cookie": auth.SessionCookieName + "=" + sessionToken,
	})
	giAssertRaw(t, cookieResp, cookieBody, body)
}

func TestGitHubDuplicateCount(t *testing.T) {
	suffix := giSuffix()
	pool := testApp.Pool()
	repo := "acme/dup-count-" + suffix
	sourceID, secret, hookPath := giCreateGitHubSource(t, "github-dup-count-"+suffix, repo)
	marker := "RAWONLY-DUP-" + suffix
	body := giPRBody("edited", 80, "Duplicate count", "2026-12-30T01:00:00Z", repo, marker)
	delivery := "gd-" + suffix
	resp, data := giPostSigned(t, hookPath, secret, "pull_request", delivery, body)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("create duplicate-count event = %d %s, want 202", resp.StatusCode, data)
	}
	eventID := giEventID(t, data)

	ev := grEventDetail(t, eventID)
	if got, ok := ev["duplicate_count"]; !ok || got != float64(0) {
		t.Fatalf("new event duplicate_count = %v (present=%v), want 0; event=%v", got, ok, ev)
	}
	var expiryBefore time.Time
	if err := pool.QueryRow(t.Context(), `SELECT expires_at FROM github_raw_events WHERE event_id = $1::uuid`, eventID).Scan(&expiryBefore); err != nil {
		t.Fatalf("read raw expiry before duplicates: %v", err)
	}

	for i := 1; i <= 2; i++ {
		dupResp, dupData := giPostSigned(t, hookPath, secret, "pull_request", delivery, body)
		if dupResp.StatusCode != http.StatusOK || decode(t, dupData)["duplicate"] != true || decode(t, dupData)["event_id"] != eventID {
			t.Fatalf("duplicate %d response = %d %s, want 200 duplicate=true event_id=%s", i, dupResp.StatusCode, dupData, eventID)
		}
		ev = grEventDetail(t, eventID)
		if got := ev["duplicate_count"]; got != float64(i) {
			t.Fatalf("duplicate_count after %d duplicates = %v, want %d", i, got, i)
		}
	}
	var expiryAfter time.Time
	if err := pool.QueryRow(t.Context(), `SELECT expires_at FROM github_raw_events WHERE event_id = $1::uuid`, eventID).Scan(&expiryAfter); err != nil {
		t.Fatalf("read raw expiry after duplicates: %v", err)
	}
	if !expiryAfter.Equal(expiryBefore) {
		t.Fatalf("duplicate changed raw expiry %s -> %s", expiryBefore, expiryAfter)
	}
	rawResp, rawBody := giGetRaw(t, eventID, adminToken)
	giAssertRaw(t, rawResp, rawBody, body)

	listResp, listData := call(t, http.MethodGet, "/api/v1/events?source_id="+sourceID+"&limit=100", adminToken, nil, nil)
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("list events = %d %s, want 200", listResp.StatusCode, listData)
	}
	found := false
	for _, raw := range decode(t, listData)["items"].([]any) {
		item := raw.(map[string]any)
		if item["id"] == eventID {
			found = true
			if item["duplicate_count"] != float64(2) {
				t.Fatalf("list duplicate_count = %v, want 2", item["duplicate_count"])
			}
		}
	}
	if !found {
		t.Fatalf("event %s missing from list: %s", eventID, listData)
	}

	// A historical row created without duplicate tracking stays unknown, including after a duplicate arrival.
	legacyExt := "legacy-dup-" + suffix
	legacyPayload := fmt.Sprintf(`{"repository":%q,"actor":"alice"}`, repo)
	var legacyID string
	if err := pool.QueryRow(t.Context(),
		`INSERT INTO events (id, source_id, external_id, type, subject, payload, source_uri, occurred_at, received_at)
		 VALUES (gen_random_uuid(), $1::uuid, $2, 'github.pull_request.opened', 'pull/1', $3::jsonb, $4, now(), now())
		 RETURNING id::text`,
		sourceID, legacyExt, legacyPayload, "https://github.com/"+repo,
	).Scan(&legacyID); err != nil {
		t.Fatalf("insert legacy event row: %v", err)
	}
	legacy := grEventDetail(t, legacyID)
	if got, ok := legacy["duplicate_count"]; !ok || got != nil {
		t.Fatalf("historical event duplicate_count = %v (present=%v), want explicit unknown null; event=%v", got, ok, legacy)
	}
	legacyBody := giPRBody("opened", 1, "Legacy duplicate", "2020-01-01T00:00:00Z", repo, "RAWONLY-LEGACY-"+suffix)
	legacyDupResp, legacyDupData := giPostSigned(t, hookPath, secret, "pull_request", legacyExt, legacyBody)
	if legacyDupResp.StatusCode != http.StatusOK || decode(t, legacyDupData)["duplicate"] != true || decode(t, legacyDupData)["event_id"] != legacyID {
		t.Fatalf("legacy duplicate response = %d %s, want 200 duplicate=true event_id=%s", legacyDupResp.StatusCode, legacyDupData, legacyID)
	}
	legacy = grEventDetail(t, legacyID)
	if got, ok := legacy["duplicate_count"]; !ok || got != nil {
		t.Fatalf("historical duplicate_count after duplicate = %v (present=%v), want unknown null", got, ok)
	}
	if legacyRawResp, legacyRawBody := giGetRaw(t, legacyID, adminToken); legacyRawResp.StatusCode != http.StatusNotFound {
		t.Fatalf("legacy event raw after duplicate = %d %s, want 404 (duplicate must not create raw data)", legacyRawResp.StatusCode, legacyRawBody)
	}
}
