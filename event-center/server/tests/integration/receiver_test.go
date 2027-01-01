package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// ---- receiver test helpers (rx* prefix avoids collisions with sibling test files) ----

type rxSourceFixture struct {
	sourceID string
	hookPath string
	secret   string
}

func rxName(prefix string) string {
	return prefix + "-" + uuid.NewString()[:8]
}

func rxSource(t *testing.T, name string) rxSourceFixture {
	t.Helper()
	src := createSource(t, map[string]any{
		"name": name, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "bearer"},
	})
	hookURL := src["webhook"].(map[string]any)["url"].(string)
	u, err := url.Parse(hookURL)
	if err != nil || u.Path == "" {
		t.Fatalf("source webhook url %q: %v", hookURL, err)
	}
	return rxSourceFixture{
		sourceID: src["source"].(map[string]any)["id"].(string),
		hookPath: u.Path,
		secret:   src["webhook_secret"].(string),
	}
}

func (s rxSourceFixture) postEvent(t *testing.T, externalID, typ, subject string) {
	t.Helper()
	body := map[string]any{"id": externalID, "type": typ, "actor": "alice", "message": "hello"}
	if subject != "" {
		body["subject"] = subject
	}
	raw, _ := json.Marshal(body)
	resp, data := call(t, http.MethodPost, s.hookPath, "", raw, map[string]string{"Authorization": "Bearer " + s.secret})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("post webhook event %s: %d %s", externalID, resp.StatusCode, data)
	}
}

func rxCreateConnection(t *testing.T, consumerID string) (connID, code string) {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/consumers/"+consumerID+"/connections", adminToken, nil, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create connection: %d %s", resp.StatusCode, data)
	}
	m := decode(t, data)
	if m["consumer_id"] != consumerID {
		t.Fatalf("connection consumer_id = %v, want %s", m["consumer_id"], consumerID)
	}
	rawURL, _ := m["connection_url"].(string)
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" || u.Path != "/connect" || u.RawQuery != "" || u.Fragment == "" {
		t.Fatalf("connection_url %q is not <base>/connect#<code>", rawURL)
	}
	for _, k := range []string{"id", "consumer_id", "connection_url", "expires_at"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("create connection response missing %q: %s", k, data)
		}
	}
	return m["id"].(string), u.Fragment
}

func rxPair(t *testing.T, code string) (connID, consumerID, token string) {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/receiver/pair", "", map[string]any{"code": code}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pair receiver: %d %s", resp.StatusCode, data)
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("pair Cache-Control = %q, want no-store", cc)
	}
	m := decode(t, data)
	connID, _ = m["connection_id"].(string)
	consumerID, _ = m["consumer_id"].(string)
	token, _ = m["token"].(string)
	if connID == "" || consumerID == "" || token == "" {
		t.Fatalf("pair response incomplete: %s", data)
	}
	return connID, consumerID, token
}

// rxBind creates a connection for consumerID and pairs it, returning the connection id and receiver token.
func rxBind(t *testing.T, consumerID string) (connID, token string) {
	t.Helper()
	connID, code := rxCreateConnection(t, consumerID)
	pairedConn, pairedConsumer, token := rxPair(t, code)
	if pairedConn != connID || pairedConsumer != consumerID {
		t.Fatalf("pair returned (%s,%s), want (%s,%s)", pairedConn, pairedConsumer, connID, consumerID)
	}
	return connID, token
}

func rxCreateSub(t *testing.T, consumerID, sourceID string, filter map[string]any) string {
	t.Helper()
	body := map[string]any{"consumer_id": consumerID, "source_id": sourceID, "title": "Receiver test subscription"}
	if filter != nil {
		body["filter"] = filter
	}
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, body, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create subscription: %d %s", resp.StatusCode, data)
	}
	return decode(t, data)["id"].(string)
}

func rxWaitDeliveries(t *testing.T, subID string, want int) []map[string]any {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	var last []map[string]any
	for time.Now().Before(deadline) {
		resp, data := call(t, http.MethodGet, "/api/v1/deliveries?limit=100&subscription_id="+subID, adminToken, nil, nil)
		if resp.StatusCode == http.StatusOK {
			last = nil
			for _, it := range decode(t, data)["items"].([]any) {
				last = append(last, it.(map[string]any))
			}
			if len(last) >= want {
				return last
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("subscription %s: got %d deliveries, want %d", subID, len(last), want)
	return nil
}

func rxAdminDelivery(t *testing.T, deliveryID string) map[string]any {
	t.Helper()
	items := rxAllDeliveries(t, "")
	for _, it := range items {
		if it["id"] == deliveryID {
			return it
		}
	}
	t.Fatalf("delivery %s not found in admin list", deliveryID)
	return nil
}

func rxAllDeliveries(t *testing.T, query string) []map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/deliveries?limit=100"+query, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin list deliveries: %d %s", resp.StatusCode, data)
	}
	var out []map[string]any
	for _, it := range decode(t, data)["items"].([]any) {
		out = append(out, it.(map[string]any))
	}
	return out
}

func rxEventsByExternal(t *testing.T, sourceID string) map[string]string {
	t.Helper()
	resp, data := call(t, http.MethodGet, "/api/v1/events?limit=100&source_id="+sourceID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin list events: %d %s", resp.StatusCode, data)
	}
	out := make(map[string]string)
	for _, it := range decode(t, data)["items"].([]any) {
		m := it.(map[string]any)
		out[m["external_id"].(string)] = m["id"].(string)
	}
	return out
}

func rxDeliveryForEvent(t *testing.T, items []map[string]any, eventID string) map[string]any {
	t.Helper()
	for _, it := range items {
		if it["event_id"] == eventID {
			return it
		}
	}
	t.Fatalf("no delivery for event %s in %v", eventID, items)
	return nil
}

func rxGetJSON(t *testing.T, path, token string, wantStatus int) map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodGet, path, token, nil, nil)
	if resp.StatusCode != wantStatus {
		t.Fatalf("GET %s: status %d, want %d: %s", path, resp.StatusCode, wantStatus, data)
	}
	return decode(t, data)
}

func rxExpectProblem(t *testing.T, method, path, token string, body any, wantStatus int) (map[string]any, []byte) {
	t.Helper()
	resp, data := call(t, method, path, token, body, nil)
	if resp.StatusCode != wantStatus {
		t.Fatalf("%s %s: status %d, want %d: %s", method, path, resp.StatusCode, wantStatus, data)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/problem+json") {
		t.Fatalf("%s %s: Content-Type = %q, want application/problem+json", method, path, ct)
	}
	return decode(t, data), data
}

