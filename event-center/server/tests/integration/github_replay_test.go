package integration

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func grSource(t *testing.T, label string) (string, uuid.UUID) {
	t.Helper()
	suffix := uuid.NewString()[:8]
	src := createSource(t, map[string]any{
		"name":        label + "-" + suffix,
		"kind":        "webhook",
		"provider":    "github",
		"external_id": "acme/" + label + "-" + suffix,
	})
	id := src["source"].(map[string]any)["id"].(string)
	return id, uuid.MustParse(id)
}

func grSub(t *testing.T, consumerID, sourceID string, extra map[string]any) string {
	t.Helper()
	body := map[string]any{"consumer_id": consumerID, "source_id": sourceID}
	for k, v := range extra {
		body[k] = v
	}
	return ghCreateSub(t, baseURL, adminToken, body)["id"].(string)
}

func grReplay(t *testing.T, token, eventID, subID, idemKey string, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	h := map[string]string{}
	for k, v := range headers {
		h[k] = v
	}
	if idemKey != "" {
		h["Idempotency-Key"] = idemKey
	}
	return ghCall(t, baseURL, http.MethodPost, "/api/v1/events/"+eventID+"/replay", token, map[string]any{"subscription_id": subID}, h)
}

func grReplayRequest(token, eventID, subID, idemKey string, headers map[string]string) (int, []byte, error) {
	raw, err := json.Marshal(map[string]any{"subscription_id": subID})
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/v1/events/"+eventID+"/replay", bytes.NewReader(raw))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if idemKey != "" {
		req.Header.Set("Idempotency-Key", idemKey)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	return resp.StatusCode, data, nil
}

type grCallResult struct {
	status int
	body   []byte
	err    error
}

func grConcurrentReplay(t *testing.T, n int, token, eventID, subID string, keys []string, headers map[string]string) []grCallResult {
	t.Helper()
	if len(keys) != n {
		t.Fatalf("keys length = %d, want %d", len(keys), n)
	}
	start := make(chan struct{})
	results := make(chan grCallResult, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		key := keys[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			status, body, err := grReplayRequest(token, eventID, subID, key, headers)
			results <- grCallResult{status: status, body: body, err: err}
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	out := make([]grCallResult, 0, n)
	for r := range results {
		out = append(out, r)
	}
	return out
}

func grAssertReplayDelivery(t *testing.T, resp *http.Response, data []byte, subID, consumerID, eventID string) map[string]any {
	t.Helper()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST event replay = %d, want 200: %s", resp.StatusCode, data)
	}
	d := decode(t, data)
	if d["id"] == nil || d["id"] == "" || d["subscription_id"] != subID || d["consumer_id"] != consumerID || d["event_id"] != eventID {
		t.Fatalf("replay delivery = %v, want subscription=%s consumer=%s event=%s", d, subID, consumerID, eventID)
	}
	if d["status"] != "pending" {
		t.Fatalf("replay delivery status = %v, want pending", d["status"])
	}
	if attempts, ok := d["attempt_count"].(float64); !ok || attempts != 0 {
		t.Fatalf("replay delivery attempt_count = %v, want 0", d["attempt_count"])
	}
	if d["acked_at"] != nil || d["last_error"] != nil || d["lease_expires_at"] != nil {
		t.Fatalf("replay delivery kept stale state: %v", d)
	}
	return d
}

func grOneDelivery(t *testing.T, subID, wantID, wantStatus string) map[string]any {
	t.Helper()
	items := ghDeliveries(t, baseURL, adminToken, subID)
	if len(items) != 1 {
		t.Fatalf("subscription %s deliveries = %d, want 1", subID, len(items))
	}
	it := items[0]
	if wantID != "" && it["id"] != wantID {
		t.Fatalf("subscription %s delivery id = %v, want %s", subID, it["id"], wantID)
	}
	if wantStatus != "" && it["status"] != wantStatus {
		t.Fatalf("subscription %s delivery status = %v, want %s", subID, it["status"], wantStatus)
	}
	return it
}

func grNoDeliveries(t *testing.T, subID, context string) {
	t.Helper()
	if items := ghDeliveries(t, baseURL, adminToken, subID); len(items) != 0 {
		t.Fatalf("%s: subscription %s has %d deliveries, want 0: %v", context, subID, len(items), items)
	}
}

func grClaimOne(t *testing.T, consumerID, consumerKey, wantID string) map[string]any {
	t.Helper()
	items := ghClaim(t, baseURL, consumerID, consumerKey)
	if len(items) != 1 || items[0]["delivery_id"] != wantID {
		t.Fatalf("consumer claim = %v, want exactly delivery %s", items, wantID)
	}
	return items[0]
}

func grClaimNone(t *testing.T, consumerID, consumerKey, context string) {
	t.Helper()
	if items := ghClaim(t, baseURL, consumerID, consumerKey); len(items) != 0 {
		t.Fatalf("%s: consumer claimed %d deliveries, want 0", context, len(items))
	}
}

func grAck(t *testing.T, consumerID, consumerKey, deliveryID string, claimed map[string]any) {
	t.Helper()
	token, _ := claimed["lease_token"].(string)
	resp, data := ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/ack", consumerKey, map[string]any{"consumer_id": consumerID, "lease_token": token}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("ack delivery %s = %d, want 200: %s", deliveryID, resp.StatusCode, data)
	}
	if d := decode(t, data); d["status"] != "acknowledged" {
		t.Fatalf("acked delivery status = %v, want acknowledged", d["status"])
	}
}

