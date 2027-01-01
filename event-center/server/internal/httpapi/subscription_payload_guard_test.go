package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// spgCountingBody yields a fixed number of repeated bytes, optionally failing after a prefix, and records how many
// bytes were actually read from the original stream.
type spgCountingBody struct {
	remaining int
	read      int
	errAfter  int
	readErr   error
}

func (b *spgCountingBody) Read(p []byte) (int, error) {
	if b.readErr != nil && b.read >= b.errAfter {
		return 0, b.readErr
	}
	if b.remaining <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if n > b.remaining {
		n = b.remaining
	}
	if b.readErr != nil && b.errAfter > b.read && b.read+n > b.errAfter {
		n = b.errAfter - b.read
	}
	for i := 0; i < n; i++ {
		p[i] = 'x'
	}
	b.remaining -= n
	b.read += n
	return n, nil
}

func (b *spgCountingBody) Close() error { return nil }

type spgRecorder struct {
	calls         int
	body          string
	boundedStored bool
}

func spgEngine(receiverLimit, managementLimit int64, rec *spgRecorder) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(receiverBodyLimitMiddleware(receiverLimit, managementLimit))
	r.Use(subscriptionPayloadGuardMiddleware())
	handler := func(c *gin.Context) {
		rec.calls++
		_, rec.boundedStored = c.Get(boundedSubscriptionBodyKey)
		raw, err := io.ReadAll(c.Request.Body)
		if err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		rec.body = string(raw)
		c.Status(http.StatusOK)
	}
	r.POST("/api/v1/subscriptions", handler)
	r.PATCH("/api/v1/subscriptions/:id", handler)
	r.PATCH("/api/v1/receiver/subscriptions/:id", handler)
	r.PATCH("/api/v1/consumers/:id", handler)
	r.POST("/api/v1/receiver/pair", handler)
	return r
}

func spgDo(r http.Handler, method, path string, body io.Reader, contentLength int64) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, body)
	req.Header.Set("Content-Type", "application/json")
	req.ContentLength = contentLength
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func spgProblem(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/problem+json") {
		t.Fatalf("Content-Type = %q, want application/problem+json; body=%s", ct, rec.Body.String())
	}
	var problem map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
		t.Fatalf("decode problem %s: %v", rec.Body.String(), err)
	}
	return problem
}