// rxReceiverDelivery allowed keys in the safe delivery summary.
var rxSafeDeliveryKeys = map[string]bool{
	"id": true, "subscription_id": true, "consumer_id": true, "event_id": true,
	"status": true, "attempt_count": true, "max_attempts": true, "next_attempt_at": true,
	"lease_expires_at": true, "acked_at": true, "created_at": true, "updated_at": true,
}

func rxAssertSafeDelivery(t *testing.T, raw []byte, m map[string]any) {
	t.Helper()
	for _, forbidden := range []string{"lease_token", "last_error"} {
		if strings.Contains(string(raw), `"`+forbidden+`"`) {
			t.Fatalf("receiver delivery leaked %q: %s", forbidden, raw)
		}
	}
	for k := range m {
		if !rxSafeDeliveryKeys[k] {
			t.Fatalf("receiver delivery has unexpected field %q: %s", k, raw)
		}
	}
}

func rxReceiverClaim(t *testing.T, token string, body map[string]any) []map[string]any {
	t.Helper()
	resp, data := call(t, http.MethodPost, "/api/v1/receiver/claim", token, body, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("receiver claim: %d %s", resp.StatusCode, data)
	}
	var items []map[string]any
	for _, it := range decode(t, data)["items"].([]any) {
		items = append(items, it.(map[string]any))
	}
	return items
}

type rxAsyncResult struct {
	status int
	header http.Header
	body   []byte
	err    error
}

// rxDoAsync performs one HTTP request without touching *testing.T so it can run in a goroutine.
func rxDoAsync(ctx context.Context, method, path, token string, body any) rxAsyncResult {
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, baseURL+path, reader)
	if err != nil {
		return rxAsyncResult{err: err}
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return rxAsyncResult{err: err}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	return rxAsyncResult{status: resp.StatusCode, header: resp.Header.Clone(), body: data, err: err}
}

func rxWaitSSEClosed(t *testing.T, sr *sseReader, timeout time.Duration) {
	t.Helper()
	select {
	case <-sr.done:
	case <-time.After(timeout):
		t.Fatalf("receiver SSE stream was still open after %s", timeout)
	}
}

func rxRevokeConnection(t *testing.T, consumerID, connID string) {
	t.Helper()
	resp, data := call(t, http.MethodDelete, "/api/v1/consumers/"+consumerID+"/connections/"+connID, adminToken, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke connection: %d %s", resp.StatusCode, data)
	}
}

