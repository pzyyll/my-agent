package webhook

import (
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

func TestNormalizeGitHubPullRequestStillIgnoresOtherActions(t *testing.T) {
	for _, action := range []string{"closed", "labeled", "converted_to_draft"} {
		body := []byte(`{"action":"` + action + `","pull_request":{"number":13},"repository":{"full_name":"pzyyll/langnext-app"}}`)
		got, err := NormalizeGitHub("pull_request", body)
		if err != nil {
			t.Fatalf("NormalizeGitHub(%s): %v", action, err)
		}
		if got.Type != "ignored" {
			t.Errorf("action %s: Type = %q, want ignored", action, got.Type)
		}
	}
}
