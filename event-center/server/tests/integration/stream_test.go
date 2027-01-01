package integration

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/app"
	"github.com/czllo/event-center/server/internal/config"
)

type sseFrame struct {
	Event string
	Data  string
	ID    string
	Raw   string
}

type sseReader struct {
	events chan sseFrame
	done   chan struct{}
}

func openSSE(t *testing.T, url, token string) (*http.Response, *sseReader, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := (&http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}).Do(req)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	sr := &sseReader{
		events: make(chan sseFrame, 32),
		done:   make(chan struct{}),
	}
	if resp.StatusCode == http.StatusOK {
		br := bufio.NewReader(resp.Body)
		go func() {
			defer close(sr.done)
			var cur sseFrame
			var raw strings.Builder
			var dataLines []string
			for {
				line, err := br.ReadString('\n')
				if err != nil {
					return
				}
				raw.WriteString(line)
				trimmed := strings.TrimRight(line, "\r\n")
				if trimmed == "" {
					if cur.Event != "" || len(dataLines) > 0 || cur.ID != "" {
						cur.Data = strings.Join(dataLines, "\n")
						cur.Raw = raw.String()
						sr.events <- cur
						cur = sseFrame{}
						raw.Reset()
						dataLines = nil
					}
					continue
				}
				if strings.HasPrefix(trimmed, ":") {
					continue
				}
				if v, ok := strings.CutPrefix(trimmed, "event:"); ok {
					cur.Event = strings.TrimPrefix(v, " ")
				} else if v, ok := strings.CutPrefix(trimmed, "data:"); ok {
					dataLines = append(dataLines, strings.TrimPrefix(v, " "))
				} else if v, ok := strings.CutPrefix(trimmed, "id:"); ok {
					cur.ID = strings.TrimPrefix(v, " ")
				}
			}
		}()
	} else {
		close(sr.done)
	}
	return resp, sr, cancel
}

func readNextSSEEvent(t *testing.T, sr *sseReader, timeout time.Duration) (sseFrame, bool) {
	t.Helper()
	select {
	case f := <-sr.events:
		return f, true
	case <-sr.done:
		select {
		case f := <-sr.events:
			return f, true
		default:
			return sseFrame{}, false
		}
	case <-time.After(timeout):
		return sseFrame{}, false
	}
}