// TestReceiverIsolationAndReads verifies that receiver credentials only expose their own consumer's
// subscriptions, sources, deliveries and events, and never act as management/legacy credentials.
func TestReceiverIsolationAndReads(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "rx-iso-"+suffix)
	srcOther := rxSource(t, "rx-iso-other-"+suffix)
	consumerAName := "rx-iso-a-" + suffix
	consumerA := createConsumerResource(t, consumerAName)
	consumerB := createConsumerResource(t, "rx-iso-b-"+suffix)
	connA, tokenA := rxBind(t, consumerA)
	_, tokenB := rxBind(t, consumerB)

	subA := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})
	subB := rxCreateSub(t, consumerB, src.sourceID, map[string]any{"types": []string{"deploy.finished", "deploy.failed"}})
	subBOther := rxCreateSub(t, consumerB, srcOther.sourceID, map[string]any{"types": []string{"deploy.finished"}})

	src.postEvent(t, "e1-"+suffix, "deploy.finished", "secret-subject")
	src.postEvent(t, "e2-"+suffix, "deploy.failed", "failed-subject")
	srcOther.postEvent(t, "other-"+suffix, "deploy.finished", "other-subject")

	aDeliveries := rxWaitDeliveries(t, subA, 1)
	bDeliveries := rxWaitDeliveries(t, subB, 2)
	rxWaitDeliveries(t, subBOther, 1)

	events := rxEventsByExternal(t, src.sourceID)
	otherEvents := rxEventsByExternal(t, srcOther.sourceID)
	ev1, ev2 := events["e1-"+suffix], events["e2-"+suffix]
	evOther := otherEvents["other-"+suffix]
	if ev1 == "" || ev2 == "" || evOther == "" {
		t.Fatalf("missing events: %v %v", events, otherEvents)
	}
	deliveryA1 := rxDeliveryForEvent(t, aDeliveries, ev1)
	_ = rxDeliveryForEvent(t, bDeliveries, ev2)

	// GET /receiver describes only the bound consumer.
	recv := rxGetJSON(t, "/api/v1/receiver", tokenA, http.StatusOK)
	if len(recv) != 4 {
		t.Fatalf("receiver response has unexpected fields: %v", recv)
	}
	if recv["connection_id"] != connA || recv["consumer_id"] != consumerA || recv["name"] != consumerAName || recv["status"] != "active" {
		t.Fatalf("receiver response = %v", recv)
	}

	// Subscriptions: own only.
	listA := rxGetJSON(t, "/api/v1/receiver/subscriptions?limit=50", tokenA, http.StatusOK)
	itemsA := listA["items"].([]any)
	if len(itemsA) != 1 || itemsA[0].(map[string]any)["id"] != subA {
		t.Fatalf("receiver A subscriptions = %v, want only %s", listA, subA)
	}
	listB := rxGetJSON(t, "/api/v1/receiver/subscriptions?limit=50", tokenB, http.StatusOK)
	itemsB := listB["items"].([]any)
	if len(itemsB) != 2 {
		t.Fatalf("receiver B subscriptions = %d, want 2", len(itemsB))
	}
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/subscriptions/"+subB, tokenA, nil, http.StatusNotFound)
	ownSub := rxGetJSON(t, "/api/v1/receiver/subscriptions/"+subA, tokenA, http.StatusOK)
	if ownSub["id"] != subA || ownSub["consumer_id"] != consumerA {
		t.Fatalf("own subscription = %v", ownSub)
	}

	// Sources: only sources tied to an own subscription, summary fields only.
	rawResp, rawData := call(t, http.MethodGet, "/api/v1/receiver/sources/"+src.sourceID, tokenA, nil, nil)
	if rawResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver source: %d %s", rawResp.StatusCode, rawData)
	}
	srcBody := decode(t, rawData)
	srcSummary, ok := srcBody["source"].(map[string]any)
	if !ok || len(srcBody) != 1 {
		t.Fatalf("receiver source body = %s", rawData)
	}
	for _, forbidden := range []string{"metadata", "webhook", "config", "last_error", "secret"} {
		if _, present := srcSummary[forbidden]; present {
			t.Fatalf("receiver source leaked %q: %s", forbidden, rawData)
		}
	}
	if srcSummary["id"] != src.sourceID || srcSummary["kind"] != "webhook" || srcSummary["provider"] != "generic" || srcSummary["status"] != "active" {
		t.Fatalf("receiver source summary = %v", srcSummary)
	}
	rxGetJSON(t, "/api/v1/receiver/sources/"+srcOther.sourceID, tokenB, http.StatusOK)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/sources/"+srcOther.sourceID, tokenA, nil, http.StatusNotFound)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/sources/"+uuid.NewString(), tokenA, nil, http.StatusNotFound)

	// Deliveries: required subscription_id, own only, safe fields only.
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/deliveries", tokenA, nil, http.StatusBadRequest)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/deliveries?subscription_id="+subB, tokenA, nil, http.StatusNotFound)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/deliveries?subscription_id="+uuid.NewString(), tokenA, nil, http.StatusNotFound)
	delRawResp, delRaw := call(t, http.MethodGet, "/api/v1/receiver/deliveries?subscription_id="+subA, tokenA, nil, nil)
	if delRawResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver deliveries: %d %s", delRawResp.StatusCode, delRaw)
	}
	delList := decode(t, delRaw)
	delItems := delList["items"].([]any)
	if len(delItems) != 1 {
		t.Fatalf("receiver A deliveries = %d, want 1: %s", len(delItems), delRaw)
	}
	delItem := delItems[0].(map[string]any)
	rxAssertSafeDelivery(t, delRaw, delItem)
	if delItem["id"] != deliveryA1["id"] || delItem["consumer_id"] != consumerA || delItem["subscription_id"] != subA || delItem["event_id"] != ev1 || delItem["status"] != "pending" || delItem["attempt_count"].(float64) != 0 {
		t.Fatalf("receiver delivery = %v", delItem)
	}
	filtered := rxGetJSON(t, "/api/v1/receiver/deliveries?subscription_id="+subA+"&status=acknowledged", tokenA, http.StatusOK)
	if len(filtered["items"].([]any)) != 0 {
		t.Fatalf("status filter leaked non-matching deliveries: %v", filtered)
	}
	byEvent := rxGetJSON(t, "/api/v1/receiver/deliveries?subscription_id="+subA+"&event_id="+ev1, tokenA, http.StatusOK)
	if len(byEvent["items"].([]any)) != 1 {
		t.Fatalf("event filter = %v, want 1", byEvent)
	}
	byOtherEvent := rxGetJSON(t, "/api/v1/receiver/deliveries?subscription_id="+subA+"&event_id="+ev2, tokenA, http.StatusOK)
	if len(byOtherEvent["items"].([]any)) != 0 {
		t.Fatalf("other event filter = %v, want 0", byOtherEvent)
	}
	// Pagination over B's two deliveries.
	page1 := rxGetJSON(t, "/api/v1/receiver/deliveries?subscription_id="+subB+"&limit=1", tokenB, http.StatusOK)
	page1Items := page1["items"].([]any)
	cursor, _ := page1["next_cursor"].(string)
	if len(page1Items) != 1 || cursor == "" {
		t.Fatalf("page1 = %v, want 1 item and next_cursor", page1)
	}
	page2 := rxGetJSON(t, "/api/v1/receiver/deliveries?subscription_id="+subB+"&limit=1&cursor="+url.QueryEscape(cursor), tokenB, http.StatusOK)
	page2Items := page2["items"].([]any)
	if len(page2Items) != 1 || page2Items[0].(map[string]any)["id"] == page1Items[0].(map[string]any)["id"] {
		t.Fatalf("page2 = %v, want the other delivery", page2)
	}
	if _, hasNext := page2["next_cursor"]; hasNext {
		t.Fatalf("page2 unexpectedly has next_cursor: %v", page2)
	}

	// Events: only events with an own delivery; UI fields only.
	evRawResp, evRaw := call(t, http.MethodGet, "/api/v1/receiver/events/"+ev1, tokenA, nil, nil)
	if evRawResp.StatusCode != http.StatusOK {
		t.Fatalf("receiver event: %d %s", evRawResp.StatusCode, evRaw)
	}
	evBody := decode(t, evRaw)
	for _, forbidden := range []string{"payload", "source_id", "external_id", "cloudevent"} {
		if _, present := evBody[forbidden]; present {
			t.Fatalf("receiver event leaked %q: %s", forbidden, evRaw)
		}
	}
	if evBody["id"] != ev1 || evBody["type"] != "deploy.finished" || evBody["subject"] != "secret-subject" || evBody["occurred_at"] == nil || evBody["received_at"] == nil {
		t.Fatalf("receiver event = %s", evRaw)
	}
	rxGetJSON(t, "/api/v1/receiver/events/"+ev1, tokenB, http.StatusOK)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/events/"+ev2, tokenA, nil, http.StatusNotFound)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/events/"+evOther, tokenA, nil, http.StatusNotFound)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/events/"+uuid.NewString(), tokenA, nil, http.StatusNotFound)

	// Receiver credentials are rejected by management, legacy delivery APIs and MCP.
	for _, denied := range []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, "/api/v1/consumers", nil},
		{http.MethodPost, "/api/v1/deliveries/claim", map[string]any{"consumer_id": consumerA}},
		{http.MethodGet, "/api/v1/deliveries/stream?consumer_id=" + consumerA, nil},
		{http.MethodGet, "/api/v1/subscriptions", nil},
		{http.MethodPost, "/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}},
	} {
		_, body := rxExpectProblem(t, denied.method, denied.path, tokenA, denied.body, http.StatusUnauthorized)
		if strings.Contains(string(body), tokenA) {
			t.Fatalf("%s %s leaked receiver token in error: %s", denied.method, denied.path, body)
		}
	}

	// Management credentials (API key) and unknown credentials are rejected by /receiver.
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver", adminToken, nil, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/claim", adminToken, map[string]any{"wait_seconds": 0}, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver", "", nil, http.StatusUnauthorized)
	_, bogusBody := rxExpectProblem(t, http.MethodGet, "/api/v1/receiver", "rcv_bogus_"+suffix, nil, http.StatusUnauthorized)
	if strings.Contains(string(bogusBody), "rcv_bogus_"+suffix) {
		t.Fatalf("unauthorized error echoed presented token: %s", bogusBody)
	}
}

