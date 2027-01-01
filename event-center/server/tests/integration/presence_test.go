package integration

import (
	"context"
	"net/http"
	"testing"
	"time"
)

func presenceOf(t *testing.T, consumerID string) (online bool, lastSeen any, updatedAt string) {
	t.Helper()
	m := rxGetJSON(t, "/api/v1/consumers/"+consumerID, adminToken, http.StatusOK)
	return m["online"].(bool), m["last_seen_at"], m["updated_at"].(string)
}

func waitOnline(t *testing.T, consumerID, label string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if online, seen, _ := presenceOf(t, consumerID); online && seen != nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: consumer not online after %s", label, timeout)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func agePresence(t *testing.T, consumerID string, seconds int) {
	t.Helper()
	if _, err := testApp.Pool().Exec(context.Background(),
		`UPDATE consumers SET last_seen_at = now() - make_interval(secs => $2) WHERE id = $1`, consumerID, seconds); err != nil {
		t.Fatalf("age presence: %v", err)
	}
}

func TestConsumerPresence(t *testing.T) {
	t.Run("claims on both delivery APIs", func(t *testing.T) {
		id, key := createConsumer(t, rxName("presence-claim"))
		online, seen, updated := presenceOf(t, id)
		if online || seen != nil {
			t.Fatalf("new consumer online=%v last_seen_at=%v, want offline and never seen", online, seen)
		}

		// Pairing alone is not a connected client.
		_, token := rxBind(t, id)
		if online, _, _ := presenceOf(t, id); online {
			t.Fatal("paired consumer without a client reported online")
		}

		rxReceiverClaim(t, token, map[string]any{"limit": 1, "wait_seconds": 0})
		waitOnline(t, id, "receiver claim", time.Second)

		agePresence(t, id, 46)
		if online, seen, _ := presenceOf(t, id); online || seen == nil {
			t.Fatalf("stale consumer online=%v last_seen_at=%v, want offline with history", online, seen)
		}

		resp, data := call(t, http.MethodPost, "/api/v1/deliveries/claim", key, map[string]any{"consumer_id": id, "limit": 1, "wait_seconds": 0}, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("claim: %d %s", resp.StatusCode, data)
		}
		waitOnline(t, id, "deliveries claim", time.Second)

		if _, _, after := presenceOf(t, id); after != updated {
			t.Fatalf("presence changed updated_at from %s to %s", updated, after)
		}
		list := rxGetJSON(t, "/api/v1/consumers?limit=100", adminToken, http.StatusOK)
		found := false
		for _, it := range list["items"].([]any) {
			if m := it.(map[string]any); m["id"] == id {
				found = true
				if m["online"] != true || m["last_seen_at"] == nil {
					t.Fatalf("list presence = %v / %v, want online", m["online"], m["last_seen_at"])
				}
			}
		}
		if !found {
			t.Fatal("consumer missing from list")
		}
	})

	t.Run("open streams refresh on every heartbeat", func(t *testing.T) {
		keyed, key := createConsumer(t, rxName("presence-sse"))
		paired := createConsumerResource(t, rxName("presence-rx-sse"))
		_, token := rxBind(t, paired)

		r1, _, cancel1 := openSSE(t, baseURL+streamPath(keyed), key)
		defer r1.Body.Close()
		defer cancel1()
		r2, _, cancel2 := openSSE(t, baseURL+"/api/v1/receiver/stream", token)
		defer r2.Body.Close()
		defer cancel2()
		if r1.StatusCode != http.StatusOK || r2.StatusCode != http.StatusOK {
			t.Fatalf("streams: %d %d, want 200", r1.StatusCode, r2.StatusCode)
		}
		waitOnline(t, keyed, "stream open", 2*time.Second)
		waitOnline(t, paired, "receiver stream open", 2*time.Second)

		agePresence(t, keyed, 3600)
		agePresence(t, paired, 3600)
		waitOnline(t, keyed, "stream heartbeat", 20*time.Second)
		waitOnline(t, paired, "receiver stream heartbeat", 20*time.Second)
	})
}
