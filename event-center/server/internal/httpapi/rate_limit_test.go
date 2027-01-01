package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/config"
)

func limitedConfig() config.Config {
	return config.Config{RateLimitEnabled: true, RateLimitGlobalPerMinute: 1200, RateLimitGlobalBurst: 5, RateLimitAPIPerMinute: 120, RateLimitAPIBurst: 2, RateLimitWebhookPerMinute: 120, RateLimitWebhookBurst: 2}
}
func limitedEngine(cfg config.Config) *gin.Engine {
	gin.SetMode(gin.TestMode)
	limiters := newRateLimiters(cfg)
	r := gin.New()
	r.Use(limiters.globalMiddleware())
	r.Use(func(c *gin.Context) {
		if raw := c.GetHeader("X-Test-Key"); raw != "" {
			p := auth.Principal{KeyID: uuid.MustParse(raw)}
			c.Request = c.Request.WithContext(auth.WithPrincipal(c.Request.Context(), p))
		}
		c.Next()
	})
	r.Use(limiters.keyMiddleware())
	r.GET("/healthz", func(c *gin.Context) { c.Status(200) })
	r.GET("/api/v1/value", func(c *gin.Context) { c.Status(200) })
	r.POST("/api/v1/receiver/pair", func(c *gin.Context) { c.Status(200) })
	r.POST("/hooks/:id", func(c *gin.Context) { c.Status(202) })
	return r
}
func hit(r http.Handler, method, path, key string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	if key != "" {
		req.Header.Set("X-Test-Key", key)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func TestRateLimitWebhookByEndpoint(t *testing.T) {
	r := limitedEngine(limitedConfig())
	for i := 0; i < 2; i++ {
		if rec := hit(r, "POST", "/hooks/alpha", ""); rec.Code != 202 {
			t.Fatalf("allowed request %d = %d", i, rec.Code)
		}
	}
	rec := hit(r, "POST", "/hooks/alpha", "")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("burst overflow = %d, want 429", rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" || rec.Header().Get("Content-Type") != "application/problem+json" {
		t.Fatalf("429 headers missing: %v", rec.Header())
	}
	if rec := hit(r, "POST", "/hooks/beta", ""); rec.Code != 202 {
		t.Fatalf("other endpoint should have a separate bucket, got %d", rec.Code)
	}
}

func TestRateLimitAPIByAuthenticatedKey(t *testing.T) {
	r := limitedEngine(limitedConfig())
	keyA := uuid.NewString()
	keyB := uuid.NewString()
	for i := 0; i < 2; i++ {
		if rec := hit(r, "GET", "/api/v1/value", keyA); rec.Code != 200 {
			t.Fatalf("allowed request %d = %d", i, rec.Code)
		}
	}
	if rec := hit(r, "GET", "/api/v1/value", keyA); rec.Code != 429 {
		t.Fatalf("same-key burst overflow = %d, want 429", rec.Code)
	}
	if rec := hit(r, "GET", "/api/v1/value", keyB); rec.Code != 200 {
		t.Fatalf("different key must not inherit bucket, got %d", rec.Code)
	}
}

func TestRateLimitGlobalBackstopAndHealthExemption(t *testing.T) {
	cfg := limitedConfig()
	cfg.RateLimitGlobalBurst = 3
	cfg.RateLimitAPIBurst = 100
	cfg.RateLimitWebhookBurst = 100
	r := limitedEngine(cfg)
	// Unauthenticated/invalid-key API attempts still consume the global API bucket.
	for i := 0; i < 3; i++ {
		if rec := hit(r, "GET", "/api/v1/value", ""); rec.Code != 200 {
			t.Fatalf("global request %d = %d", i, rec.Code)
		}
	}
	if rec := hit(r, "GET", "/api/v1/value", uuid.NewString()); rec.Code != 429 {
		t.Fatalf("global API backstop = %d, want 429", rec.Code)
	}
	if rec := hit(r, "GET", "/healthz", ""); rec.Code != 200 {
		t.Fatalf("health endpoint must not be limited, got %d", rec.Code)
	}
}

func TestRateLimitDisabledByConfig(t *testing.T) {
	cfg := limitedConfig()
	cfg.RateLimitEnabled = false
	r := limitedEngine(cfg)
	for i := 0; i < 10; i++ {
		if rec := hit(r, "GET", "/api/v1/value", uuid.NewString()); rec.Code != 200 {
			t.Fatalf("disabled limiter request %d = %d", i, rec.Code)
		}
	}
}

func TestRateLimitPairRequest(t *testing.T) {
	cfg := limitedConfig()
	cfg.RateLimitAuthPerMinute = 60
	cfg.RateLimitAuthBurst = 2
	r := limitedEngine(cfg)
	for i := 0; i < 2; i++ {
		if rec := hit(r, "POST", "/api/v1/receiver/pair", ""); rec.Code != 200 {
			t.Fatalf("allowed pair request %d = %d", i, rec.Code)
		}
	}
	rec := hit(r, "POST", "/api/v1/receiver/pair", "")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("pair burst overflow = %d, want 429", rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("429 pair response missing Retry-After")
	}
}

func TestRateLimitReceiverByConnection(t *testing.T) {
	cfg := limitedConfig()
	gin.SetMode(gin.TestMode)
	limited := gin.New()
	limiters := newRateLimiters(cfg)
	limited.Use(limiters.globalMiddleware())
	limited.Use(func(c *gin.Context) {
		if raw := c.GetHeader("X-Connection-ID"); raw != "" {
			p := auth.ReceiverPrincipal{ConnectionID: uuid.MustParse(raw), ConsumerID: uuid.New()}
			c.Request = c.Request.WithContext(auth.WithReceiver(c.Request.Context(), p))
		}
		c.Next()
	})
	limited.Use(limiters.keyMiddleware())
	limited.GET("/api/v1/receiver", func(c *gin.Context) { c.Status(200) })
	connA := uuid.NewString()
	connB := uuid.NewString()
	req := func(conn string) int {
		r := httptest.NewRequest("GET", "/api/v1/receiver", nil)
		r.Header.Set("X-Connection-ID", conn)
		rec := httptest.NewRecorder()
		limited.ServeHTTP(rec, r)
		return rec.Code
	}
	for i := 0; i < 2; i++ {
		if code := req(connA); code != 200 {
			t.Fatalf("allowed receiver request %d = %d", i, code)
		}
	}
	if code := req(connA); code != http.StatusTooManyRequests {
		t.Fatalf("receiver connection burst overflow = %d, want 429", code)
	}
	if code := req(connB); code != 200 {
		t.Fatalf("other receiver connection inherited bucket: %d", code)
	}
}

func TestKeyedBucketRefillsAndForgetsIdle(t *testing.T) {
	gin.SetMode(gin.TestMode)
	lim := newKeyedLimiter(60, 1, 32) // one token/second, burst 1
	now := time.Unix(1000, 0)
	if ok, _ := lim.allowAt("key", now); !ok {
		t.Fatal("initial token should be allowed")
	}
	if ok, wait := lim.allowAt("key", now); ok || wait <= 0 {
		t.Fatalf("second immediate request must be limited with a wait, got ok=%v wait=%v", ok, wait)
	}
	if ok, _ := lim.allowAt("key", now.Add(time.Second)); !ok {
		t.Fatal("token should refill after one second")
	}
	lim.mu.Lock()
	entry := lim.entries["key"]
	lim.mu.Unlock()
	if entry == nil {
		t.Fatal("bucket not stored")
	}
	// Refill is tied to the original bucket; cleanup only happens when a new key arrives after idle TTL.
	for i := 0; i < 40; i++ {
		_, _ = lim.allowAt(uuid.NewString(), now.Add(20*time.Minute))
	}
	lim.mu.Lock()
	_, stillThere := lim.entries["key"]
	lim.mu.Unlock()
	if stillThere {
		t.Fatal("idle bucket should be evicted when the bounded cache fills")
	}
}

func TestRateLimitedRequestContextStillReadable(t *testing.T) {
	r := limitedEngine(limitedConfig())
	req := httptest.NewRequest("POST", "/hooks/alpha", nil).WithContext(context.Background())
	for i := 0; i < 2; i++ {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
	}
	req2 := httptest.NewRequest("POST", "/hooks/alpha", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req2)
	if rec.Code != 429 {
		t.Fatalf("want 429, got %d", rec.Code)
	}
}