// TestReceiverClaimAckNackCrossQueue exercises claims, real leases and cross-queue ack/nack rejection.
func TestReceiverClaimAckNackCrossQueue(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "rx-lease-"+suffix)
	consumerA := createConsumerResource(t, "rx-lease-a-"+suffix)
	consumerB := createConsumerResource(t, "rx-lease-b-"+suffix)
	_, tokenA := rxBind(t, consumerA)
	_, tokenB := rxBind(t, consumerB)
	subA := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})
	subB := rxCreateSub(t, consumerB, src.sourceID, map[string]any{"types": []string{"deploy.finished", "deploy.failed"}})

	src.postEvent(t, "e1-"+suffix, "deploy.finished", "")
	src.postEvent(t, "e2-"+suffix, "deploy.failed", "")
	aDeliveries := rxWaitDeliveries(t, subA, 1)
	bDeliveries := rxWaitDeliveries(t, subB, 2)
	events := rxEventsByExternal(t, src.sourceID)
	ev1, ev2 := events["e1-"+suffix], events["e2-"+suffix]
	dA := rxDeliveryForEvent(t, aDeliveries, ev1)
	dB1 := rxDeliveryForEvent(t, bDeliveries, ev1)
	dB2 := rxDeliveryForEvent(t, bDeliveries, ev2)

	// consumer_id is not accepted from the receiver body.
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/claim", tokenA, map[string]any{"consumer_id": consumerB, "wait_seconds": 0}, http.StatusBadRequest)
	for _, d := range rxAllDeliveries(t, "") {
		if (d["id"] == dA["id"] || d["id"] == dB1["id"] || d["id"] == dB2["id"]) && (d["status"] != "pending" || d["attempt_count"].(float64) != 0) {
			t.Fatalf("rejected claim mutated delivery: %v", d)
		}
	}

	claimedA := rxReceiverClaim(t, tokenA, map[string]any{"limit": 10, "wait_seconds": 0})
	if len(claimedA) != 1 {
		t.Fatalf("A claimed %d deliveries, want 1", len(claimedA))
	}
	if claimedA[0]["delivery_id"] != dA["id"] || claimedA[0]["lease_token"] == "" || claimedA[0]["lease_expires_at"] == nil {
		t.Fatalf("A claim item = %v", claimedA[0])
	}
	if ev, ok := claimedA[0]["event"].(map[string]any); !ok || ev["id"] != ev1 {
		t.Fatalf("A claimed event = %v, want %s", claimedA[0]["event"], ev1)
	}
	leaseA := claimedA[0]["lease_token"].(string)

	claimedB := rxReceiverClaim(t, tokenB, map[string]any{"limit": 10, "wait_seconds": 0})
	if len(claimedB) != 2 {
		t.Fatalf("B claimed %d deliveries, want 2", len(claimedB))
	}
	leasesB := map[string]string{}
	for _, it := range claimedB {
		leasesB[it["delivery_id"].(string)] = it["lease_token"].(string)
	}
	leaseB1, ok := leasesB[dB1["id"].(string)]
	if !ok || leasesB[dB2["id"].(string)] == "" || leaseB1 == "" {
		t.Fatalf("B claim items missing expected deliveries: %v", claimedB)
	}

	// Cross-queue ack/nack must be 404 and leave B's leases untouched.
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dB1["id"].(string)+"/ack", tokenA, map[string]any{"lease_token": leaseB1}, http.StatusNotFound)
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dB2["id"].(string)+"/nack", tokenA, map[string]any{"lease_token": leasesB[dB2["id"].(string)], "error": "hijack"}, http.StatusNotFound)
	if got := rxAdminDelivery(t, dB1["id"].(string)); got["status"] != "leased" || got["attempt_count"].(float64) != 1 {
		t.Fatalf("cross-queue ack changed B delivery: %v", got)
	}
	if got := rxAdminDelivery(t, dB2["id"].(string)); got["status"] != "leased" || got["attempt_count"].(float64) != 1 {
		t.Fatalf("cross-queue nack changed B delivery: %v", got)
	}

	// consumer_id in ack/nack bodies is rejected without touching leases.
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dA["id"].(string)+"/ack", tokenA, map[string]any{"lease_token": leaseA, "consumer_id": consumerA}, http.StatusBadRequest)
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dA["id"].(string)+"/nack", tokenA, map[string]any{"lease_token": leaseA, "consumer_id": consumerA}, http.StatusBadRequest)
	if got := rxAdminDelivery(t, dA["id"].(string)); got["status"] != "leased" || got["attempt_count"].(float64) != 1 {
		t.Fatalf("rejected ack/nack changed A delivery: %v", got)
	}

	// Wrong lease token on own delivery is 409.
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dA["id"].(string)+"/ack", tokenA, map[string]any{"lease_token": "wrong-lease"}, http.StatusConflict)
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dA["id"].(string)+"/nack", tokenA, map[string]any{"lease_token": "wrong-lease"}, http.StatusConflict)

	// Ack own delivery returns a safe summary, is idempotent, and rejects unknown ids.
	ackResp, ackData := call(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dA["id"].(string)+"/ack", tokenA, map[string]any{"lease_token": leaseA}, nil)
	if ackResp.StatusCode != http.StatusOK {
		t.Fatalf("ack own delivery: %d %s", ackResp.StatusCode, ackData)
	}
	ackBody := decode(t, ackData)
	rxAssertSafeDelivery(t, ackData, ackBody)
	if ackBody["id"] != dA["id"] || ackBody["status"] != "acknowledged" {
		t.Fatalf("ack response = %s", ackData)
	}
	ackAgain, ackAgainData := call(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dA["id"].(string)+"/ack", tokenA, map[string]any{"lease_token": leaseA}, nil)
	if ackAgain.StatusCode != http.StatusOK || decode(t, ackAgainData)["status"] != "acknowledged" {
		t.Fatalf("idempotent ack: %d %s", ackAgain.StatusCode, ackAgainData)
	}
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+uuid.NewString()+"/ack", tokenA, map[string]any{"lease_token": leaseA}, http.StatusNotFound)

	// NACK own delivery returns a safe summary, schedules retry, and dead-letters after max attempts.
	nackResp, nackData := call(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dB1["id"].(string)+"/nack", tokenB, map[string]any{"lease_token": leaseB1, "error": "busy"}, nil)
	if nackResp.StatusCode != http.StatusOK {
		t.Fatalf("nack own delivery: %d %s", nackResp.StatusCode, nackData)
	}
	nackBody := decode(t, nackData)
	rxAssertSafeDelivery(t, nackData, nackBody)
	if nackBody["id"] != dB1["id"] || nackBody["status"] != "retry" {
		t.Fatalf("nack response = %s", nackData)
	}
	// The retry becomes claimable after backoff; long-poll picks it up.
	reclaimed := rxReceiverClaim(t, tokenB, map[string]any{"limit": 10, "wait_seconds": 3})
	var retryItem map[string]any
	for _, it := range reclaimed {
		if it["delivery_id"] == dB1["id"] {
			retryItem = it
		}
	}
	if retryItem == nil {
		t.Fatalf("nacked delivery was not re-claimed after retry: %v", reclaimed)
	}
	if retryItem["lease_token"] == leaseB1 {
		t.Fatalf("re-claim reused the old lease token")
	}
	deadResp, deadData := call(t, http.MethodPost, "/api/v1/receiver/deliveries/"+dB1["id"].(string)+"/nack", tokenB, map[string]any{"lease_token": retryItem["lease_token"], "error": "still busy"}, nil)
	if deadResp.StatusCode != http.StatusOK {
		t.Fatalf("second nack: %d %s", deadResp.StatusCode, deadData)
	}
	deadBody := decode(t, deadData)
	rxAssertSafeDelivery(t, deadData, deadBody)
	if deadBody["status"] != "dead_letter" || deadBody["attempt_count"].(float64) != 2 {
		t.Fatalf("second nack response = %s", deadData)
	}
	if got := rxAdminDelivery(t, dB1["id"].(string)); got["last_error"] == nil {
		t.Fatalf("admin view should still retain last_error: %v", got)
	}
}