func grOpenSSE(t *testing.T, consumerID, consumerKey string) (*sseReader, func()) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		resp, sr, cancel := openSSE(t, baseURL+streamPath(consumerID), consumerKey)
		if resp.StatusCode == http.StatusOK {
			return sr, func() {
				cancel()
				_ = resp.Body.Close()
			}
		}
		status := resp.StatusCode
		_ = resp.Body.Close()
		cancel()
		if status != http.StatusServiceUnavailable || time.Now().After(deadline) {
			t.Fatalf("open delivery stream = %d, want 200", status)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func grAssertReplayAudit(t *testing.T, token, eventID, subID string, wantStatus int, actor string) {
	t.Helper()
	resp, data := ghCall(t, baseURL, http.MethodGet, "/api/v1/audit-logs?limit=100", token, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list audit logs = %d, want 200: %s", resp.StatusCode, data)
	}
	rawItems, _ := decode(t, data)["items"].([]any)
	for _, raw := range rawItems {
		item, _ := raw.(map[string]any)
		if item == nil {
			continue
		}
		status, _ := item["status"].(float64)
		if int(status) != wantStatus {
			continue
		}
		meta, _ := json.Marshal(item["metadata"])
		resourceID, _ := item["resource_id"].(string)
		if resourceID != eventID && !strings.Contains(string(meta), eventID) {
			continue
		}
		if !strings.Contains(string(meta), subID) {
			continue
		}
		switch actor {
		case "api":
			keyID, _ := item["actor_key_id"].(string)
			if keyID == "" || item["actor_name"] != "admin" {
				continue
			}
		case "web":
			userID, _ := item["actor_user_id"].(string)
			keyID, _ := item["actor_key_id"].(string)
			name, _ := item["actor_name"].(string)
			if userID == "" || keyID != "" || !strings.Contains(name, "replay-admin") {
				continue
			}
		}
		return
	}
	t.Fatalf("missing replay audit for event %s subscription %s status %d actor %s; logs=%s", eventID, subID, wantStatus, actor, data)
}

func TestGitHubTargetedReplay(t *testing.T) {
	t.Run("creates from zero, targets claim and wake-up, reuses key and audits", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		srcID, srcUUID := grSource(t, "replay-zero")
		eventID := ghInsertEvent(t, testApp.Pool(), srcUUID, "replay-zero-ev-"+suffix, "github.pull_request.opened", map[string]any{
			"actor": "alice", "repository": "acme/replay-zero-" + suffix,
		})
		sConsumer, sKey := createConsumer(t, "replay-zero-s-"+suffix)
		tConsumer, tKey := createConsumer(t, "replay-zero-t-"+suffix)
		sSub := grSub(t, sConsumer, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		tSub := grSub(t, tConsumer, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		grNoDeliveries(t, sSub, "event never matched before subscription existed")
		grNoDeliveries(t, tSub, "second subscriber has no historical delivery")

		sStream, closeS := grOpenSSE(t, sConsumer, sKey)
		defer closeS()
		tStream, closeT := grOpenSSE(t, tConsumer, tKey)
		defer closeT()

		idemKey := "replay-zero-" + uuid.NewString()
		resp, data := grReplay(t, adminToken, eventID.String(), sSub, idemKey, nil)
		d := grAssertReplayDelivery(t, resp, data, sSub, sConsumer, eventID.String())
		deliveryID := d["id"].(string)

		// A different key must not replay over pending work and must audit the conflict outcome.
		resp409, data409 := grReplay(t, adminToken, eventID.String(), sSub, "replay-pending-"+uuid.NewString(), nil)
		if resp409.StatusCode != http.StatusConflict {
			t.Fatalf("replay over pending delivery = %d, want 409: %s", resp409.StatusCode, data409)
		}
		grOneDelivery(t, sSub, deliveryID, "pending")

		if f, ok := readNextSSEEvent(t, sStream, 3*time.Second); !ok || f.Event != "delivery.available" {
			t.Fatalf("targeted replay did not wake selected consumer: ok=%v frame=%+v", ok, f)
		}
		if f, ok := readNextSSEEvent(t, tStream, 300*time.Millisecond); ok {
			t.Fatalf("targeted replay woke unselected subscriber: %+v", f)
		}

		respRepeat, dataRepeat := grReplay(t, adminToken, eventID.String(), sSub, idemKey, nil)
		if respRepeat.StatusCode != http.StatusOK {
			t.Fatalf("repeated idempotent replay = %d, want 200: %s", respRepeat.StatusCode, dataRepeat)
		}
		if dr := decode(t, dataRepeat); dr["id"] != deliveryID {
			t.Fatalf("repeated idempotent replay delivery id = %v, want %s", dr["id"], deliveryID)
		}
		grOneDelivery(t, sSub, deliveryID, "pending")

		claimed := grClaimOne(t, sConsumer, sKey, deliveryID)
		grClaimNone(t, tConsumer, tKey, "unselected subscriber")
		grAck(t, sConsumer, sKey, deliveryID, claimed)

		respAfter, dataAfter := grReplay(t, adminToken, eventID.String(), sSub, idemKey, nil)
		if respAfter.StatusCode != http.StatusOK {
			t.Fatalf("idempotent replay after ack = %d, want 200: %s", respAfter.StatusCode, dataAfter)
		}
		if da := decode(t, dataAfter); da["id"] != deliveryID {
			t.Fatalf("idempotent replay after ack delivery id = %v, want %s", da["id"], deliveryID)
		}
		grOneDelivery(t, sSub, deliveryID, "acknowledged")

		respDiff, dataDiff := grReplay(t, adminToken, eventID.String(), tSub, idemKey, nil)
		if respDiff.StatusCode != http.StatusConflict {
			t.Fatalf("idempotency key reused with different input = %d, want 409: %s", respDiff.StatusCode, dataDiff)
		}
		grNoDeliveries(t, tSub, "conflicting idempotency key input")

		grAssertReplayAudit(t, adminToken, eventID.String(), sSub, http.StatusOK, "api")
		grAssertReplayAudit(t, adminToken, eventID.String(), sSub, http.StatusConflict, "api")
	})

	t.Run("validates key, authorization, source membership and current filter", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		srcID, srcUUID := grSource(t, "replay-validate")
		srcBID, _ := grSource(t, "replay-other-source")
		eventID := ghInsertEvent(t, testApp.Pool(), srcUUID, "replay-validate-ev-"+suffix, "github.pull_request.opened", map[string]any{
			"actor": "alice", "repository": "acme/replay-validate-" + suffix,
		})
		matchConsumer, matchKey := createConsumer(t, "replay-match-"+suffix)
		disabledConsumer, _ := createConsumer(t, "replay-disabled-"+suffix)
		mismatchConsumer, _ := createConsumer(t, "replay-mismatch-"+suffix)
		actorConsumer, _ := createConsumer(t, "replay-actor-"+suffix)
		otherConsumer, _ := createConsumer(t, "replay-other-"+suffix)

		matchSub := grSub(t, matchConsumer, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		disabledSub := grSub(t, disabledConsumer, srcID, map[string]any{
			"enabled": false, "filter": map[string]any{"types": []string{"github.pull_request.*"}},
		})
		mismatchSub := grSub(t, mismatchConsumer, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.issue.opened"}}})
		actorSub := grSub(t, actorConsumer, srcID, map[string]any{
			"filter": map[string]any{"types": []string{"github.pull_request.*"}, "exclude_actors": []string{"alice"}},
		})
		otherSub := grSub(t, otherConsumer, srcBID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})

		resp, data := grReplay(t, matchKey, eventID.String(), matchSub, "replay-consumer-"+uuid.NewString(), nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("consumer replay = %d, want 403: %s", resp.StatusCode, data)
		}

		for _, tc := range []struct {
			name    string
			idemKey string
			headers map[string]string
		}{
			{"missing", "", nil},
			{"empty", "", map[string]string{"Idempotency-Key": ""}},
			{"blank", "   ", nil},
		} {
			resp, data = grReplay(t, adminToken, eventID.String(), matchSub, tc.idemKey, tc.headers)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("replay with %s Idempotency-Key = %d, want 400: %s", tc.name, resp.StatusCode, data)
			}
		}

		cases := []struct {
			name   string
			event  string
			sub    string
			status int
		}{
			{"unknown event", uuid.NewString(), matchSub, http.StatusNotFound},
			{"unknown subscription", eventID.String(), uuid.NewString(), http.StatusNotFound},
			{"cross-source subscription", eventID.String(), otherSub, http.StatusNotFound},
			{"disabled subscription", eventID.String(), disabledSub, http.StatusConflict},
			{"filtered-out event type", eventID.String(), mismatchSub, http.StatusConflict},
			{"excluded actor", eventID.String(), actorSub, http.StatusConflict},
		}
		for _, tc := range cases {
			resp, data = grReplay(t, adminToken, tc.event, tc.sub, "replay-case-"+uuid.NewString(), nil)
			if resp.StatusCode != tc.status {
				t.Fatalf("%s replay = %d, want %d: %s", tc.name, resp.StatusCode, tc.status, data)
			}
		}

		for _, sub := range []string{matchSub, disabledSub, mismatchSub, actorSub, otherSub} {
			grNoDeliveries(t, sub, "rejected replay attempts")
		}
	})

	t.Run("serializes concurrent same-key replays and admits one different-key winner", func(t *testing.T) {
		const n = 6

		sameSuffix := uuid.NewString()[:8]
		sameSrcID, sameSrcUUID := grSource(t, "replay-conc-same")
		sameEvent := ghInsertEvent(t, testApp.Pool(), sameSrcUUID, "replay-conc-same-ev-"+sameSuffix, "github.pull_request.opened", map[string]any{"actor": "alice"})
		sameConsumer, _ := createConsumer(t, "replay-conc-same-"+sameSuffix)
		sameSub := grSub(t, sameConsumer, sameSrcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		sameKey := "replay-conc-same-" + uuid.NewString()
		sameKeys := make([]string, n)
		for i := range sameKeys {
			sameKeys[i] = sameKey
		}
		results := grConcurrentReplay(t, n, adminToken, sameEvent.String(), sameSub, sameKeys, nil)
		var sameDeliveryID string
		for i, r := range results {
			if r.err != nil {
				t.Fatalf("concurrent same-key replay %d error: %v", i, r.err)
			}
			if r.status != http.StatusOK {
				t.Fatalf("concurrent same-key replay %d = %d, want 200: %s", i, r.status, r.body)
			}
			d := decode(t, r.body)
			id, _ := d["id"].(string)
			if id == "" {
				t.Fatalf("concurrent same-key replay %d missing delivery id: %s", i, r.body)
			}
			if i == 0 {
				sameDeliveryID = id
			} else if id != sameDeliveryID {
				t.Fatalf("concurrent same-key replay returned delivery %s vs %s", id, sameDeliveryID)
			}
		}
		grOneDelivery(t, sameSub, sameDeliveryID, "pending")

		diffSuffix := uuid.NewString()[:8]
		diffSrcID, diffSrcUUID := grSource(t, "replay-conc-diff")
		diffEvent := ghInsertEvent(t, testApp.Pool(), diffSrcUUID, "replay-conc-diff-ev-"+diffSuffix, "github.pull_request.opened", map[string]any{"actor": "alice"})
		diffConsumer, _ := createConsumer(t, "replay-conc-diff-"+diffSuffix)
		diffSub := grSub(t, diffConsumer, diffSrcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		diffKeys := make([]string, n)
		for i := range diffKeys {
			diffKeys[i] = "replay-conc-diff-" + uuid.NewString()
		}
		results = grConcurrentReplay(t, n, adminToken, diffEvent.String(), diffSub, diffKeys, nil)
		winners, conflicts := 0, 0
		var winnerID string
		for i, r := range results {
			if r.err != nil {
				t.Fatalf("concurrent different-key replay %d error: %v", i, r.err)
			}
			switch r.status {
			case http.StatusOK:
				winners++
				d := decode(t, r.body)
				winnerID, _ = d["id"].(string)
				if winnerID == "" {
					t.Fatalf("winning concurrent replay missing delivery id: %s", r.body)
				}
			case http.StatusConflict:
				conflicts++
			default:
				t.Fatalf("concurrent different-key replay %d = %d, want 200 or 409: %s", i, r.status, r.body)
			}
		}
		if winners != 1 || conflicts != n-1 {
			t.Fatalf("concurrent different-key results: winners=%d conflicts=%d, want 1 and %d", winners, conflicts, n-1)
		}
		grOneDelivery(t, diffSub, winnerID, "pending")
	})

	t.Run("resets terminal deliveries, rejects active work and keeps old replay compatible", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		srcID, srcUUID := grSource(t, "replay-state")
		consumerID, key := createConsumer(t, "replay-state-"+suffix)
		subID := grSub(t, consumerID, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.opened"}}})
		eventID := ghInsertEvent(t, testApp.Pool(), srcUUID, "replay-state-ev-"+suffix, "github.pull_request.opened", map[string]any{"actor": "alice"})
		items := ghDeliveries(t, baseURL, adminToken, subID)
		if len(items) != 1 || items[0]["status"] != "pending" {
			t.Fatalf("initial dispatch deliveries = %v, want one pending", items)
		}
		deliveryID := items[0]["id"].(string)

		conflict := func(label string) {
			t.Helper()
			resp, data := grReplay(t, adminToken, eventID.String(), subID, "replay-"+label+"-"+uuid.NewString(), nil)
			if resp.StatusCode != http.StatusConflict {
				t.Fatalf("replay %s delivery = %d, want 409: %s", label, resp.StatusCode, data)
			}
		}

		conflict("pending")
		grOneDelivery(t, subID, deliveryID, "pending")

		claim1 := grClaimOne(t, consumerID, key, deliveryID)
		conflict("leased")
		grOneDelivery(t, subID, deliveryID, "leased")

		nResp, nData := ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/nack", key, map[string]any{"consumer_id": consumerID, "lease_token": claim1["lease_token"], "error": "first failure"}, nil)
		if nResp.StatusCode != http.StatusOK {
			t.Fatalf("first nack = %d, want 200: %s", nResp.StatusCode, nData)
		}
		if nd := decode(t, nData); nd["status"] != "retry" {
			t.Fatalf("first nack status = %v, want retry", nd["status"])
		}
		conflict("retry")
		grOneDelivery(t, subID, deliveryID, "retry")

		var claim2 map[string]any
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if got := ghClaim(t, baseURL, consumerID, key); len(got) > 0 {
				if len(got) != 1 {
					t.Fatalf("second claim returned %d items, want 1", len(got))
				}
				claim2 = got[0]
				break
			}
			time.Sleep(40 * time.Millisecond)
		}
		if claim2 == nil {
			t.Fatal("retry delivery did not become claimable")
		}
		nResp2, nData2 := ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/nack", key, map[string]any{"consumer_id": consumerID, "lease_token": claim2["lease_token"], "error": "second failure"}, nil)
		if nResp2.StatusCode != http.StatusOK {
			t.Fatalf("second nack = %d, want 200: %s", nResp2.StatusCode, nData2)
		}
		if nd := decode(t, nData2); nd["status"] != "dead_letter" {
			t.Fatalf("second nack status = %v, want dead_letter", nd["status"])
		}
		grOneDelivery(t, subID, deliveryID, "dead_letter")

		resp, data := grReplay(t, adminToken, eventID.String(), subID, "replay-dead-"+uuid.NewString(), nil)
		d := grAssertReplayDelivery(t, resp, data, subID, consumerID, eventID.String())
		if d["id"] != deliveryID {
			t.Fatalf("dead-letter reset created new delivery %v, want %s", d["id"], deliveryID)
		}
		grOneDelivery(t, subID, deliveryID, "pending")

		claim3 := grClaimOne(t, consumerID, key, deliveryID)
		grAck(t, consumerID, key, deliveryID, claim3)
		grOneDelivery(t, subID, deliveryID, "acknowledged")

		resp, data = grReplay(t, adminToken, eventID.String(), subID, "replay-acked-"+uuid.NewString(), nil)
		d = grAssertReplayDelivery(t, resp, data, subID, consumerID, eventID.String())
		if d["id"] != deliveryID {
			t.Fatalf("acknowledged reset created new delivery %v, want %s", d["id"], deliveryID)
		}
		grOneDelivery(t, subID, deliveryID, "pending")

		claim4 := grClaimOne(t, consumerID, key, deliveryID)
		grAck(t, consumerID, key, deliveryID, claim4)

		oldResp, oldData := ghCall(t, baseURL, http.MethodPost, "/api/v1/deliveries/"+deliveryID+"/replay", adminToken, nil, nil)
		if oldResp.StatusCode != http.StatusOK {
			t.Fatalf("legacy delivery replay endpoint = %d, want 200: %s", oldResp.StatusCode, oldData)
		}
		if od := decode(t, oldData); od["id"] != deliveryID || od["status"] != "pending" {
			t.Fatalf("legacy replay response = %v, want id %s pending", od, deliveryID)
		}
		grOneDelivery(t, subID, deliveryID, "pending")
		grClaimOne(t, consumerID, key, deliveryID)
	})

	t.Run("enforces web admin session idempotency with CSRF and per-key isolation", func(t *testing.T) {
		cookies := setupAdminForTest(t, "replay-admin", "Correct-Horse-Battery-Staple-99!")
		webHdr := webHeaders(cookies, nil)

		suffix := uuid.NewString()[:8]
		srcID, srcUUID := grSource(t, "replay-web")
		e1 := ghInsertEvent(t, testApp.Pool(), srcUUID, "replay-web-e1-"+suffix, "github.pull_request.opened", map[string]any{"actor": "alice"})
		e2 := ghInsertEvent(t, testApp.Pool(), srcUUID, "replay-web-e2-"+suffix, "github.pull_request.edited", map[string]any{"actor": "alice"})
		c1, _ := createConsumer(t, "replay-web-c1-"+suffix)
		c2, _ := createConsumer(t, "replay-web-c2-"+suffix)
		sub1 := grSub(t, c1, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		sub2 := grSub(t, c2, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})

		noCsrf := webHeaders(cookies, map[string]string{"X-Requested-With": ""})
		resp, data := grReplay(t, "", e1.String(), sub1, "replay-web-csrf-"+uuid.NewString(), noCsrf)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("web replay without CSRF header = %d, want 403: %s", resp.StatusCode, data)
		}
		badOrigin := webHeaders(cookies, map[string]string{"Origin": "https://evil.example"})
		resp, data = grReplay(t, "", e1.String(), sub1, "replay-web-origin-"+uuid.NewString(), badOrigin)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("web replay from other origin = %d, want 403: %s", resp.StatusCode, data)
		}
		grNoDeliveries(t, sub1, "CSRF-rejected web replays")

		resp, data = grReplay(t, "", e1.String(), sub1, "", webHdr)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("web replay without Idempotency-Key = %d, want 400: %s", resp.StatusCode, data)
		}

		webKey := "replay-web-" + uuid.NewString()
		resp, data = grReplay(t, "", e1.String(), sub1, webKey, webHdr)
		d := grAssertReplayDelivery(t, resp, data, sub1, c1, e1.String())
		deliveryID := d["id"].(string)

		resp, data = grReplay(t, "", e1.String(), sub1, webKey, webHdr)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("repeated web replay = %d, want 200: %s", resp.StatusCode, data)
		}
		if dr := decode(t, data); dr["id"] != deliveryID {
			t.Fatalf("repeated web replay delivery = %v, want %s", dr["id"], deliveryID)
		}
		grOneDelivery(t, sub1, deliveryID, "pending")

		resp, data = grReplay(t, "", e1.String(), sub2, webKey, webHdr)
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("web key reused for different subscription = %d, want 409: %s", resp.StatusCode, data)
		}
		resp, data = grReplay(t, "", e2.String(), sub1, webKey, webHdr)
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("web key reused for different event = %d, want 409: %s", resp.StatusCode, data)
		}
		grNoDeliveries(t, sub2, "web conflicting subscription replay")
		grOneDelivery(t, sub1, deliveryID, "pending")

		grAssertReplayAudit(t, adminToken, e1.String(), sub1, http.StatusOK, "web")

		// Concurrent same-key web submissions must all observe the same single delivery.
		src2ID, src2UUID := grSource(t, "replay-web-conc")
		e3 := ghInsertEvent(t, testApp.Pool(), src2UUID, "replay-web-e3-"+suffix, "github.pull_request.opened", map[string]any{"actor": "alice"})
		c3, _ := createConsumer(t, "replay-web-c3-"+suffix)
		sub3 := grSub(t, c3, src2ID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		webConcKey := "replay-web-conc-" + uuid.NewString()
		keys := []string{webConcKey, webConcKey, webConcKey, webConcKey}
		results := grConcurrentReplay(t, len(keys), "", e3.String(), sub3, keys, webHdr)
		var concID string
		for i, r := range results {
			if r.err != nil {
				t.Fatalf("concurrent web replay %d error: %v", i, r.err)
			}
			if r.status != http.StatusOK {
				t.Fatalf("concurrent web replay %d = %d, want 200: %s", i, r.status, r.body)
			}
			id, _ := decode(t, r.body)["id"].(string)
			if id == "" {
				t.Fatalf("concurrent web replay %d missing id: %s", i, r.body)
			}
			if i == 0 {
				concID = id
			} else if id != concID {
				t.Fatalf("concurrent web replay returned %s vs %s", id, concID)
			}
		}
		grOneDelivery(t, sub3, concID, "pending")
	})

	t.Run("keeps legacy scope isolation and replays without raw data", func(t *testing.T) {
		suffix := uuid.NewString()[:8]
		srcID, srcUUID := grSource(t, "replay-legacy")
		legacyConsumer, legacyKey := createConsumer(t, "replay-legacy-"+suffix)
		legacySub := grSub(t, legacyConsumer, srcID, map[string]any{})
		if _, err := testApp.Pool().Exec(t.Context(), "UPDATE subscriptions SET scope_mode = 'legacy_v1' WHERE id = $1", legacySub); err != nil {
			t.Fatalf("mark subscription legacy_v1: %v", err)
		}
		rawMarker := "SECRET_RAW_PAYLOAD_" + suffix
		eventID := ghInsertEvent(t, testApp.Pool(), srcUUID, "replay-legacy-ev-"+suffix, "github.pull_request.edited", map[string]any{
			"actor": "alice", "raw_body": rawMarker,
		})
		if _, err := testApp.Pool().Exec(t.Context(), "UPDATE events SET received_at = now() - interval '40 days' WHERE id = $1", eventID); err != nil {
			t.Fatalf("age event beyond raw retention: %v", err)
		}
		grNoDeliveries(t, legacySub, "legacy_v1 excludes github.pull_request.edited")

		resp, data := grReplay(t, adminToken, eventID.String(), legacySub, "replay-legacy-"+uuid.NewString(), nil)
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("legacy_v1 replay of edited event = %d, want 409: %s", resp.StatusCode, data)
		}
		grNoDeliveries(t, legacySub, "rejected legacy replay")

		currentConsumer, currentKey := createConsumer(t, "replay-current-"+suffix)
		currentSub := grSub(t, currentConsumer, srcID, map[string]any{"filter": map[string]any{"types": []string{"github.pull_request.*"}}})
		resp, data = grReplay(t, adminToken, eventID.String(), currentSub, "replay-current-"+uuid.NewString(), nil)
		d := grAssertReplayDelivery(t, resp, data, currentSub, currentConsumer, eventID.String())
		if strings.Contains(string(data), rawMarker) || strings.Contains(string(data), "raw_body") {
			t.Fatalf("replay response exposed raw body data: %s", data)
		}
		grNoDeliveries(t, legacySub, "legacy scope after current replay")
		grClaimOne(t, currentConsumer, currentKey, d["id"].(string))
		grClaimNone(t, legacyConsumer, legacyKey, "legacy scope consumer")
	})
}
