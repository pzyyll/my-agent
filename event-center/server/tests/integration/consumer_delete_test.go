package integration

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestDeleteConsumerCascadesSubscriptionsAndDeliveries(t *testing.T) {
	src := createSource(t, map[string]any{
		"name": "delete-consumer-source", "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	})
	srcID := src["source"].(map[string]any)["id"].(string)
	hookToken := src["webhook_secret"].(string)
	hookPath := strings.TrimPrefix(src["webhook"].(map[string]any)["url"].(string), "https://events.test")

	consumerID, consumerKey := createConsumer(t, "delete-me")
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": consumerID,
		"source_id":   srcID,
		"title":       "Consumer delete subscription",
		"filter":      map[string]any{"types": []string{"deploy.finished"}},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription: %d %s", resp.StatusCode, data)
	}
	subID := decode(t, data)["id"].(string)

	body := []byte(`{"id":"consumer-delete-event","type":"deploy.finished","actor":"alice"}`)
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

	// A deliveries:consume key lacks consumers:write and cannot delete a consumer.
	resp, _ = call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID, consumerKey, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("consumer key delete = %d, want 403", resp.StatusCode)
	}

	resp, data = call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete consumer: %d %s", resp.StatusCode, data)
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second delete = %d, want 404", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/consumers/not-a-uuid", adminToken, nil, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid id delete = %d, want 400", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/consumers/"+consumerID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("deleted consumer detail = %d, want 404", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/subscriptions/"+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cascaded subscription detail = %d, want 404", resp.StatusCode)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/deliveries?subscription_id="+subID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 0 {
		t.Fatalf("cascaded deliveries remain: %d %s", resp.StatusCode, data)
	}
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/claim", consumerKey, map[string]any{"consumer_id": consumerID, "limit": 1, "wait_seconds": 0}, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("claim for deleted consumer = %d, want 403", resp.StatusCode)
	}

	// The deleted consumer name is available again.
	resp, data = call(t, http.MethodPost, "/api/v1/consumers", adminToken, map[string]any{"name": "delete-me"}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("recreate deleted consumer name: %d %s", resp.StatusCode, data)
	}
}