// TestReceiverNewSubscriptionAutoEffective verifies a bound connection covers subscriptions added later.
func TestReceiverNewSubscriptionAutoEffective(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "rx-auto-"+suffix)
	consumerA := createConsumerResource(t, "rx-auto-a-"+suffix)
	connA, tokenA := rxBind(t, consumerA)

	empty := rxGetJSON(t, "/api/v1/receiver/subscriptions", tokenA, http.StatusOK)
	if len(empty["items"].([]any)) != 0 {
		t.Fatalf("expected no subscriptions before creation: %v", empty)
	}
	if items := rxReceiverClaim(t, tokenA, map[string]any{"limit": 10, "wait_seconds": 0}); len(items) != 0 {
		t.Fatalf("expected empty claim before subscriptions: %v", items)
	}

	sub1 := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})
	list := rxGetJSON(t, "/api/v1/receiver/subscriptions", tokenA, http.StatusOK)
	if items := list["items"].([]any); len(items) != 1 || items[0].(map[string]any)["id"] != sub1 {
		t.Fatalf("subscriptions after creation = %v", list)
	}
	src.postEvent(t, "e1-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, sub1, 1)
	claimed := rxReceiverClaim(t, tokenA, map[string]any{"limit": 10, "wait_seconds": 2})
	if len(claimed) != 1 {
		t.Fatalf("claim after subscription creation = %d, want 1", len(claimed))
	}
	ackResp, ackData := call(t, http.MethodPost, "/api/v1/receiver/deliveries/"+claimed[0]["delivery_id"].(string)+"/ack", tokenA, map[string]any{"lease_token": claimed[0]["lease_token"]}, nil)
	if ackResp.StatusCode != http.StatusOK {
		t.Fatalf("ack first delivery: %d %s", ackResp.StatusCode, ackData)
	}

	sub2 := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.failed"}})
	list = rxGetJSON(t, "/api/v1/receiver/subscriptions", tokenA, http.StatusOK)
	if items := list["items"].([]any); len(items) != 2 {
		t.Fatalf("subscriptions after second creation = %v", list)
	}
	src.postEvent(t, "e2-"+suffix, "deploy.failed", "")
	rxWaitDeliveries(t, sub2, 1)
	claimed2 := rxReceiverClaim(t, tokenA, map[string]any{"limit": 10, "wait_seconds": 2})
	if len(claimed2) != 1 {
		t.Fatalf("claim after second subscription = %d, want 1", len(claimed2))
	}
	list2 := rxGetJSON(t, "/api/v1/receiver/deliveries?subscription_id="+sub2, tokenA, http.StatusOK)
	if len(list2["items"].([]any)) != 1 {
		t.Fatalf("deliveries for auto-added subscription = %v", list2)
	}
	recv := rxGetJSON(t, "/api/v1/receiver", tokenA, http.StatusOK)
	if recv["connection_id"] != connA {
		t.Fatalf("binding changed after new subscription: %v", recv)
	}
}

