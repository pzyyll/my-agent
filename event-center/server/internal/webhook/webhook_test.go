package webhook

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestNormalizeGitHubPullRequestUpdateActions(t *testing.T) {
	cases := []struct {
		action    string
		title     string
		updatedAt string
		wantType  string
	}{
		{
			action:    "synchronize",
			title:     "chore(main): release 0.10.0",
			updatedAt: "2026-12-30T20:10:16Z",
			wantType:  "github.pull_request.synchronize",
		},
		{
			action:    "edited",
			title:     "chore(main): release 0.10.1",
			updatedAt: "2026-12-30T20:12:43Z",
			wantType:  "github.pull_request.edited",
		},
	}
	for _, tc := range cases {
		t.Run(tc.action, func(t *testing.T) {
			body := []byte(`{
				"action":"` + tc.action + `",
				"number":13,
				"pull_request":{
					"number":13,
					"title":"` + tc.title + `",
					"html_url":"https://github.com/pzyyll/langnext-app/pull/13",
					"created_at":"2026-12-28T17:31:06Z",
					"updated_at":"` + tc.updatedAt + `"
				},
				"repository":{"full_name":"pzyyll/langnext-app","html_url":"https://github.com/pzyyll/langnext-app"},
				"sender":{"login":"pzyyll"}
			}`)
			got, err := NormalizeGitHub("pull_request", body)
			if err != nil {
				t.Fatalf("NormalizeGitHub: %v", err)
			}
			if got.Type != tc.wantType {
				t.Fatalf("Type = %q, want %q", got.Type, tc.wantType)
			}
			if got.Subject != "pull/13" {
				t.Errorf("Subject = %q, want %q", got.Subject, "pull/13")
			}
			wantTime, _ := time.Parse(time.RFC3339, tc.updatedAt)
			if !got.OccurredAt.Equal(wantTime) {
				t.Errorf("OccurredAt = %s, want %s", got.OccurredAt, wantTime)
			}
			if got.SourceURI != "https://github.com/pzyyll/langnext-app" {
				t.Errorf("SourceURI = %q", got.SourceURI)
			}
			if got.Actor != "pzyyll" {
				t.Errorf("Actor = %q, want %q", got.Actor, "pzyyll")
			}
			wantPayload := map[string]any{
				"repository": "pzyyll/langnext-app",
				"number":     int64(13),
				"title":      tc.title,
				"actor":      "pzyyll",
				"url":        "https://github.com/pzyyll/langnext-app/pull/13",
				"action":     tc.action,
			}
			if len(got.Payload) != len(wantPayload) {
				t.Errorf("Payload = %#v, want %#v", got.Payload, wantPayload)
			}
			for key, want := range wantPayload {
				if got.Payload[key] != want {
					t.Errorf("Payload[%q] = %#v, want %#v", key, got.Payload[key], want)
				}
			}
		})
	}
}

func TestNormalizeGitHubPullRequestOpenedUsesCreatedAt(t *testing.T) {
	body := []byte(`{
		"action":"opened",
		"number":13,
		"pull_request":{
			"number":13,
			"title":"chore(main): release 0.10.0",
			"html_url":"https://github.com/pzyyll/langnext-app/pull/13",
			"created_at":"2026-12-28T17:31:06Z",
			"updated_at":"2026-12-30T20:10:16Z"
		},
		"repository":{"full_name":"pzyyll/langnext-app","html_url":"https://github.com/pzyyll/langnext-app"},
		"sender":{"login":"pzyyll"}
	}`)
	got, err := NormalizeGitHub("pull_request", body)
	if err != nil {
		t.Fatalf("NormalizeGitHub: %v", err)
	}
	if got.Type != "github.pull_request.opened" {
		t.Fatalf("Type = %q, want github.pull_request.opened", got.Type)
	}
	wantTime, _ := time.Parse(time.RFC3339, "2026-12-28T17:31:06Z")
	if !got.OccurredAt.Equal(wantTime) {
		t.Errorf("OccurredAt = %s, want %s", got.OccurredAt, wantTime)
	}
}