func seedStreamDelivery(t *testing.T, consumerID uuid.UUID, status string, attemptCount, maxAttempts int, nextAttemptAt time.Time, leaseExpiresAt *time.Time, sourceName string) (sourceID, eventID, deliveryID uuid.UUID) {
	t.Helper()
	sourceID = uuid.New()
	eventID = uuid.New()
	subID := uuid.New()
	deliveryID = uuid.New()
	_, err := testApp.Pool().Exec(t.Context(),
		`INSERT INTO sources(id, name, kind, provider, status) VALUES($1, $2, 'webhook', 'generic', 'active')`,
		sourceID, sourceName,
	)
	if err != nil {
		t.Fatalf("insert source: %v", err)
	}
	_, err = testApp.Pool().Exec(t.Context(),
		`INSERT INTO subscriptions(id, consumer_id, source_id, title, enabled, filter) VALUES($1, $2, $3, 'Stream subscription', true, '{}'::jsonb)`,
		subID, consumerID, sourceID,
	)
	if err != nil {
		t.Fatalf("insert sub: %v", err)
	}
	_, err = testApp.Pool().Exec(t.Context(),
		`INSERT INTO events(id, source_id, external_id, type, subject, payload, source_uri, occurred_at) VALUES($1, $2, $3, 'custom.ping', 'secret-subject', '{"secret":"do-not-leak"}'::jsonb, 'urn:test', now())`,
		eventID, sourceID, uuid.NewString(),
	)
	if err != nil {
		t.Fatalf("insert event: %v", err)
	}
	var leaseToken *string
	if status == "leased" {
		tok := "lease-secret-token"
		leaseToken = &tok
	}
	_, err = testApp.Pool().Exec(t.Context(),
		`INSERT INTO deliveries(id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, lease_token, lease_expires_at)
		 VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		deliveryID, subID, consumerID, eventID, status, attemptCount, maxAttempts, nextAttemptAt, leaseToken, leaseExpiresAt,
	)
	if err != nil {
		t.Fatalf("insert delivery: %v", err)
	}
	return sourceID, eventID, deliveryID
}

func TestStreamOpen(t *testing.T) {
	suffix := uuid.NewString()[:8]
	c1IDStr, c1Key := createConsumer(t, "stream-open-c1-"+suffix)
	c2IDStr, c2Key := createConsumer(t, "stream-open-c2-"+suffix)
	cDisIDStr, cDisKey := createConsumer(t, "stream-open-dis-"+suffix)
	c1ID := uuid.MustParse(c1IDStr)

	// Disable cDis consumer.
	resp, data := call(t, http.MethodPatch, "/api/v1/consumers/"+cDisIDStr, adminToken, map[string]any{"status": "disabled"}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("disable consumer: %d %s", resp.StatusCode, data)
	}

	// Keys without deliveries:consume scope.
	_, noScopeKey := issueAPIKey(t, "no-scope-"+suffix, "events:read")
	_, managementKey := issueAPIKey(t, "management-only-"+suffix, "events:read", "keys:manage")

	// Denial checks: missing credentials, missing consumer_id, management-only key, disabled consumer, insufficient scope.
	denials := []struct {
		name string
		path string
		tok  string
		want int
	}{
		{"missing credentials", streamPath(c1IDStr), "", http.StatusUnauthorized},
		{"missing consumer_id", "/api/v1/deliveries/stream", c1Key, http.StatusBadRequest},
		{"management-only key", streamPath(c1IDStr), managementKey, http.StatusForbidden},
		{"disabled consumer", streamPath(cDisIDStr), cDisKey, http.StatusForbidden},
		{"insufficient scope", streamPath(c1IDStr), noScopeKey, http.StatusForbidden},
	}
	for _, tc := range denials {
		r, body := call(t, http.MethodGet, tc.path, tc.tok, nil, nil)
		if r.StatusCode != tc.want {
			t.Fatalf("%s: got %d (%s), want %d", tc.name, r.StatusCode, body, tc.want)
		}
	}

	// Seed due pending, due retry, and expired lease deliveries for c1; nothing for c2.
	past := time.Now().UTC().Add(-time.Minute)
	_, _, dPending := seedStreamDelivery(t, c1ID, "pending", 0, 3, past, nil, "src-pending-"+suffix)
	_, _, dRetry := seedStreamDelivery(t, c1ID, "retry", 1, 3, past, nil, "src-retry-"+suffix)
	expired := time.Now().UTC().Add(-10 * time.Second)
	_, _, dExpired := seedStreamDelivery(t, c1ID, "leased", 1, 3, past, &expired, "src-expired-"+suffix)

	// Selecting c2's queue does not expose c1's backlog.
	r2, br2, cancel2 := openSSE(t, baseURL+streamPath(c2IDStr), c2Key)
	if r2.StatusCode != http.StatusOK {
		t.Fatalf("c2 stream status = %d, want 200", r2.StatusCode)
	}
	if frame, ok := readNextSSEEvent(t, br2, 300*time.Millisecond); ok {
		t.Fatalf("c2 queue must receive no c1 hint, got %+v", frame)
	}
	cancel2()
	_ = r2.Body.Close()

	// Any deliveries:consume key can select any active consumer, including another consumer's queue.
	rCross, brCross, cancelCross := openSSE(t, baseURL+streamPath(c1IDStr), c2Key)
	if rCross.StatusCode != http.StatusOK {
		t.Fatalf("cross-consumer stream status = %d, want 200", rCross.StatusCode)
	}
	if f, ok := readNextSSEEvent(t, brCross, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("c2 key selecting c1 queue missed backlog hint, got ok=%v frame=%+v", ok, f)
	}
	cancelCross()
	_ = rCross.Body.Close()

	// c1 opens stream and immediately gets opening comment + delivery.available with empty JSON data.
	r1, br1, cancel1 := openSSE(t, baseURL+streamPath(c1IDStr), c1Key)
	defer cancel1()
	defer r1.Body.Close()
	if r1.StatusCode != http.StatusOK {
		t.Fatalf("c1 stream status = %d, want 200", r1.StatusCode)
	}
	if ct := r1.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if cc := r1.Header.Get("Cache-Control"); cc != "no-store, no-transform" {
		t.Fatalf("Cache-Control = %q, want no-store, no-transform", cc)
	}
	if xab := r1.Header.Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("X-Accel-Buffering = %q, want no", xab)
	}
	frame, ok := readNextSSEEvent(t, br1, 2*time.Second)
	if !ok {
		t.Fatal("expected delivery.available hint for pre-existing backlog")
	}
	if frame.Event != "delivery.available" || frame.Data != "{}" || frame.ID != "" {
		t.Fatalf("unexpected SSE frame: %+v", frame)
	}
	for _, forbidden := range []string{"do-not-leak", "secret-subject", "lease-secret-token", c1IDStr, c1Key} {
		if strings.Contains(frame.Raw, forbidden) {
			t.Fatalf("SSE frame leaked %q: %q", forbidden, frame.Raw)
		}
	}

	// Opening the stream must not lock, lease, or change attempt_count.
	for _, tc := range []struct {
		id      uuid.UUID
		status  string
		attempt int
	}{
		{dPending, "pending", 0},
		{dRetry, "retry", 1},
		{dExpired, "leased", 1},
	} {
		var st string
		var att int
		if err := testApp.Pool().QueryRow(t.Context(), `SELECT status, attempt_count FROM deliveries WHERE id = $1`, tc.id).Scan(&st, &att); err != nil {
			t.Fatal(err)
		}
		if st != tc.status || att != tc.attempt {
			t.Fatalf("delivery %s mutated on stream open: status=%s attempt=%d, want %s/%d", tc.id, st, att, tc.status, tc.attempt)
		}
	}

	// Also verify due retry and expired lease independently trigger readiness when pending is absent.
	c3IDStr, c3Key := createConsumer(t, "stream-open-retry-"+suffix)
	seedStreamDelivery(t, uuid.MustParse(c3IDStr), "retry", 1, 3, past, nil, "src-only-retry-"+suffix)
	r3, br3, cancel3 := openSSE(t, baseURL+streamPath(c3IDStr), c3Key)
	defer cancel3()
	defer r3.Body.Close()
	if f, ok := readNextSSEEvent(t, br3, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected hint for due retry backlog, got ok=%v frame=%+v", ok, f)
	}

	c4IDStr, c4Key := createConsumer(t, "stream-open-expired-"+suffix)
	seedStreamDelivery(t, uuid.MustParse(c4IDStr), "leased", 1, 3, past, &expired, "src-only-exp-"+suffix)
	r4, br4, cancel4 := openSSE(t, baseURL+streamPath(c4IDStr), c4Key)
	defer cancel4()
	defer r4.Body.Close()
	if f, ok := readNextSSEEvent(t, br4, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected hint for expired lease backlog, got ok=%v frame=%+v", ok, f)
	}
}

func TestStreamSameKeySelectsMultipleConsumers(t *testing.T) {
	suffix := uuid.NewString()[:8]
	c1IDStr := createConsumerResource(t, "stream-shared-c1-"+suffix)
	c2IDStr := createConsumerResource(t, "stream-shared-c2-"+suffix)
	_, sharedKey := issueAPIKey(t, "stream-shared-"+suffix, "deliveries:consume")

	past := time.Now().UTC().Add(-time.Minute)
	seedStreamDelivery(t, uuid.MustParse(c1IDStr), "pending", 0, 3, past, nil, "src-shared-c1-"+suffix)
	seedStreamDelivery(t, uuid.MustParse(c2IDStr), "pending", 0, 3, past, nil, "src-shared-c2-"+suffix)

	for _, tc := range []struct {
		name       string
		consumerID string
	}{
		{"c1", c1IDStr},
		{"c2", c2IDStr},
	} {
		r, br, cancel := openSSE(t, baseURL+streamPath(tc.consumerID), sharedKey)
		if r.StatusCode != http.StatusOK {
			cancel()
			_ = r.Body.Close()
			t.Fatalf("%s stream with shared key = %d, want 200", tc.name, r.StatusCode)
		}
		if f, ok := readNextSSEEvent(t, br, 2*time.Second); !ok || f.Event != "delivery.available" {
			cancel()
			_ = r.Body.Close()
			t.Fatalf("%s stream with shared key missed hint, got ok=%v frame=%+v", tc.name, ok, f)
		}
		cancel()
		_ = r.Body.Close()
	}
}

func startSecondAppInstance(t *testing.T) (*app.App, *httptest.Server) {
	t.Helper()
	dsn, err := testApp.Pool().Config().ConnString(), error(nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		Env: "test", HTTPAddr: "127.0.0.1:0", DatabaseURL: dsn, MasterKey: bytes.Repeat([]byte{7}, 32),
		PublicBaseURL: "https://events.test", LeaseTTL: 3 * time.Second, MaxAttempts: 2, RetryBase: 200 * time.Millisecond, RetryMax: 500 * time.Millisecond,
		ClaimDefaultWait: 500 * time.Millisecond, ClaimMaxWait: 5 * time.Second, ClaimDefaultLimit: 10, ClaimMaxLimit: 100, BodyLimitBytes: 4096,
		AcknowledgedRetention: 24 * time.Hour, GitHubAPIBaseURL: fakeGH.URL, WatcherPollInterval: 200 * time.Millisecond, CleanupInterval: time.Hour,
		ShutdownTimeout: 2 * time.Second, LogLevel: "error", RequestValidationEnabled: true,
	}
	ctx, cancel := context.WithCancel(context.Background())
	inst, err := app.New(ctx, cfg, zap.NewNop())
	if err != nil {
		cancel()
		t.Fatalf("second app instance: %v", err)
	}
	srv := httptest.NewServer(inst.Handler())
	t.Cleanup(func() {
		cancel()
		inst.Close()
		srv.Close()
	})
	return inst, srv
}

func TestStreamCommit(t *testing.T) {
	suffix := uuid.NewString()[:8]
	instB, srvB := startSecondAppInstance(t)
	_ = instB

	c1IDStr, c1Key := createConsumer(t, "stream-commit-c1-"+suffix)
	c2IDStr, c2Key := createConsumer(t, "stream-commit-c2-"+suffix)
	c1ID := uuid.MustParse(c1IDStr)
	_ = c2IDStr

	// Create a generic webhook source and subscribe c1 only.
	src := createSource(t, map[string]any{
		"name": "commit-hook-" + suffix, "kind": "webhook", "provider": "generic",
		"config": map[string]any{"verification_type": "hmac_sha256"},
	})
	srcID := src["source"].(map[string]any)["id"].(string)
	hookSecret := src["webhook_secret"].(string)
	hookURL := src["webhook"].(map[string]any)["url"].(string)
	hookPath := strings.TrimPrefix(hookURL, "https://events.test")
	resp, data := call(t, http.MethodPost, "/api/v1/subscriptions", adminToken, map[string]any{
		"consumer_id": c1IDStr, "source_id": srcID, "title": "Stream subscription",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create sub: %d %s", resp.StatusCode, data)
	}

	// Open empty streams for c1 and c2 on instance A.
	r1, br1, cancel1 := openSSE(t, baseURL+streamPath(c1IDStr), c1Key)
	defer r1.Body.Close()
	defer cancel1()
	r2, br2, cancel2 := openSSE(t, baseURL+streamPath(c2IDStr), c2Key)
	defer r2.Body.Close()
	defer cancel2()
	if r1.StatusCode != http.StatusOK || r2.StatusCode != http.StatusOK {
		t.Fatalf("open streams: r1=%d r2=%d", r1.StatusCode, r2.StatusCode)
	}

	// Signed webhook on instance B creates a delivery -> c1 on instance A receives hint; c2 does not.
	payload := []byte(`{"id":"evt-1-` + suffix + `","type":"custom.commit","actor":"alice"}`)
	req, err := http.NewRequest(http.MethodPost, srvB.URL+hookPath, bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Event-Center-Signature", signSecret(hookSecret, payload))
	wr, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	wr.Body.Close()
	if wr.StatusCode != http.StatusAccepted {
		t.Fatalf("webhook on B = %d, want 202", wr.StatusCode)
	}

	if f, ok := readNextSSEEvent(t, br1, 3*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected hint on instance A from webhook on B, got ok=%v frame=%+v", ok, f)
	}
	if f, ok := readNextSSEEvent(t, br2, 250*time.Millisecond); ok {
		t.Fatalf("c2 should not receive c1's delivery hint, got %+v", f)
	}

	// Rolled-back insert must emit no notification.
	tx, err := testApp.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	subID := uuid.New()
	evID := uuid.New()
	_, _ = testApp.Pool().Exec(t.Context(), `INSERT INTO subscriptions(id, consumer_id, source_id, title, enabled, filter) VALUES($1,$2,$3,'Stream subscription',true,'{}'::jsonb)`, subID, c1ID, uuid.MustParse(srcID))
	_, _ = testApp.Pool().Exec(t.Context(), `INSERT INTO events(id, source_id, external_id, type, subject, payload, source_uri, occurred_at) VALUES($1,$2,$3,'custom.rb','','{}'::jsonb,'urn:rb',now())`, evID, uuid.MustParse(srcID), "rb-"+suffix)
	if _, err := tx.Exec(t.Context(),
		`INSERT INTO deliveries(id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at) VALUES($1,$2,$3,$4,'pending',0,3,now())`,
		uuid.New(), subID, c1ID, evID,
	); err != nil {
		t.Fatal(err)
	}
	// Drain any prior hint by claiming first so stream has no backlog.
	cr, cdata := call(t, http.MethodPost, "/api/v1/deliveries/claim", c1Key, map[string]any{"consumer_id": c1IDStr, "wait_seconds": 0, "limit": 10}, nil)
	if cr.StatusCode != http.StatusOK {
		t.Fatalf("claim = %d %s", cr.StatusCode, cdata)
	}
	claimed := decode(t, cdata)["items"].([]any)
	if len(claimed) != 1 {
		t.Fatalf("expected 1 claimed item, got %d", len(claimed))
	}
	dID := claimed[0].(map[string]any)["delivery_id"].(string)
	tok := claimed[0].(map[string]any)["lease_token"].(string)
	// Ack it cleanly so queue is empty.
	ar, _ := call(t, http.MethodPost, "/api/v1/deliveries/"+dID+"/ack", c1Key, map[string]any{"consumer_id": c1IDStr, "lease_token": tok}, nil)
	if ar.StatusCode != http.StatusOK {
		t.Fatalf("ack = %d", ar.StatusCode)
	}
	_ = tx.Rollback(t.Context())
	if f, ok := readNextSSEEvent(t, br1, 250*time.Millisecond); ok {
		t.Fatalf("rolled-back insert must emit no hint, got %+v", f)
	}

	// Duplicate webhook insert (same external_id) emits no hint.
	reqDup, _ := http.NewRequest(http.MethodPost, srvB.URL+hookPath, bytes.NewReader(payload))
	reqDup.Header.Set("Content-Type", "application/json")
	reqDup.Header.Set("X-Event-Center-Signature", signSecret(hookSecret, payload))
	dr, err := http.DefaultClient.Do(reqDup)
	if err != nil {
		t.Fatal(err)
	}
	dr.Body.Close()
	if f, ok := readNextSSEEvent(t, br1, 250*time.Millisecond); ok {
		t.Fatalf("duplicate insert must emit no hint, got %+v", f)
	}

	// Unrelated update (last_error only) must emit no hint.
	if _, err := testApp.Pool().Exec(t.Context(), `UPDATE deliveries SET last_error = 'noop' WHERE id = $1`, uuid.MustParse(dID)); err != nil {
		t.Fatal(err)
	}
	if f, ok := readNextSSEEvent(t, br1, 250*time.Millisecond); ok {
		t.Fatalf("unrelated update must emit no hint, got %+v", f)
	}

	// Replay emits a hint on c1.
	rr, rdata := call(t, http.MethodPost, "/api/v1/deliveries/"+dID+"/replay", adminToken, nil, nil)
	if rr.StatusCode != http.StatusOK {
		t.Fatalf("replay = %d %s", rr.StatusCode, rdata)
	}
	if f, ok := readNextSSEEvent(t, br1, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected hint after replay, got ok=%v frame=%+v", ok, f)
	}

	// Concurrent stream opens do not drop committed inserts.
	var wg sync.WaitGroup
	cConcIDStr, cConcKey := createConsumer(t, "stream-commit-conc-"+suffix)
	cConcID := uuid.MustParse(cConcIDStr)
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(15 * time.Millisecond)
		seedStreamDelivery(t, cConcID, "pending", 0, 3, time.Now().UTC().Add(-time.Second), nil, "src-conc-"+suffix)
	}()
	rc, brc, cancelc := openSSE(t, baseURL+streamPath(cConcIDStr), cConcKey)
	defer rc.Body.Close()
	defer cancelc()
	if rc.StatusCode != http.StatusOK {
		t.Fatalf("concurrent open status = %d", rc.StatusCode)
	}
	if f, ok := readNextSSEEvent(t, brc, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("concurrent open missed delivery, got ok=%v frame=%+v", ok, f)
	}
	wg.Wait()

	// Listener disconnect closes affected streams, deterministically returns HTTP 503 while paused,
	// commits a delivery inside the gap, then recovers so a new stream sees the missed delivery with zero new writes.
	instRec, srvRec := startSecondAppInstance(t)
	gate := make(chan struct{})
	instRec.SetSignalReconnectGate(gate)
	cRecIDStr, cRecKey := createConsumer(t, "stream-commit-rec-"+suffix)
	cRecID := uuid.MustParse(cRecIDStr)
	rRec, brRec, cancelRec := openSSE(t, srvRec.URL+streamPath(cRecIDStr), cRecKey)
	defer rRec.Body.Close()
	defer cancelRec()
	if rRec.StatusCode != http.StatusOK {
		t.Fatalf("rec open status = %d", rRec.StatusCode)
	}
	// Terminate dedicated LISTEN backends in PostgreSQL (only one or both; instRec stays blocked at gate).
	tag, err := testApp.Pool().Exec(t.Context(), `
		SELECT pg_terminate_backend(pid)
		FROM pg_stat_activity
		WHERE datname = current_database()
		  AND pid <> pg_backend_pid()
		  AND query LIKE '%LISTEN delivery_signals%'
	`)
	if err != nil {
		t.Fatalf("terminate listener: %v", err)
	}
	if tag.RowsAffected() < 1 {
		t.Fatalf("expected to terminate at least 1 listener backend, got %d", tag.RowsAffected())
	}
	// Affected stream must be closed promptly (not hang forever).
	select {
	case <-brRec.done:
	case <-time.After(4 * time.Second):
		t.Fatal("affected stream did not close after listener disconnect")
	}
	// Deterministic HTTP 503 while reconnect is held at gate.
	pr503, _, pc503 := openSSE(t, srvRec.URL+streamPath(cRecIDStr), cRecKey)
	status503 := pr503.StatusCode
	pr503.Body.Close()
	pc503()
	if status503 != http.StatusServiceUnavailable {
		t.Fatalf("expected deterministic HTTP 503 during listener outage, got %d", status503)
	}
	// Commit a delivery strictly inside the outage gap.
	seedStreamDelivery(t, cRecID, "pending", 0, 3, time.Now().UTC().Add(-time.Second), nil, "src-rec-"+suffix)
	// Release reconnect barrier and verify a new stream finds the missed delivery with no extra write.
	close(gate)
	var rRec2 *http.Response
	var brRec2 *sseReader
	var cancelRec2 context.CancelFunc
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		rRec2, brRec2, cancelRec2 = openSSE(t, srvRec.URL+streamPath(cRecIDStr), cRecKey)
		if rRec2.StatusCode == http.StatusOK {
			break
		}
		rRec2.Body.Close()
		cancelRec2()
		if rRec2.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("unexpected status during listener recovery: %d", rRec2.StatusCode)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if rRec2 == nil || rRec2.StatusCode != http.StatusOK {
		t.Fatal("listener did not recover within 8s")
	}
	defer rRec2.Body.Close()
	defer cancelRec2()
	if f, ok := readNextSSEEvent(t, brRec2, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("recovered stream did not see missed delivery, got ok=%v frame=%+v", ok, f)
	}

	// Revoking the consume API key closes an active stream before sending another hint.
	cRevIDStr := createConsumerResource(t, "stream-commit-rev-"+suffix)
	cRevID := uuid.MustParse(cRevIDStr)
	revKeyID, cRevKey := issueAPIKey(t, "stream-commit-rev-"+suffix+"-key", "deliveries:consume")
	rRev, brRev, cancelRev := openSSE(t, baseURL+streamPath(cRevIDStr), cRevKey)
	defer rRev.Body.Close()
	defer cancelRev()
	if rRev.StatusCode != http.StatusOK {
		t.Fatalf("rev stream open = %d", rRev.StatusCode)
	}
	delResp, _ := call(t, http.MethodDelete, "/api/v1/keys/"+revKeyID, adminToken, nil, nil)
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke key = %d", delResp.StatusCode)
	}
	seedStreamDelivery(t, cRevID, "pending", 0, 3, time.Now().UTC().Add(-time.Second), nil, "src-rev-"+suffix)
	if f, ok := readNextSSEEvent(t, brRev, 1*time.Second); ok {
		t.Fatalf("revoked key must not receive hint, got %+v", f)
	}

	// Per-consumer stream limit returns 429 before writing SSE headers.
	cLimIDStr, cLimKey := createConsumer(t, "stream-commit-lim-"+suffix)
	var cleanups []func()
	defer func() {
		for _, fn := range cleanups {
			fn()
		}
	}()
	hit429 := false
	for i := 0; i < 12; i++ {
		rl, _, cl := openSSE(t, baseURL+streamPath(cLimIDStr), cLimKey)
		if rl.StatusCode == http.StatusTooManyRequests {
			hit429 = true
			rl.Body.Close()
			cl()
			break
		}
		if rl.StatusCode != http.StatusOK {
			rl.Body.Close()
			cl()
			t.Fatalf("unexpected limit status = %d", rl.StatusCode)
		}
		cleanups = append(cleanups, func() { cl(); rl.Body.Close() })
	}
	if !hit429 {
		t.Fatal("expected 429 when exceeding per-consumer stream limit")
	}
}

func TestStreamDeadline(t *testing.T) {
	suffix := uuid.NewString()[:8]

	// 1. NACK with delayed retry wakes the consumer with no further writes.
	c1IDStr, c1Key := createConsumer(t, "stream-dl-nack-"+suffix)
	c1ID := uuid.MustParse(c1IDStr)
	seedStreamDelivery(t, c1ID, "pending", 0, 3, time.Now().UTC().Add(-time.Second), nil, "src-dl-nack-"+suffix)
	r1, br1, cancel1 := openSSE(t, baseURL+streamPath(c1IDStr), c1Key)
	defer r1.Body.Close()
	defer cancel1()
	if f, ok := readNextSSEEvent(t, br1, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("initial hint missing: %v %+v", ok, f)
	}
	cr, cdata := call(t, http.MethodPost, "/api/v1/deliveries/claim", c1Key, map[string]any{"consumer_id": c1IDStr, "wait_seconds": 0, "limit": 5}, nil)
	if cr.StatusCode != http.StatusOK {
		t.Fatalf("claim = %d %s", cr.StatusCode, cdata)
	}
	item := decode(t, cdata)["items"].([]any)[0].(map[string]any)
	dID := item["delivery_id"].(string)
	tok := item["lease_token"].(string)
	nr, ndata := call(t, http.MethodPost, "/api/v1/deliveries/"+dID+"/nack", c1Key, map[string]any{"consumer_id": c1IDStr, "lease_token": tok, "error": "temp"}, nil)
	if nr.StatusCode != http.StatusOK {
		t.Fatalf("nack = %d %s", nr.StatusCode, ndata)
	}
	// testApp RetryBase=200ms, RetryMax=500ms -> should wake within ~2s with no extra writes.
	if f, ok := readNextSSEEvent(t, br1, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected retry deadline hint with no extra writes, got ok=%v frame=%+v", ok, f)
	}

	// 2. Abandoned lease wakes once; ACK on a separate row cancels old wake.
	c2IDStr, c2Key := createConsumer(t, "stream-dl-lease-"+suffix)
	c2ID := uuid.MustParse(c2IDStr)
	futureLease := time.Now().UTC().Add(350 * time.Millisecond)
	_, _, dLease := seedStreamDelivery(t, c2ID, "leased", 1, 3, time.Now().UTC().Add(-time.Second), &futureLease, "src-dl-lease-"+suffix)
	r2, br2, cancel2 := openSSE(t, baseURL+streamPath(c2IDStr), c2Key)
	defer r2.Body.Close()
	defer cancel2()
	if f, ok := readNextSSEEvent(t, br2, 150*time.Millisecond); ok {
		t.Fatalf("must not wake before lease expires, got %+v", f)
	}
	if f, ok := readNextSSEEvent(t, br2, 1500*time.Millisecond); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected lease expiry wake, got ok=%v frame=%+v", ok, f)
	}
	// Claim + ACK should leave no further wake.
	cr2, cdata2 := call(t, http.MethodPost, "/api/v1/deliveries/claim", c2Key, map[string]any{"consumer_id": c2IDStr, "wait_seconds": 0, "limit": 5}, nil)
	if cr2.StatusCode != http.StatusOK {
		t.Fatalf("claim2 = %d %s", cr2.StatusCode, cdata2)
	}
	item2 := decode(t, cdata2)["items"].([]any)[0].(map[string]any)
	ar2, adata2 := call(t, http.MethodPost, "/api/v1/deliveries/"+item2["delivery_id"].(string)+"/ack", c2Key, map[string]any{"consumer_id": c2IDStr, "lease_token": item2["lease_token"].(string)}, nil)
	if ar2.StatusCode != http.StatusOK {
		t.Fatalf("ack2 = %d %s", ar2.StatusCode, adata2)
	}
	_ = dLease
	if f, ok := readNextSSEEvent(t, br2, 500*time.Millisecond); ok {
		t.Fatalf("must not emit spurious wake after ack, got %+v", f)
	}

	// ACK before an original future lease deadline cancels the scheduled wake.
	c2bIDStr, c2bKey := createConsumer(t, "stream-dl-ack-cancel-"+suffix)
	c2bID := uuid.MustParse(c2bIDStr)
	origLease := time.Now().UTC().Add(450 * time.Millisecond)
	_, _, dAckCancel := seedStreamDelivery(t, c2bID, "leased", 1, 3, time.Now().UTC().Add(-time.Second), &origLease, "src-dl-ack-cancel-"+suffix)
	r2b, br2b, cancel2b := openSSE(t, baseURL+streamPath(c2bIDStr), c2bKey)
	defer r2b.Body.Close()
	defer cancel2b()
	time.Sleep(80 * time.Millisecond)
	arCancel, adataCancel := call(t, http.MethodPost, "/api/v1/deliveries/"+dAckCancel.String()+"/ack", c2bKey, map[string]any{"consumer_id": c2bIDStr, "lease_token": "lease-secret-token"}, nil)
	if arCancel.StatusCode != http.StatusOK {
		t.Fatalf("ack cancel = %d %s", arCancel.StatusCode, adataCancel)
	}
	if f, ok := readNextSSEEvent(t, br2b, 700*time.Millisecond); ok {
		t.Fatalf("ACK before lease expiry must cancel original wake, got %+v", f)
	}

	// 3. Last allowed attempt expiring moves to dead_letter on claim and does not loop.
	c3IDStr, c3Key := createConsumer(t, "stream-dl-dead-"+suffix)
	c3ID := uuid.MustParse(c3IDStr)
	deadLease := time.Now().UTC().Add(300 * time.Millisecond)
	_, _, dDead := seedStreamDelivery(t, c3ID, "leased", 2, 2, time.Now().UTC().Add(-time.Second), &deadLease, "src-dl-dead-"+suffix)
	r3, br3, cancel3 := openSSE(t, baseURL+streamPath(c3IDStr), c3Key)
	defer r3.Body.Close()
	defer cancel3()
	if f, ok := readNextSSEEvent(t, br3, 1500*time.Millisecond); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected wake for exhausted lease, got ok=%v frame=%+v", ok, f)
	}
	cr3, cdata3 := call(t, http.MethodPost, "/api/v1/deliveries/claim", c3Key, map[string]any{"consumer_id": c3IDStr, "wait_seconds": 0, "limit": 5}, nil)
	if cr3.StatusCode != http.StatusOK || len(decode(t, cdata3)["items"].([]any)) != 0 {
		t.Fatalf("expected empty claim when exhausted lease dead-letters, got %d %s", cr3.StatusCode, cdata3)
	}
	var deadStatus string
	if err := testApp.Pool().QueryRow(t.Context(), `SELECT status FROM deliveries WHERE id = $1`, dDead).Scan(&deadStatus); err != nil {
		t.Fatal(err)
	}
	if deadStatus != "dead_letter" {
		t.Fatalf("exhausted delivery status = %s, want dead_letter", deadStatus)
	}
	if f, ok := readNextSSEEvent(t, br3, 400*time.Millisecond); ok {
		t.Fatalf("dead-lettered delivery must not restart wake loop, got %+v", f)
	}

	// 4. Restart before deadline: freshly started instance B wakes when deadline arrives.
	c4IDStr, c4Key := createConsumer(t, "stream-dl-restart-"+suffix)
	c4ID := uuid.MustParse(c4IDStr)
	restartDue := time.Now().UTC().Add(450 * time.Millisecond)
	seedStreamDelivery(t, c4ID, "retry", 1, 3, restartDue, nil, "src-dl-restart-"+suffix)
	_, srvB := startSecondAppInstance(t)
	r4, br4, cancel4 := openSSE(t, srvB.URL+streamPath(c4IDStr), c4Key)
	defer r4.Body.Close()
	defer cancel4()
	if f, ok := readNextSSEEvent(t, br4, 1500*time.Millisecond); !ok || f.Event != "delivery.available" {
		t.Fatalf("restarted instance did not wake on future deadline, got ok=%v frame=%+v", ok, f)
	}

	// 5. Earlier deadline replaces a later one.
	c5IDStr, c5Key := createConsumer(t, "stream-dl-replace-"+suffix)
	c5ID := uuid.MustParse(c5IDStr)
	seedStreamDelivery(t, c5ID, "retry", 1, 3, time.Now().UTC().Add(5*time.Second), nil, "src-dl-late-"+suffix)
	r5, br5, cancel5 := openSSE(t, baseURL+streamPath(c5IDStr), c5Key)
	defer r5.Body.Close()
	defer cancel5()
	if f, ok := readNextSSEEvent(t, br5, 150*time.Millisecond); ok {
		t.Fatalf("must not wake early for 5s deadline, got %+v", f)
	}
	seedStreamDelivery(t, c5ID, "retry", 1, 3, time.Now().UTC().Add(250*time.Millisecond), nil, "src-dl-early-"+suffix)
	if f, ok := readNextSSEEvent(t, br5, 1200*time.Millisecond); !ok || f.Event != "delivery.available" {
		t.Fatalf("earlier deadline did not replace 5s timer, got ok=%v frame=%+v", ok, f)
	}

	// 6. Contention retry when SKIP LOCKED skips a due row held by another transaction.
	c6IDStr, c6Key := createConsumer(t, "stream-dl-lock-"+suffix)
	c6ID := uuid.MustParse(c6IDStr)
	_, _, dLock := seedStreamDelivery(t, c6ID, "pending", 0, 3, time.Now().UTC().Add(-time.Second), nil, "src-dl-lock-"+suffix)
	r6, br6, cancel6 := openSSE(t, baseURL+streamPath(c6IDStr), c6Key)
	defer r6.Body.Close()
	defer cancel6()
	if f, ok := readNextSSEEvent(t, br6, 1500*time.Millisecond); !ok || f.Event != "delivery.available" {
		t.Fatalf("initial lock-test hint missing: %v %+v", ok, f)
	}
	lockTx, err := testApp.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockTx.Exec(t.Context(), `SELECT id FROM deliveries WHERE id = $1 FOR UPDATE`, dLock); err != nil {
		_ = lockTx.Rollback(t.Context())
		t.Fatal(err)
	}
	// Immediate claim skips the locked row and schedules bounded contention retry.
	cr6, cdata6 := call(t, http.MethodPost, "/api/v1/deliveries/claim", c6Key, map[string]any{"consumer_id": c6IDStr, "wait_seconds": 0, "limit": 5}, nil)
	if cr6.StatusCode != http.StatusOK || len(decode(t, cdata6)["items"].([]any)) != 0 {
		_ = lockTx.Rollback(t.Context())
		t.Fatalf("expected empty claim while locked, got %d %s", cr6.StatusCode, cdata6)
	}
	_ = lockTx.Rollback(t.Context())
	if f, ok := readNextSSEEvent(t, br6, 1500*time.Millisecond); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected contention retry wake after lock rollback, got ok=%v frame=%+v", ok, f)
	}
	cr6b, cdata6b := call(t, http.MethodPost, "/api/v1/deliveries/claim", c6Key, map[string]any{"consumer_id": c6IDStr, "wait_seconds": 0, "limit": 5}, nil)
	if cr6b.StatusCode != http.StatusOK || len(decode(t, cdata6b)["items"].([]any)) != 1 {
		t.Fatalf("expected 1 claimed item after lock rollback, got %d %s", cr6b.StatusCode, cdata6b)
	}
}

func TestStreamContentionCrossInstance(t *testing.T) {
	suffix := uuid.NewString()[:8]
	_, srvB := startSecondAppInstance(t)

	cIDStr, cKey := createConsumer(t, "stream-xinst-lock-"+suffix)
	cID := uuid.MustParse(cIDStr)
	_, _, dLock := seedStreamDelivery(t, cID, "pending", 0, 3, time.Now().UTC().Add(-time.Second), nil, "src-xinst-lock-"+suffix)

	// SSE stream lives on instance A.
	rA, brA, cancelA := openSSE(t, baseURL+streamPath(cIDStr), cKey)
	defer rA.Body.Close()
	defer cancelA()
	if f, ok := readNextSSEEvent(t, brA, 1500*time.Millisecond); !ok || f.Event != "delivery.available" {
		t.Fatalf("initial hint on A missing: %v %+v", ok, f)
	}

	// Lock the due row so SKIP LOCKED skips it on instance B.
	lockTx, err := testApp.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockTx.Exec(t.Context(), `SELECT id FROM deliveries WHERE id = $1 FOR UPDATE`, dLock); err != nil {
		_ = lockTx.Rollback(t.Context())
		t.Fatal(err)
	}

	// Fire 6 concurrent immediate empty claims against instance B (different instance than SSE!).
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			body, _ := jsonMarshal(map[string]any{"consumer_id": cIDStr, "wait_seconds": 0, "limit": 5})
			req, err := http.NewRequest(http.MethodPost, srvB.URL+"/api/v1/deliveries/claim", bytes.NewReader(body))
			if err != nil {
				t.Errorf("build req: %v", err)
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+cKey)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Errorf("claim on B: %v", err)
				return
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Errorf("claim on B status = %d, want 200", resp.StatusCode)
			}
		}()
	}
	wg.Wait()

	// Roll back the lock TX (emits NO pg_notify!). Instance A must still be open and wake via cross-instance contention notification.
	_ = lockTx.Rollback(t.Context())
	select {
	case <-brA.done:
		t.Fatal("6 concurrent empty claims on B prematurely closed stream on A")
	default:
	}
	if f, ok := readNextSSEEvent(t, brA, 2*time.Second); !ok || f.Event != "delivery.available" {
		t.Fatalf("expected cross-instance contention wake on A after lock rollback on B, got ok=%v frame=%+v", ok, f)
	}
	cr, cdata := call(t, http.MethodPost, "/api/v1/deliveries/claim", cKey, map[string]any{"consumer_id": cIDStr, "wait_seconds": 0, "limit": 5}, nil)
	if cr.StatusCode != http.StatusOK || len(decode(t, cdata)["items"].([]any)) != 1 {
		t.Fatalf("expected 1 claimed item after cross-instance wake, got %d %s", cr.StatusCode, cdata)
	}
}

func jsonMarshal(v any) ([]byte, error) {
	return json.Marshal(v)
}