// TestReceiverStreamReconnectAndLongPoll verifies SSE hints, reconnect with the same receiver token,
// and long-poll wake-up.
func TestReceiverStreamReconnectAndLongPoll(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "rx-stream-"+suffix)
	consumerA := createConsumerResource(t, "rx-stream-a-"+suffix)
	_, tokenA := rxBind(t, consumerA)
	subA := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})

	src.postEvent(t, "e1-"+suffix, "deploy.finished", "hidden-subject")
	rxWaitDeliveries(t, subA, 1)

	r1, sr1, cancel1 := openSSE(t, baseURL+"/api/v1/receiver/stream", tokenA)
	if r1.StatusCode != http.StatusOK {
		cancel1()
		_ = r1.Body.Close()
		t.Fatalf("receiver stream status = %d, want 200", r1.StatusCode)
	}
	if ct := r1.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("receiver stream Content-Type = %q", ct)
	}
	if cc := r1.Header.Get("Cache-Control"); cc != "no-store, no-transform" {
		t.Fatalf("receiver stream Cache-Control = %q", cc)
	}
	if xab := r1.Header.Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("receiver stream X-Accel-Buffering = %q", xab)
	}
	hint, ok := readNextSSEEvent(t, sr1, 3*time.Second)
	if !ok || hint.Event != "delivery.available" || hint.Data != "{}" {
		cancel1()
		_ = r1.Body.Close()
		t.Fatalf("receiver stream backlog hint = ok:%v frame:%+v", ok, hint)
	}
	for _, forbidden := range []string{"hidden-subject", tokenA, consumerA} {
		if strings.Contains(hint.Raw, forbidden) {
			t.Fatalf("receiver SSE frame leaked %q: %q", forbidden, hint.Raw)
		}
	}
	cancel1()
	_ = r1.Body.Close()

	// Disconnect does not invalidate the binding: a new event hints on reconnect.
	src.postEvent(t, "e2-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, subA, 2)
	r2, sr2, cancel2 := openSSE(t, baseURL+"/api/v1/receiver/stream", tokenA)
	if r2.StatusCode != http.StatusOK {
		cancel2()
		_ = r2.Body.Close()
		t.Fatalf("reconnected receiver stream status = %d, want 200", r2.StatusCode)
	}
	hint2, ok := readNextSSEEvent(t, sr2, 3*time.Second)
	if !ok || hint2.Event != "delivery.available" {
		cancel2()
		_ = r2.Body.Close()
		t.Fatalf("reconnected stream hint = ok:%v frame:%+v", ok, hint2)
	}
	cancel2()
	_ = r2.Body.Close()

	// Drain backlog with a normal claim (real lease), then ack-less lease stays leased and is not claimable again.
	backlog := rxReceiverClaim(t, tokenA, map[string]any{"limit": 10, "wait_seconds": 0})
	if len(backlog) != 2 {
		t.Fatalf("backlog claim = %d, want 2", len(backlog))
	}
	for _, it := range backlog {
		if it["lease_token"] == "" {
			t.Fatalf("claim item has empty lease token: %v", it)
		}
	}
	if again := rxReceiverClaim(t, tokenA, map[string]any{"limit": 10, "wait_seconds": 0}); len(again) != 0 {
		t.Fatalf("leased deliveries were claimed twice: %v", again)
	}

	// Long poll wakes up when a new event arrives instead of waiting the full wait_seconds.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	start := time.Now()
	resultCh := make(chan rxAsyncResult, 1)
	go func() {
		resultCh <- rxDoAsync(ctx, http.MethodPost, "/api/v1/receiver/claim", tokenA, map[string]any{"limit": 10, "wait_seconds": 8})
	}()
	time.Sleep(250 * time.Millisecond)
	src.postEvent(t, "e3-"+suffix, "deploy.finished", "third")
	var res rxAsyncResult
	select {
	case res = <-resultCh:
	case <-time.After(6 * time.Second):
		cancel()
		t.Fatal("long-poll claim did not return after a matching event arrived")
	}
	elapsed := time.Since(start)
	if res.err != nil || res.status != http.StatusOK {
		t.Fatalf("long-poll claim: status=%d err=%v body=%s", res.status, res.err, res.body)
	}
	if elapsed >= 5*time.Second {
		t.Fatalf("long-poll took %s, expected to wake before wait_seconds", elapsed)
	}
	var polled struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(res.body, &polled); err != nil || len(polled.Items) != 1 {
		t.Fatalf("long-poll body = %s (err %v)", res.body, err)
	}
	ev3 := rxEventsByExternal(t, src.sourceID)["e3-"+suffix]
	if ev3 == "" {
		t.Fatal("missing e3 event")
	}
	if ev, _ := polled.Items[0]["event"].(map[string]any); ev["id"] != ev3 {
		t.Fatalf("long-poll event = %v, want %s", polled.Items[0]["event"], ev3)
	}
}

// TestReceiverRevokeClosesStreamAndLongPoll verifies revocation and consumer disabling stop all receiver access,
// close existing streams within one heartbeat, end in-flight long polls, and leave resources intact.
func TestReceiverRevokeClosesStreamAndLongPoll(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "rx-revoke-"+suffix)
	consumerA := createConsumerResource(t, "rx-revoke-a-"+suffix)
	consumerB := createConsumerResource(t, "rx-revoke-b-"+suffix)
	consumerC := createConsumerResource(t, "rx-revoke-c-"+suffix)
	connA, tokenA := rxBind(t, consumerA)
	connB, tokenB := rxBind(t, consumerB)
	connC, tokenC := rxBind(t, consumerC)
	subA := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})

	// A acknowledges one delivery before revocation; it must remain acknowledged afterwards.
	src.postEvent(t, "e1-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, subA, 1)
	claimed := rxReceiverClaim(t, tokenA, map[string]any{"limit": 10, "wait_seconds": 0})
	if len(claimed) != 1 {
		t.Fatalf("A claim = %d, want 1", len(claimed))
	}
	delA1 := claimed[0]["delivery_id"].(string)
	ackResp, ackData := call(t, http.MethodPost, "/api/v1/receiver/deliveries/"+delA1+"/ack", tokenA, map[string]any{"lease_token": claimed[0]["lease_token"]}, nil)
	if ackResp.StatusCode != http.StatusOK {
		t.Fatalf("ack before revoke: %d %s", ackResp.StatusCode, ackData)
	}

	// A second pending delivery makes the SSE stream emit a backlog hint, then revocation must close it.
	src.postEvent(t, "e2-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, subA, 2)
	rA, srA, cancelA := openSSE(t, baseURL+"/api/v1/receiver/stream", tokenA)
	defer cancelA()
	defer rA.Body.Close()
	if rA.StatusCode != http.StatusOK {
		t.Fatalf("A stream before revoke = %d, want 200", rA.StatusCode)
	}
	if hint, ok := readNextSSEEvent(t, srA, 3*time.Second); !ok || hint.Event != "delivery.available" {
		t.Fatalf("A stream backlog hint = ok:%v frame:%+v", ok, hint)
	}
	rxRevokeConnection(t, consumerA, connA)
	rxWaitSSEClosed(t, srA, 17*time.Second)

	// After revocation every receiver call fails with 401 and no token echo.
	for _, tc := range []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, "/api/v1/receiver", nil},
		{http.MethodGet, "/api/v1/receiver/subscriptions", nil},
		{http.MethodGet, "/api/v1/receiver/deliveries?subscription_id=" + subA, nil},
		{http.MethodPost, "/api/v1/receiver/claim", map[string]any{"wait_seconds": 0}},
	} {
		_, body := rxExpectProblem(t, tc.method, tc.path, tokenA, tc.body, http.StatusUnauthorized)
		if strings.Contains(string(body), tokenA) {
			t.Fatalf("revoked receiver error leaked token: %s", body)
		}
	}
	rDenied, srDenied, cancelDenied := openSSE(t, baseURL+"/api/v1/receiver/stream", tokenA)
	if rDenied.StatusCode != http.StatusUnauthorized {
		cancelDenied()
		_ = rDenied.Body.Close()
		t.Fatalf("revoked receiver stream status = %d, want 401", rDenied.StatusCode)
	}
	_ = srDenied
	cancelDenied()
	_ = rDenied.Body.Close()

	// Revocation keeps resources and already received deliveries.
	if got := rxAdminDelivery(t, delA1); got["status"] != "acknowledged" || got["acked_at"] == nil {
		t.Fatalf("revocation changed acknowledged delivery: %v", got)
	}
	rxGetJSON(t, "/api/v1/subscriptions/"+subA, adminToken, http.StatusOK)
	if got := len(rxAllDeliveries(t, "&subscription_id="+subA)); got != 2 {
		t.Fatalf("revocation removed deliveries: got %d, want 2", got)
	}
	connList := rxGetJSON(t, "/api/v1/consumers/"+consumerA+"/connections", adminToken, http.StatusOK)
	var revokedSeen bool
	for _, it := range connList["items"].([]any) {
		m := it.(map[string]any)
		if m["id"] == connA && m["status"] == "revoked" && m["revoked_at"] != nil {
			revokedSeen = true
		}
	}
	if !revokedSeen {
		t.Fatalf("connection list missing revoked connection %s: %v", connA, connList)
	}

	// B: an in-flight long poll ends with 401 promptly after revocation and does not lease anything.
	subB := rxCreateSub(t, consumerB, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	resultCh := make(chan rxAsyncResult, 1)
	go func() {
		resultCh <- rxDoAsync(ctx, http.MethodPost, "/api/v1/receiver/claim", tokenB, map[string]any{"limit": 10, "wait_seconds": 8})
	}()
	time.Sleep(400 * time.Millisecond)
	rxRevokeConnection(t, consumerB, connB)
	var res rxAsyncResult
	select {
	case res = <-resultCh:
	case <-time.After(4 * time.Second):
		cancel()
		t.Fatal("in-flight long poll did not end promptly after revocation")
	}
	if res.err != nil || res.status != http.StatusUnauthorized {
		t.Fatalf("revoked long poll = status %d err %v body %s, want 401", res.status, res.err, res.body)
	}
	if !strings.Contains(res.header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("revoked long poll Content-Type = %q", res.header.Get("Content-Type"))
	}
	// Events dispatched after revocation stay pending and are never leased.
	src.postEvent(t, "e3-"+suffix, "deploy.finished", "")
	bDeliveries := rxWaitDeliveries(t, subB, 1)
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/claim", tokenB, map[string]any{"wait_seconds": 0}, http.StatusUnauthorized)
	for _, d := range bDeliveries {
		got := rxAdminDelivery(t, d["id"].(string))
		if got["status"] != "pending" || got["attempt_count"].(float64) != 0 || got["lease_token"] != nil {
			t.Fatalf("revoked consumer lease changed after revoke: %v", got)
		}
	}

	// C: disabling the consumer rejects every receiver request as well.
	subC := rxCreateSub(t, consumerC, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})
	_ = subC
	disableResp, disableData := call(t, http.MethodPatch, "/api/v1/consumers/"+consumerC, adminToken, map[string]any{"status": "disabled"}, nil)
	if disableResp.StatusCode != http.StatusOK {
		t.Fatalf("disable consumer: %d %s", disableResp.StatusCode, disableData)
	}
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver", tokenC, nil, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/claim", tokenC, map[string]any{"wait_seconds": 0}, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/subscriptions", tokenC, nil, http.StatusUnauthorized)
	rC, _, cancelC := openSSE(t, baseURL+"/api/v1/receiver/stream", tokenC)
	if rC.StatusCode != http.StatusUnauthorized {
		cancelC()
		_ = rC.Body.Close()
		t.Fatalf("disabled consumer stream status = %d, want 401", rC.StatusCode)
	}
	cancelC()
	_ = rC.Body.Close()
	// The connection is still active in metadata, so the token remains bound to an unusable consumer.
	connCList := rxGetJSON(t, "/api/v1/consumers/"+consumerC+"/connections", adminToken, http.StatusOK)
	if items := connCList["items"].([]any); len(items) != 1 || items[0].(map[string]any)["id"] != connC || items[0].(map[string]any)["status"] != "active" {
		t.Fatalf("disabled consumer connection metadata changed: %v", connCList)
	}
}