func TestGitHubDynamicTypes(t *testing.T) {
	t.Run("unknown pull_request action keeps pull request summary and update time", func(t *testing.T) {
		body := []byte(`{
			"action":"auto_merge_enabled",
			"number":13,
			"pull_request":{
				"number":13,
				"title":"Dynamic actions",
				"html_url":"https://github.com/acme/widgets/pull/13",
				"created_at":"2026-12-28T17:31:06Z",
				"updated_at":"2026-12-30T20:10:16Z"
			},
			"repository":{"full_name":"acme/widgets","html_url":"https://github.com/acme/widgets"},
			"sender":{"login":"alice"}
		}`)
		got, err := NormalizeGitHub("pull_request", body)
		if err != nil {
			t.Fatalf("NormalizeGitHub: %v", err)
		}
		if got.Type != "github.pull_request.auto_merge_enabled" {
			t.Fatalf("Type = %q, want github.pull_request.auto_merge_enabled", got.Type)
		}
		if got.Subject != "pull/13" {
			t.Errorf("Subject = %q, want pull/13", got.Subject)
		}
		wantTime, _ := time.Parse(time.RFC3339, "2026-12-30T20:10:16Z")
		if !got.OccurredAt.Equal(wantTime) {
			t.Errorf("OccurredAt = %s, want %s", got.OccurredAt, wantTime)
		}
		if got.SourceURI != "https://github.com/acme/widgets" || got.Actor != "alice" {
			t.Errorf("SourceURI/Actor = %q/%q", got.SourceURI, got.Actor)
		}
		wantPayload := map[string]any{
			"repository": "acme/widgets",
			"number":     int64(13),
			"title":      "Dynamic actions",
			"actor":      "alice",
			"url":        "https://github.com/acme/widgets/pull/13",
			"action":     "auto_merge_enabled",
		}
		if !reflect.DeepEqual(got.Payload, wantPayload) {
			t.Errorf("Payload = %#v, want %#v", got.Payload, wantPayload)
		}
	})

	t.Run("issues map to issue for known and unknown actions", func(t *testing.T) {
		for _, action := range []string{"opened", "closed", "future_action_2"} {
			t.Run(action, func(t *testing.T) {
				body := []byte(`{
					"action":"` + action + `",
					"issue":{
						"id":9001,
						"number":7,
						"title":"Fix bug",
						"html_url":"https://github.com/acme/widgets/issues/7",
						"created_at":"2026-01-01T00:00:00Z",
						"updated_at":"2026-01-03T04:05:06Z"
					},
					"repository":{"full_name":"acme/widgets","html_url":"https://github.com/acme/widgets"},
					"sender":{"login":"bob"}
				}`)
				got, err := NormalizeGitHub("issues", body)
				if err != nil {
					t.Fatalf("NormalizeGitHub: %v", err)
				}
				if got.Type != "github.issue."+action {
					t.Errorf("Type = %q, want github.issue.%s", got.Type, action)
				}
				if got.Subject != "issue/7" {
					t.Errorf("Subject = %q, want issue/7", got.Subject)
				}
				wantTime, _ := time.Parse(time.RFC3339, "2026-01-01T00:00:00Z")
				if !got.OccurredAt.Equal(wantTime) {
					t.Errorf("OccurredAt = %s, want %s", got.OccurredAt, wantTime)
				}
				wantPayload := map[string]any{
					"repository": "acme/widgets",
					"number":     int64(7),
					"title":      "Fix bug",
					"actor":      "bob",
					"url":        "https://github.com/acme/widgets/issues/7",
					"action":     action,
					"issue_id":   int64(9001),
				}
				if !reflect.DeepEqual(got.Payload, wantPayload) {
					t.Errorf("Payload = %#v, want %#v", got.Payload, wantPayload)
				}
			})
		}
	})

	t.Run("new categories use minimal generic summary and receive time", func(t *testing.T) {
		tests := []struct {
			event      string
			action     string
			wantType   string
			wantAction any
		}{
			{"pull_request_review", "submitted", "github.pull_request_review.submitted", "submitted"},
			{"custom_event_2", "future_action_2", "github.custom_event_2.future_action_2", "future_action_2"},
		}
		for _, tc := range tests {
			t.Run(tc.event, func(t *testing.T) {
				body := []byte(`{
					"action":"` + tc.action + `",
					"repository":{"full_name":"acme/widgets","html_url":"https://github.com/acme/widgets"},
					"sender":{"login":"alice"}
				}`)
				before := time.Now().UTC()
				got, err := NormalizeGitHub(tc.event, body)
				after := time.Now().UTC()
				if err != nil {
					t.Fatalf("NormalizeGitHub: %v", err)
				}
				if got.Type != tc.wantType {
					t.Fatalf("Type = %q, want %q", got.Type, tc.wantType)
				}
				if got.Subject != "" {
					t.Errorf("Subject = %q, want empty", got.Subject)
				}
				if got.OccurredAt.Before(before) || got.OccurredAt.After(after) {
					t.Errorf("OccurredAt = %s, want receive time between %s and %s", got.OccurredAt, before, after)
				}
				wantPayload := map[string]any{"repository": "acme/widgets", "actor": "alice", "action": tc.wantAction}
				if !reflect.DeepEqual(got.Payload, wantPayload) {
					t.Errorf("Payload = %#v, want %#v", got.Payload, wantPayload)
				}
			})
		}
		t.Run("workflow_run completed preserves failure conclusion and run identity", func(t *testing.T) {
			body := []byte(`{"action":"completed","workflow_run":{"id":52944471259,"name":"Release","run_number":176,"run_attempt":1,"event":"push","status":"completed","conclusion":"failure","html_url":"https://github.com/balaenis/pi-x-ide/actions/runs/52944471259","head_branch":"main","head_sha":"acc1415dfefca36cc5e233cc79b75eae61ebe094","path":".github/workflows/release.yml","display_title":"Merge pull request #66","updated_at":"2026-12-31T10:07:35Z","workflow_id":292381131},"repository":{"full_name":"balaenis/pi-x-ide"},"sender":{"login":"pzyyll"}}`)
			got, err := NormalizeGitHub("workflow_run", body)
			if err != nil { t.Fatal(err) }
			if got.Type != "github.workflow_run.completed" || got.Subject != "workflow-run/176" || got.Payload["conclusion"] != "failure" || got.Payload["workflow_name"] != "Release" || got.Payload["run_id"] != int64(52944471259) || got.Payload["head_sha"] != "acc1415dfefca36cc5e233cc79b75eae61ebe094" || got.Payload["html_url"] != "https://github.com/balaenis/pi-x-ide/actions/runs/52944471259" { t.Fatalf("%#v", got) }
		})

	})

	t.Run("events without action derive two-segment type and generic summary", func(t *testing.T) {
		tests := []struct {
			event    string
			wantType string
		}{
			{"push", "github.push"},
			{"custom_event", "github.custom_event"},
		}
		for _, tc := range tests {
			t.Run(tc.event, func(t *testing.T) {
				body := []byte(`{"repository":{"full_name":"acme/widgets"},"sender":{"login":"alice"},"ref":"refs/heads/main"}`)
				before := time.Now().UTC()
				got, err := NormalizeGitHub(tc.event, body)
				after := time.Now().UTC()
				if err != nil {
					t.Fatalf("NormalizeGitHub: %v", err)
				}
				if got.Type != tc.wantType {
					t.Fatalf("Type = %q, want %q", got.Type, tc.wantType)
				}
				if got.Subject != "" {
					t.Errorf("Subject = %q, want empty", got.Subject)
				}
				if got.OccurredAt.Before(before) || got.OccurredAt.After(after) {
					t.Errorf("OccurredAt = %s, want receive time between %s and %s", got.OccurredAt, before, after)
				}
				wantPayload := map[string]any{"repository": "acme/widgets", "actor": "alice"}
				if !reflect.DeepEqual(got.Payload, wantPayload) {
					t.Errorf("Payload = %#v, want %#v", got.Payload, wantPayload)
				}
			})
		}
	})

	t.Run("all release summaries carry draft bool", func(t *testing.T) {
		tests := []struct {
			name       string
			action     string
			draftField string
			wantType   string
			wantDraft  bool
		}{
			{"published draft", "published", `"draft":true,`, "github.release.published", true},
			{"edited draft", "edited", `"draft":true,`, "github.release.edited", true},
			{"published stable", "published", `"draft":false,`, "github.release.published", false},
			{"unknown release action", "future_action_2", `"draft":true,`, "github.release.future_action_2", true},
			{"missing draft defaults false", "published", ``, "github.release.published", false},
			{"non-boolean draft defaults false", "edited", `"draft":"true",`, "github.release.edited", false},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				body := []byte(`{
					"action":"` + tc.action + `",
					"release":{
						"tag_name":"v1.0.0",
						"name":"First release",
						"html_url":"https://github.com/acme/widgets/releases/tag/v1.0.0",
						"prerelease":false,
						` + tc.draftField + `
						"created_at":"2026-01-02T00:00:00Z",
						"updated_at":"2026-01-03T00:00:00Z"
					},
					"repository":{"full_name":"acme/widgets","html_url":"https://github.com/acme/widgets"},
					"sender":{"login":"alice"}
				}`)
				got, err := NormalizeGitHub("release", body)
				if err != nil {
					t.Fatalf("NormalizeGitHub: %v", err)
				}
				if got.Type != tc.wantType {
					t.Fatalf("Type = %q, want %q", got.Type, tc.wantType)
				}
				if got.Payload["action"] != tc.action {
					t.Errorf("action = %#v, want original %q", got.Payload["action"], tc.action)
				}
				if got.Subject != "v1.0.0" {
					t.Errorf("Subject = %q, want v1.0.0", got.Subject)
				}
				wantTime, _ := time.Parse(time.RFC3339, "2026-01-02T00:00:00Z")
				if !got.OccurredAt.Equal(wantTime) {
					t.Errorf("OccurredAt = %s, want %s", got.OccurredAt, wantTime)
				}
				wantPayload := map[string]any{
					"repository": "acme/widgets",
					"tag":        "v1.0.0",
					"name":       "First release",
					"url":        "https://github.com/acme/widgets/releases/tag/v1.0.0",
					"prerelease": false,
					"draft":      tc.wantDraft,
					"action":     tc.action,
					"actor":      "alice",
				}
				if !reflect.DeepEqual(got.Payload, wantPayload) {
					t.Errorf("Payload = %#v, want %#v", got.Payload, wantPayload)
				}
			})
		}
	})

	t.Run("missing optional enrichment falls back to generic fields and receive time", func(t *testing.T) {
		before := time.Now().UTC()
		issue, err := NormalizeGitHub("issues", []byte(`{"action":"opened","repository":{"full_name":"acme/widgets"},"sender":{"login":"alice"}}`))
		if err != nil {
			t.Fatalf("NormalizeGitHub(issues): %v", err)
		}
		if issue.Type != "github.issue.opened" || issue.Subject != "" {
			t.Errorf("issue Type/Subject = %q/%q", issue.Type, issue.Subject)
		}
		wantIssuePayload := map[string]any{"repository": "acme/widgets", "actor": "alice", "action": "opened"}
		if !reflect.DeepEqual(issue.Payload, wantIssuePayload) {
			t.Errorf("issue Payload = %#v, want %#v", issue.Payload, wantIssuePayload)
		}
		if issue.OccurredAt.Before(before) {
			t.Errorf("issue OccurredAt = %s, want current receive time", issue.OccurredAt)
		}

		release, err := NormalizeGitHub("release", []byte(`{"action":"published","repository":{"full_name":"acme/widgets"},"sender":{"login":"alice"}}`))
		if err != nil {
			t.Fatalf("NormalizeGitHub(release): %v", err)
		}
		if release.Type != "github.release.published" || release.Subject != "" {
			t.Errorf("release Type/Subject = %q/%q", release.Type, release.Subject)
		}
		wantReleasePayload := map[string]any{"repository": "acme/widgets", "actor": "alice", "action": "published", "draft": false}
		if !reflect.DeepEqual(release.Payload, wantReleasePayload) {
			t.Errorf("release Payload = %#v, want %#v", release.Payload, wantReleasePayload)
		}
		if release.OccurredAt.Before(before) {
			t.Errorf("release OccurredAt = %s, want current receive time", release.OccurredAt)
		}
	})

	t.Run("release rich summary without action keeps legacy fields without misleading action", func(t *testing.T) {
		body := []byte(`{
			"release":{
				"tag_name":"v1.0.0",
				"name":"First release",
				"html_url":"https://github.com/acme/widgets/releases/tag/v1.0.0",
				"prerelease":false,
				"draft":false,
				"created_at":"2026-01-02T00:00:00Z"
			},
			"repository":{"full_name":"acme/widgets","html_url":"https://github.com/acme/widgets"},
			"sender":{"login":"alice"}
		}`)
		got, err := NormalizeGitHub("release", body)
		if err != nil {
			t.Fatalf("NormalizeGitHub: %v", err)
		}
		if got.Type != "github.release" {
			t.Fatalf("Type = %q, want github.release", got.Type)
		}
		if got.Subject != "v1.0.0" {
			t.Errorf("Subject = %q, want v1.0.0", got.Subject)
		}
		wantPayload := map[string]any{
			"repository": "acme/widgets",
			"tag":        "v1.0.0",
			"name":       "First release",
			"url":        "https://github.com/acme/widgets/releases/tag/v1.0.0",
			"prerelease": false,
			"draft":      false,
			"actor":      "alice",
		}
		if !reflect.DeepEqual(got.Payload, wantPayload) {
			t.Errorf("Payload = %#v, want %#v", got.Payload, wantPayload)
		}
		if _, exists := got.Payload["action"]; exists {
			t.Errorf("release payload has misleading action field without an action: %#v", got.Payload)
		}
	})

	t.Run("enriched issue and pull_request summaries omit action when action is absent", func(t *testing.T) {
		issue, err := NormalizeGitHub("issues", []byte(`{
			"issue":{"id":9001,"number":7,"title":"Fix bug","html_url":"https://github.com/acme/widgets/issues/7","created_at":"2026-01-01T00:00:00Z"},
			"repository":{"full_name":"acme/widgets","html_url":"https://github.com/acme/widgets"},
			"sender":{"login":"bob"}
		}`))
		if err != nil {
			t.Fatalf("NormalizeGitHub(issues): %v", err)
		}
		if issue.Type != "github.issue" {
			t.Fatalf("issue Type = %q, want github.issue", issue.Type)
		}
		wantIssue := map[string]any{
			"repository": "acme/widgets",
			"number":     int64(7),
			"title":      "Fix bug",
			"actor":      "bob",
			"url":        "https://github.com/acme/widgets/issues/7",
			"issue_id":   int64(9001),
		}
		if !reflect.DeepEqual(issue.Payload, wantIssue) {
			t.Errorf("issue Payload = %#v, want %#v", issue.Payload, wantIssue)
		}
		if _, exists := issue.Payload["action"]; exists {
			t.Errorf("issue payload has misleading action field without an action: %#v", issue.Payload)
		}

		pr, err := NormalizeGitHub("pull_request", []byte(`{
			"pull_request":{"number":13,"title":"PR","html_url":"https://github.com/acme/widgets/pull/13","updated_at":"2026-01-02T00:00:00Z"},
			"repository":{"full_name":"acme/widgets","html_url":"https://github.com/acme/widgets"},
			"sender":{"login":"alice"}
		}`))
		if err != nil {
			t.Fatalf("NormalizeGitHub(pull_request): %v", err)
		}
		if pr.Type != "github.pull_request" {
			t.Fatalf("pull_request Type = %q, want github.pull_request", pr.Type)
		}
		wantPR := map[string]any{
			"repository": "acme/widgets",
			"number":     int64(13),
			"title":      "PR",
			"actor":      "alice",
			"url":        "https://github.com/acme/widgets/pull/13",
		}
		if !reflect.DeepEqual(pr.Payload, wantPR) {
			t.Errorf("pull_request Payload = %#v, want %#v", pr.Payload, wantPR)
		}
		if _, exists := pr.Payload["action"]; exists {
			t.Errorf("pull_request payload has misleading action field without an action: %#v", pr.Payload)
		}
	})

	t.Run("invalid action errors do not echo raw values", func(t *testing.T) {
		rawAction := "INVALID-RAW-ACTION-9f3c"
		body := []byte(`{"action":"` + rawAction + `","repository":{"full_name":"acme/widgets"}}`)
		_, err := NormalizeGitHub("pull_request", body)
		if err == nil {
			t.Fatal("NormalizeGitHub returned nil error for invalid action")
		}
		if strings.Contains(err.Error(), rawAction) || strings.Contains(err.Error(), "INVALID-RAW") {
			t.Errorf("error = %q, must not echo raw invalid action value", err)
		}
		rawEvent := "INVALID-RAW-EVENT-9f3c"
		_, err = NormalizeGitHub(rawEvent, []byte(`{"action":"opened"}`))
		if err == nil {
			t.Fatal("NormalizeGitHub returned nil error for invalid event")
		}
		if strings.Contains(err.Error(), rawEvent) || strings.Contains(err.Error(), "INVALID-RAW") {
			t.Errorf("error = %q, must not echo raw invalid event value", err)
		}
	})

	t.Run("ping returns the connection sentinel", func(t *testing.T) {
		got, err := NormalizeGitHub("ping", []byte(`{"zen":"Keep it logically awesome.","hook_id":1}`))
		if !errors.Is(err, Ping) {
			t.Fatalf("err = %v, want Ping", err)
		}
		if got.Type != "" || got.Payload != nil || !got.OccurredAt.IsZero() {
			t.Errorf("NormalizeGitHub(ping) = %#v, want zero Normalized", got)
		}
	})

	t.Run("rejects invalid event and action segment syntax", func(t *testing.T) {
		tests := []struct {
			name  string
			event string
			body  string
		}{
			{"uppercase event", "Pull_Request", `{"action":"opened"}`},
			{"hyphen event", "pull-request", `{"action":"opened"}`},
			{"dot event", "pull.request", `{"action":"opened"}`},
			{"slash event", "pull/request", `{"action":"opened"}`},
			{"space event", "pull request", `{"action":"opened"}`},
			{"empty event", "", `{"action":"opened"}`},
			{"uppercase action", "pull_request", `{"action":"Auto_Merge"}`},
			{"hyphen action", "pull_request", `{"action":"auto-merge"}`},
			{"dot action", "pull_request", `{"action":"a.b"}`},
			{"slash action", "pull_request", `{"action":"a/b"}`},
			{"space action", "pull_request", `{"action":"bad action"}`},
			{"empty action", "pull_request", `{"action":""}`},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				got, err := NormalizeGitHub(tc.event, []byte(tc.body))
				if err == nil {
					t.Fatalf("NormalizeGitHub(%q, %s) = %#v, want error", tc.event, tc.body, got)
				}
				if errors.Is(err, Ping) {
					t.Fatalf("err = Ping, want validation error")
				}
				if got.Type != "" {
					t.Errorf("Type = %q on error, want empty", got.Type)
				}
			})
		}
	})

	t.Run("rejects payload and action type errors", func(t *testing.T) {
		tests := []struct {
			name string
			body string
		}{
			{"null body", `null`},
			{"array body", `[]`},
			{"string body", `"text"`},
			{"number body", `42`},
			{"boolean body", `true`},
			{"malformed JSON", `{"action":`},
			{"numeric action", `{"action":42}`},
			{"boolean action", `{"action":true}`},
			{"array action", `{"action":[]}`},
			{"object action", `{"action":{}}`},
			{"null action", `{"action":null}`},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				got, err := NormalizeGitHub("pull_request", []byte(tc.body))
				if err == nil {
					t.Fatalf("NormalizeGitHub(pull_request, %s) = %#v, want error", tc.body, got)
				}
				if got.Type != "" {
					t.Errorf("Type = %q on error, want empty", got.Type)
				}
			})
		}
	})
}

func TestNormalizeGitHubPullRequestDynamicActions(t *testing.T) {
	for _, action := range []string{"closed", "labeled", "converted_to_draft"} {
		body := []byte(`{"action":"` + action + `","pull_request":{"number":13},"repository":{"full_name":"pzyyll/langnext-app"}}`)
		got, err := NormalizeGitHub("pull_request", body)
		if err != nil {
			t.Fatalf("NormalizeGitHub(%s): %v", action, err)
		}
		if want := "github.pull_request." + action; got.Type != want {
			t.Errorf("action %s: Type = %q, want %s", action, got.Type, want)
		}
		if got.Subject != "pull/13" {
			t.Errorf("action %s: Subject = %q, want pull/13", action, got.Subject)
		}
	}
}
