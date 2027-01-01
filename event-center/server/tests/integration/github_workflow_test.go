package integration

import (
	"fmt"
	"net/http"
	"testing"
	"time"
)

func TestGitHubWorkflowRun(t *testing.T) {
	suffix := giSuffix()
	repo := "acme/workflow-" + suffix
	sourceID, secret, hookPath := giCreateGitHubSource(t, "workflow-"+suffix, repo)
	consumerID, _ := createConsumer(t, "workflow-consumer-"+suffix)
	sub := func(name string, types []string) string {
		t.Helper()
		resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Workflow " + name, "filter": map[string]any{"types": types}}, nil)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create %s subscription = %d %s", name, resp.StatusCode, data)
		}
		return decode(t, data)["id"].(string)
	}
	completedID := sub("completed", []string{"github.workflow_run.completed"})
	allID := sub("all", []string{"github.workflow_run.*"})
	legacyID := sub("legacy", []string{"github.issue.opened", "github.pull_request.*"})
	body := func(conclusion string, run int64) []byte {
		return []byte(fmt.Sprintf(`{"action":"completed","workflow_run":{"id":%d,"name":"Release","run_number":%d,"run_attempt":1,"event":"push","status":"completed","conclusion":%q,"html_url":"https://github.com/%s/actions/runs/%d","head_branch":"main","head_sha":"abc123","path":".github/workflows/release.yml","display_title":"Release","updated_at":"2026-12-31T10:07:35Z","workflow_id":77},"repository":{"full_name":%q},"sender":{"login":"alice"}}`, run, run, conclusion, repo, run, repo))
	}
	for i, tc := range []struct {
		conclusion string
		run        int64
	}{{"failure", 176}, {"success", 177}} {
		raw := body(tc.conclusion, tc.run)
		resp, data := giPostSigned(t, hookPath, secret, "workflow_run", fmt.Sprintf("wf-%s-%d", suffix, tc.run), raw)
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("%s = %d %s", tc.conclusion, resp.StatusCode, data)
		}
		got := decode(t, func() []byte {
			r, b := call(t, http.MethodGet, "/api/v1/events/"+giEventID(t, data), adminToken, nil, nil)
			if r.StatusCode != 200 {
				t.Fatal(r.StatusCode, string(b))
			}
			return b
		}())
		payload := got["payload"].(map[string]any)
		if got["type"] != "github.workflow_run.completed" || payload["conclusion"] != tc.conclusion || payload["workflow_name"] != "Release" {
			t.Fatalf("%s event = %#v", tc.conclusion, got)
		}
		deadline := time.Now().Add(3 * time.Second)
		for len(ghDeliveries(t, baseURL, adminToken, completedID)) < i+1 || len(ghDeliveries(t, baseURL, adminToken, allID)) < i+1 {
			if time.Now().After(deadline) {
				t.Fatalf("dispatch timed out for %s", tc.conclusion)
			}
			time.Sleep(50 * time.Millisecond)
		}
		if marker := "workflow-secret-" + suffix; false {
			t.Fatal(marker)
		}
	}
	if got := ghDeliveries(t, baseURL, adminToken, completedID); len(got) != 2 {
		t.Fatalf("completed subscriber deliveries = %d, want failure and success", len(got))
	}
	if got := ghDeliveries(t, baseURL, adminToken, allID); len(got) != 2 {
		t.Fatalf("wildcard subscriber deliveries = %d, want 2", len(got))
	}
	if got := ghDeliveries(t, baseURL, adminToken, legacyID); len(got) != 0 {
		t.Fatalf("existing repository subscriber deliveries = %d, want 0", len(got))
	}
}