// TestReceiverOwnSubscriptionPauseAndDelete verifies pause stops only future matching for that subscription
// and delete removes only that subscription and its deliveries.
func TestReceiverOwnSubscriptionPauseAndDelete(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "rx-pause-"+suffix)
	consumerA := createConsumerResource(t, "rx-pause-a-"+suffix)
	consumerB := createConsumerResource(t, "rx-pause-b-"+suffix)
	_, tokenA := rxBind(t, consumerA)
	_, tokenB := rxBind(t, consumerB)
	subA := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})
	subB := rxCreateSub(t, consumerB, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})

	src.postEvent(t, "e1-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, subA, 1)
	rxWaitDeliveries(t, subB, 1)

	// Pause own subscription: only enabled changes.
	patchResp, patchData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subA, tokenA, map[string]any{"enabled": false}, nil)
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("pause subscription: %d %s", patchResp.StatusCode, patchData)
	}
	paused := decode(t, patchData)
	if paused["enabled"] != false || paused["id"] != subA || paused["consumer_id"] != consumerA || paused["scope_mode"] != "current" {
		t.Fatalf("paused subscription = %s", patchData)
	}
	if types, ok := paused["filter"].(map[string]any)["types"].([]any); !ok || len(types) != 1 || types[0] != "deploy.finished" {
		t.Fatalf("pause changed filter: %s", patchData)
	}
	// Another receiver cannot pause or resume it.
	rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subA, tokenB, map[string]any{"enabled": true}, http.StatusNotFound)

	src.postEvent(t, "e2-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, subB, 2)
	time.Sleep(600 * time.Millisecond)
	if got := len(rxAllDeliveries(t, "&subscription_id="+subA)); got != 1 {
		t.Fatalf("paused subscription received new deliveries: %d", got)
	}

	// Resume: future matching works again.
	resp, data := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subA, tokenA, map[string]any{"enabled": true}, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["enabled"] != true {
		t.Fatalf("resume subscription: %d %s", resp.StatusCode, data)
	}
	src.postEvent(t, "e3-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, subA, 2)
	rxWaitDeliveries(t, subB, 3)

	// Delete own subscription: only it and its deliveries disappear.
	delResp, delData := call(t, http.MethodDelete, "/api/v1/receiver/subscriptions/"+subA, tokenA, nil, nil)
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete own subscription: %d %s", delResp.StatusCode, delData)
	}
	rxExpectProblem(t, http.MethodGet, "/api/v1/subscriptions/"+subA, adminToken, nil, http.StatusNotFound)
	if got := len(rxAllDeliveries(t, "&subscription_id="+subA)); got != 0 {
		t.Fatalf("deleted subscription still has %d deliveries", got)
	}
	if got := len(rxAllDeliveries(t, "&subscription_id="+subB)); got != 3 {
		t.Fatalf("other consumer deliveries changed: %d, want 3", got)
	}
	rxGetJSON(t, "/api/v1/subscriptions/"+subB, adminToken, http.StatusOK)
	rxGetJSON(t, "/api/v1/sources/"+src.sourceID, adminToken, http.StatusOK)
	listB := rxGetJSON(t, "/api/v1/receiver/subscriptions", tokenB, http.StatusOK)
	if items := listB["items"].([]any); len(items) != 1 || items[0].(map[string]any)["id"] != subB {
		t.Fatalf("other consumer subscriptions changed: %v", listB)
	}
	rxExpectProblem(t, http.MethodGet, "/api/v1/receiver/subscriptions/"+subA, tokenA, nil, http.StatusNotFound)
}