func TestSubscriptionBodyLimitSmallLimitNullsAndScope(t *testing.T) {
	const limit = int64(64)
	small := `{"consumer_id":"c","source_id":"s"}`
	if int64(len(small)) > limit {
		t.Fatalf("fixture length %d exceeds limit %d", len(small), limit)
	}

	// A request within the small management limit reaches the handler intact; the guard reads the bounded bytes from
	// the middleware context and never consumes the restored request body.
	rec := &spgRecorder{}
	engine := spgEngine(limit, limit, rec)
	resp := spgDo(engine, http.MethodPost, "/api/v1/subscriptions", strings.NewReader(small), int64(len(small)))
	if resp.Code != http.StatusOK || rec.calls != 1 || rec.body != small {
		t.Fatalf("small management body = %d calls=%d body=%q, want 200 with intact body", resp.Code, rec.calls, rec.body)
	}

	// A body exactly at the management limit is accepted.
	exact := strings.Repeat("b", int(limit))
	exactRec := &spgRecorder{}
	exactEngine := spgEngine(limit, limit, exactRec)
	resp = spgDo(exactEngine, http.MethodPatch, "/api/v1/subscriptions/sub-1", strings.NewReader(exact), int64(len(exact)))
	if resp.Code != http.StatusOK || exactRec.calls != 1 || exactRec.body != exact {
		t.Fatalf("exact-limit management body = %d calls=%d body=%q, want 200 with intact body", resp.Code, exactRec.calls, exactRec.body)
	}

	over := `{"instructions":"` + strings.Repeat("a", 80) + `"}`
	if int64(len(over)) <= limit {
		t.Fatalf("fixture length %d does not exceed limit %d", len(over), limit)
	}
	overCases := []struct {
		name, method, path string
	}{
		{"management create", http.MethodPost, "/api/v1/subscriptions"},
		{"management patch", http.MethodPatch, "/api/v1/subscriptions/sub-1"},
		{"receiver patch", http.MethodPatch, "/api/v1/receiver/subscriptions/sub-1"},
	}
	for _, tc := range overCases {
		t.Run("over limit/"+tc.name, func(t *testing.T) {
			rec := &spgRecorder{}
			engine := spgEngine(limit, limit, rec)
			resp := spgDo(engine, tc.method, tc.path, strings.NewReader(over), int64(len(over)))
			if resp.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("status = %d, want 413: %s", resp.Code, resp.Body.String())
			}
			problem := spgProblem(t, resp)
			if problem["type"] != "about:blank#payload_too_large" || problem["detail"] != "request body exceeds limit" {
				t.Fatalf("problem = %v", problem)
			}
			if rec.calls != 0 {
				t.Fatalf("over-limit request reached handler %d times", rec.calls)
			}
			if strings.Contains(resp.Body.String(), "aaaaaaaa") {
				t.Fatalf("over-limit response echoed body: %s", resp.Body.String())
			}
		})
	}

	nullCases := []struct {
		name, method, path, body string
	}{
		{"management create", http.MethodPost, "/api/v1/subscriptions", `{"instructions":null}`},
		{"management create title", http.MethodPost, "/api/v1/subscriptions", `{"title":null}`},
		{"management patch", http.MethodPatch, "/api/v1/subscriptions/sub-1", `{"instructions":null,"expected_revision":1}`},
		{"management patch title", http.MethodPatch, "/api/v1/subscriptions/sub-1", `{"title":null}`},
		{"receiver patch", http.MethodPatch, "/api/v1/receiver/subscriptions/sub-1", `{"enabled":null}`},
	}
	for _, tc := range nullCases {
		t.Run("explicit null/"+tc.name, func(t *testing.T) {
			rec := &spgRecorder{}
			engine := spgEngine(limit, limit, rec)
			if int64(len(tc.body)) > limit {
				t.Fatalf("fixture body length %d exceeds limit %d", len(tc.body), limit)
			}
			resp := spgDo(engine, tc.method, tc.path, strings.NewReader(tc.body), int64(len(tc.body)))
			if resp.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400: %s", resp.Code, resp.Body.String())
			}
			problem := spgProblem(t, resp)
			if problem["type"] != "about:blank#invalid_request" || problem["detail"] != "invalid request" {
				t.Fatalf("problem = %v", problem)
			}
			if rec.calls != 0 {
				t.Fatalf("explicit-null request reached handler %d times", rec.calls)
			}
		})
	}

	// Over-limit bodies are rejected 413 before null inspection, keeping the bounded read authoritative.
	overNull := `{"instructions":null,"padding":"` + strings.Repeat("p", 80) + `"}`
	rec = &spgRecorder{}
	resp = spgDo(spgEngine(limit, limit, rec), http.MethodPatch, "/api/v1/subscriptions/sub-1", strings.NewReader(overNull), int64(len(overNull)))
	if resp.Code != http.StatusRequestEntityTooLarge || rec.calls != 0 {
		t.Fatalf("over-limit null body = %d calls=%d, want 413 and no handler", resp.Code, rec.calls)
	}

	// Unrelated management routes are neither bounded nor inspected by this middleware (no unnecessary scope growth).
	unrelated := `{"enabled":null,"padding":"` + strings.Repeat("z", 200) + `"}`
	rec = &spgRecorder{}
	resp = spgDo(spgEngine(limit, limit, rec), http.MethodPatch, "/api/v1/consumers/consumer-1", strings.NewReader(unrelated), int64(len(unrelated)))
	if resp.Code != http.StatusOK || rec.calls != 1 || rec.body != unrelated {
		t.Fatalf("unrelated management route = %d calls=%d len=%d, want 200 with full body", resp.Code, rec.calls, len(rec.body))
	}
}

