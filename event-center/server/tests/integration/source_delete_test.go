package integration

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestDeleteSourceRemovesRowAndCascadesSubscriptionsEventsAndDeliveries(t *testing.T) {
	src := createSource(t, map[string]any{
		"name": "delete-source", "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	})
	srcID := src["source"].(map[string]any)["id"].(string)
	hookToken := src["webhook_secret"].(string)
	hookPath := strings.TrimPrefix(src["webhook"].(map[string]any)["url"].(string), "https://events.test")

	consumerID, _ := createConsumer(t, "delete-source-owner")
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID,
		"source_id":   srcID,
		"title":       "Source delete subscription",
		"filter":      map[string]any{"types": []string{"deploy.finished"}},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription: %d %s", resp.StatusCode, data)
	}
	subID := decode(t, data)["id"].(string)

	body := []byte(`{"id":"source-delete-event","type":"deploy.finished","actor":"alice"}`)
	resp, data = call(t, http.MethodPost, hookPath, "", body, map[string]string{"Authorization": "Bearer " + hookToken})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("deliver webhook: %d %s", resp.StatusCode, data)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID, adminToken, nil, nil)
		if resp.StatusCode == http.StatusOK && len(decode(t, data)["items"].([]any)) == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("delivery was not created before delete: %d %s", resp.StatusCode, data)
		}
		time.Sleep(50 * time.Millisecond)
	}

	resp, data = call(t, http.MethodDelete, "/api/v1/sources/"+srcID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete source: %d %s", resp.StatusCode, data)
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/sources/"+srcID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second delete = %d, want 404", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/sources/not-a-uuid", adminToken, nil, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid id delete = %d, want 400", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/sources/"+srcID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("deleted source detail = %d, want 404", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cascaded subscription detail = %d, want 404", resp.StatusCode)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/events?source_id="+srcID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 0 {
		t.Fatalf("cascaded events remain: %d %s", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 0 {
		t.Fatalf("cascaded deliveries remain: %d %s", resp.StatusCode, data)
	}
	resp, _ = call(t, http.MethodPost, hookPath, "", body, map[string]string{"Authorization": "Bearer " + hookToken})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("deleted webhook = %d, want 404", resp.StatusCode)
	}
}