// TestReceiverForbiddenOperations verifies receivers cannot create subscriptions, replay, change rules or scope,
// and that rejected requests leave admin-visible targets unchanged.
func TestReceiverForbiddenOperations(t *testing.T) {
	suffix := uuid.NewString()[:8]
	src := rxSource(t, "rx-forbid-"+suffix)
	consumerA := createConsumerResource(t, "rx-forbid-a-"+suffix)
	consumerB := createConsumerResource(t, "rx-forbid-b-"+suffix)
	_, tokenA := rxBind(t, consumerA)
	_, tokenB := rxBind(t, consumerB)
	subA := rxCreateSub(t, consumerA, src.sourceID, map[string]any{"types": []string{"deploy.finished"}})
	subB := rxCreateSub(t, consumerB, src.sourceID, map[string]any{"types": []string{"deploy.failed"}})

	listB := rxGetJSON(t, "/api/v1/receiver/subscriptions", tokenB, http.StatusOK)
	if items := listB["items"].([]any); len(items) != 1 || items[0].(map[string]any)["id"] != subB {
		t.Fatalf("receiver B subscriptions = %v, want only %s", listB, subB)
	}

	src.postEvent(t, "e1-"+suffix, "deploy.finished", "")
	rxWaitDeliveries(t, subA, 1)
	rxWaitDeliveries(t, subB, 0)
	itemsA := rxWaitDeliveries(t, subA, 1)
	deliveryA := itemsA[0]
	events := rxEventsByExternal(t, src.sourceID)
	ev1 := events["e1-"+suffix]

	adminSubBefore := rxGetJSON(t, "/api/v1/subscriptions/"+subA, adminToken, http.StatusOK)

	badPatches := []any{
		map[string]any{"enabled": false, "filter": map[string]any{"types": []string{"*"}}},
		map[string]any{"enabled": false, "scope_mode": "current"},
		map[string]any{"enabled": false, "consumer_id": consumerB},
		map[string]any{"enabled": false, "upgrade_scope": true},
		map[string]any{},
		map[string]any{"enabled": "false"},
		`{"enabled": false, "filter":`,
	}
	for i, body := range badPatches {
		rxExpectProblem(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subA, tokenA, body, http.StatusBadRequest)
		after := rxGetJSON(t, "/api/v1/subscriptions/"+subA, adminToken, http.StatusOK)
		if after["enabled"] != adminSubBefore["enabled"] || after["consumer_id"] != adminSubBefore["consumer_id"] || after["scope_mode"] != adminSubBefore["scope_mode"] {
			t.Fatalf("rejected patch %d mutated subscription: before=%v after=%v", i, adminSubBefore, after)
		}
		beforeFilter, _ := json.Marshal(adminSubBefore["filter"])
		afterFilter, _ := json.Marshal(after["filter"])
		if string(beforeFilter) != string(afterFilter) {
			t.Fatalf("rejected patch %d mutated filter: before=%s after=%s", i, beforeFilter, afterFilter)
		}
	}

	// Receiver cannot create subscriptions or replay deliveries/events.
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/subscriptions", tokenA, map[string]any{"consumer_id": consumerA, "source_id": src.sourceID, "filter": map[string]any{}}, http.StatusNotFound)
	adminSubs := rxGetJSON(t, "/api/v1/subscriptions?consumer_id="+consumerA, adminToken, http.StatusOK)
	if len(adminSubs["items"].([]any)) != 1 {
		t.Fatalf("receiver-created subscription appeared: %v", adminSubs)
	}
	rxExpectProblem(t, http.MethodPost, "/api/v1/deliveries/"+deliveryA["id"].(string)+"/replay", tokenA, nil, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodPost, "/api/v1/events/"+ev1+"/replay", tokenA, map[string]any{"subscription_id": subA}, http.StatusUnauthorized)
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/deliveries/"+deliveryA["id"].(string)+"/replay", tokenA, nil, http.StatusNotFound)
	if got := rxAdminDelivery(t, deliveryA["id"].(string)); got["status"] != "pending" || got["attempt_count"].(float64) != 0 {
		t.Fatalf("rejected replay mutated delivery: %v", got)
	}

	// Cross-consumer delete is denied and target is unchanged.
	rxExpectProblem(t, http.MethodDelete, "/api/v1/receiver/subscriptions/"+subB, tokenA, nil, http.StatusNotFound)
	adminSubB := rxGetJSON(t, "/api/v1/subscriptions/"+subB, adminToken, http.StatusOK)
	if adminSubB["id"] != subB || adminSubB["consumer_id"] != consumerB {
		t.Fatalf("cross-consumer delete mutated target: %v", adminSubB)
	}

	// Passing another consumer_id in query or body never widens scope.
	resp, data := call(t, http.MethodGet, "/api/v1/receiver/subscriptions?consumer_id="+consumerB, tokenA, nil, nil)
	if resp.StatusCode == http.StatusOK {
		for _, it := range decode(t, data)["items"].([]any) {
			if it.(map[string]any)["consumer_id"] != consumerA || it.(map[string]any)["id"] == subB {
				t.Fatalf("receiver query leaked another consumer's subscription: %s", data)
			}
		}
	} else if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("receiver subscriptions with foreign consumer_id = %d %s", resp.StatusCode, data)
	}
	rxExpectProblem(t, http.MethodPost, "/api/v1/receiver/claim", tokenA, map[string]any{"consumer_id": consumerB, "wait_seconds": 0}, http.StatusBadRequest)
	if got := rxAdminDelivery(t, deliveryA["id"].(string)); got["status"] != "pending" || got["attempt_count"].(float64) != 0 {
		t.Fatalf("rejected claim mutated delivery: %v", got)
	}

	// A valid enabled-only patch still works and touches nothing else.
	okResp, okData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subA, tokenA, map[string]any{"enabled": false}, nil)
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("valid pause: %d %s", okResp.StatusCode, okData)
	}
	restored, restoredData := call(t, http.MethodPatch, "/api/v1/receiver/subscriptions/"+subA, tokenA, map[string]any{"enabled": true}, nil)
	if restored.StatusCode != http.StatusOK || decode(t, restoredData)["enabled"] != true {
		t.Fatalf("valid resume: %d %s", restored.StatusCode, restoredData)
	}
}