func TestSubscriptionBodyLimitRetainsRawBodyOnlyForGuardRoutes(t *testing.T) {
	const limit = int64(128)

	// Receiver pairing (and other receiver routes) are bounded and restored, but the raw body with the one-time code
	// is never stored in the gin context.
	pairBody := `{"code":"secret-pair-code"}`
	rec := &spgRecorder{}
	engine := spgEngine(limit, limit, rec)
	resp := spgDo(engine, http.MethodPost, "/api/v1/receiver/pair", strings.NewReader(pairBody), int64(len(pairBody)))
	if resp.Code != http.StatusOK || rec.calls != 1 || rec.body != pairBody {
		t.Fatalf("receiver pair = %d calls=%d body=%q, want 200 with restored body", resp.Code, rec.calls, rec.body)
	}
	if rec.boundedStored {
		t.Fatal("receiver pair body was stored in the gin context")
	}

	// Unrelated management routes are not bounded and never store a bounded body either.
	consumerBody := `{"name":"not-stored"}`
	rec = &spgRecorder{}
	resp = spgDo(spgEngine(limit, limit, rec), http.MethodPatch, "/api/v1/consumers/consumer-1", strings.NewReader(consumerBody), int64(len(consumerBody)))
	if resp.Code != http.StatusOK || rec.calls != 1 || rec.body != consumerBody || rec.boundedStored {
		t.Fatalf("unrelated management = %d calls=%d stored=%v, want 200 and no stored body", resp.Code, rec.calls, rec.boundedStored)
	}

	// The three guarded subscription routes do retain the bounded bytes for null inspection.
	for _, tc := range []struct {
		name, method, path, body string
	}{
		{"management create", http.MethodPost, "/api/v1/subscriptions", `{"source_id":"s"}`},
		{"management patch", http.MethodPatch, "/api/v1/subscriptions/sub-1", `{"enabled":true}`},
		{"receiver patch", http.MethodPatch, "/api/v1/receiver/subscriptions/sub-1", `{"enabled":true}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := &spgRecorder{}
			resp := spgDo(spgEngine(limit, limit, rec), tc.method, tc.path, strings.NewReader(tc.body), int64(len(tc.body)))
			if resp.Code != http.StatusOK || rec.calls != 1 || rec.body != tc.body {
				t.Fatalf("%s = %d calls=%d body=%q, want 200 with restored body", tc.name, resp.Code, rec.calls, rec.body)
			}
			if !rec.boundedStored {
				t.Fatalf("%s did not retain bounded body for guard inspection", tc.name)
			}
		})
	}
}

func TestSubscriptionBodyLimitUnknownLengthAndBoundedRead(t *testing.T) {
	const limit = int64(64)
	const managementLimit = int64(64)
	rec := &spgRecorder{}
	engine := spgEngine(limit, managementLimit, rec)

	// Unknown length over the management limit: the middleware reads at most limit+1 bytes before returning 413.
	big := &spgCountingBody{remaining: 10000}
	resp := spgDo(engine, http.MethodPost, "/api/v1/subscriptions", big, -1)
	if resp.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("unknown-length over-limit management status = %d, want 413: %s", resp.Code, resp.Body.String())
	}
	problem := spgProblem(t, resp)
	if problem["type"] != "about:blank#payload_too_large" {
		t.Fatalf("problem = %v", problem)
	}
	if big.read != int(managementLimit)+1 {
		t.Fatalf("bounded read consumed %d bytes, want exactly %d (limit+1)", big.read, managementLimit+1)
	}
	if rec.calls != 0 {
		t.Fatalf("unknown-length over-limit request reached handler %d times", rec.calls)
	}

	// Unknown length under the limit reaches the handler intact.
	small := `{"instructions":"hello"}`
	resp = spgDo(engine, http.MethodPatch, "/api/v1/subscriptions/sub-1", strings.NewReader(small), -1)
	if resp.Code != http.StatusOK || rec.calls != 1 || rec.body != small {
		t.Fatalf("unknown-length small management body = %d calls=%d body=%q", resp.Code, rec.calls, rec.body)
	}

	// Unknown length over the receiver limit is bounded by the receiver limit instead.
	recvBig := &spgCountingBody{remaining: 10000}
	resp = spgDo(engine, http.MethodPatch, "/api/v1/receiver/subscriptions/sub-1", recvBig, -1)
	if resp.Code != http.StatusRequestEntityTooLarge || recvBig.read != int(limit)+1 {
		t.Fatalf("unknown-length receiver = %d read=%d, want 413 read=%d", resp.Code, recvBig.read, limit+1)
	}

	// Known Content-Length above the limit is rejected before reading any byte from the stream.
	knownBig := &spgCountingBody{remaining: 10000}
	resp = spgDo(engine, http.MethodPatch, "/api/v1/subscriptions/sub-1", knownBig, 10000)
	if resp.Code != http.StatusRequestEntityTooLarge || knownBig.read != 0 {
		t.Fatalf("known over-limit = %d read=%d, want 413 with zero reads", resp.Code, knownBig.read)
	}
}

func TestSubscriptionBodyLimitReadFailureAborts(t *testing.T) {
	const limit = int64(64)
	routes := []struct {
		name, method, path string
	}{
		{"management create", http.MethodPost, "/api/v1/subscriptions"},
		{"management patch", http.MethodPatch, "/api/v1/subscriptions/sub-1"},
		{"receiver patch", http.MethodPatch, "/api/v1/receiver/subscriptions/sub-1"},
	}
	cases := []struct {
		name          string
		body          *spgCountingBody
		contentLength int64
	}{
		{"immediate error with known length", &spgCountingBody{remaining: 20, errAfter: 0, readErr: errors.New("boom")}, 20},
		{"partial bytes then error with unknown length", &spgCountingBody{remaining: 30, errAfter: 10, readErr: errors.New("boom")}, -1},
		{"partial bytes then error near limit", &spgCountingBody{remaining: 100, errAfter: 50, readErr: errors.New("boom")}, -1},
	}
	for _, route := range routes {
		for _, tc := range cases {
			t.Run(route.name+"/"+tc.name, func(t *testing.T) {
				rec := &spgRecorder{}
				engine := spgEngine(limit, limit, rec)
				resp := spgDo(engine, route.method, route.path, tc.body, tc.contentLength)
				if resp.Code != http.StatusBadRequest {
					t.Fatalf("status = %d, want 400: %s", resp.Code, resp.Body.String())
				}
				problem := spgProblem(t, resp)
				if problem["type"] != "about:blank#bad_request" || problem["detail"] != "could not read request body" {
					t.Fatalf("problem = %v", problem)
				}
				if rec.calls != 0 {
					t.Fatalf("read-failed request reached handler %d times (partial body leaked downstream)", rec.calls)
				}
				if strings.Contains(resp.Body.String(), "xxxx") {
					t.Fatalf("read-failure response echoed partial body: %s", resp.Body.String())
				}
			})
		}
	}
}
