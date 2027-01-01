package httpapi

import (
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/time/rate"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/config"
)

const (
	rateLimitMaxKeys = 4096
	rateLimitIdleTTL = 10 * time.Minute
)

// rateLimiters keeps one process-wide backstop and bounded per-principal/per-endpoint token buckets. It does not
// trust forwarded client IP headers: authenticated API keys and unguessable webhook endpoint ids are the bucket keys.
type rateLimiters struct {
	global  *rate.Limiter
	api     *keyedLimiter
	webhook *keyedLimiter
	auth    *keyedLimiter
}

func newRateLimiters(cfg config.Config) *rateLimiters {
	if !cfg.RateLimitEnabled {
		return &rateLimiters{}
	}
	authPerMin := cfg.RateLimitAuthPerMinute
	authBurst := cfg.RateLimitAuthBurst
	if authPerMin <= 0 {
		authPerMin = 30
	}
	if authBurst <= 0 {
		authBurst = 15
	}
	return &rateLimiters{
		global:  rate.NewLimiter(rate.Limit(float64(cfg.RateLimitGlobalPerMinute)/60), cfg.RateLimitGlobalBurst),
		api:     newKeyedLimiter(cfg.RateLimitAPIPerMinute, cfg.RateLimitAPIBurst, rateLimitMaxKeys),
		webhook: newKeyedLimiter(cfg.RateLimitWebhookPerMinute, cfg.RateLimitWebhookBurst, rateLimitMaxKeys),
		auth:    newKeyedLimiter(authPerMin, authBurst, rateLimitMaxKeys),
	}
}

type bucket struct {
	limiter  *rate.Limiter
	lastSeen time.Time
}

// keyedLimiter is a bounded in-memory set of token buckets. A new key is denied when the table is full of live
// entries, so cycling keys cannot evict a hot bucket and bypass its limit.
type keyedLimiter struct {
	perMinute int
	burst     int
	maxKeys   int
	idleTTL   time.Duration

	mu      sync.Mutex
	entries map[string]*bucket
}

func newKeyedLimiter(perMinute, burst, maxKeys int) *keyedLimiter {
	return &keyedLimiter{perMinute: perMinute, burst: burst, maxKeys: maxKeys, idleTTL: rateLimitIdleTTL, entries: make(map[string]*bucket)}
}

// allowAt checks and consumes one token for key at now. It returns whether allowed and, when refused, how long until a
// token is available. The caller supplies time for deterministic unit tests; production passes time.Now().
func (l *keyedLimiter) allowAt(key string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b, ok := l.entries[key]
	if !ok {
		if len(l.entries) >= l.maxKeys {
			for k, candidate := range l.entries {
				if now.Sub(candidate.lastSeen) >= l.idleTTL {
					delete(l.entries, k)
				}
			}
			if len(l.entries) >= l.maxKeys {
				return false, time.Second
			}
		}
		b = &bucket{limiter: rate.NewLimiter(rate.Limit(float64(l.perMinute)/60), l.burst)}
		l.entries[key] = b
	}
	b.lastSeen = now
	reservation := b.limiter.ReserveN(now, 1)
	if !reservation.OK() {
		return false, time.Second
	}
	delay := reservation.DelayFrom(now)
	if delay > 0 {
		reservation.CancelAt(now)
		return false, delay
	}
	return true, 0
}

// globalMiddleware bounds total protected traffic even when callers rotate invalid credentials or endpoint paths.
func (l *rateLimiters) globalMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if l.global == nil || !limitedPath(c.Request.URL.Path) {
			c.Next()
			return
		}
		if !l.global.Allow() {
			writeRateLimited(c, time.Second)
			return
		}
		c.Next()
	}
}

// keyMiddleware applies the per-key budget. It runs after API authentication; webhook paths carry no principal and
// are keyed by their unguessable endpoint id. Missing principals on /api/v1 never reach this layer in production.
func (l *rateLimiters) keyMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		path := c.Request.URL.Path
		var limiter *keyedLimiter
		var key string
		switch {
		case strings.HasPrefix(path, "/api/v1/") || isMCPPath(path):
			if receiver, ok := auth.ReceiverFrom(c.Request.Context()); ok {
				limiter, key = l.api, "receiver:"+receiver.ConnectionID.String()
				break
			}
			principal, ok := auth.PrincipalFrom(c.Request.Context())
			if !ok {
				if isUnauthAuthRateLimited(path) && l.auth != nil {
					allowed, wait := l.auth.allowAt("auth:"+c.ClientIP(), time.Now())
					if !allowed {
						writeRateLimited(c, wait)
						return
					}
				}
				c.Next()
				return
			}
			keyID := principal.KeyID
			if principal.AuthKind == "admin_user" && principal.UserID != nil {
				keyID = *principal.UserID
			}
			limiter, key = l.api, "key:"+keyID.String()
		case strings.HasPrefix(path, "/hooks/"):
			limiter, key = l.webhook, "hook:"+webhookEndpointKey(path)
		default:
			c.Next()
			return
		}
		if limiter == nil {
			c.Next()
			return
		}
		allowed, wait := limiter.allowAt(key, time.Now())
		if !allowed {
			writeRateLimited(c, wait)
			return
		}
		c.Next()
	}
}

func limitedPath(path string) bool {
	return strings.HasPrefix(path, "/api/v1/") || strings.HasPrefix(path, "/hooks/") || isMCPPath(path)
}

func isUnauthAuthRateLimited(path string) bool {
	switch path {
	case "/api/v1/auth/login",
		"/api/v1/auth/setup",
		"/api/v1/auth/passkey/login/begin",
		"/api/v1/auth/passkey/login/finish",
		receiverPairPath:
		return true
	}
	return false
}

func webhookEndpointKey(path string) string {
	id := strings.TrimPrefix(path, "/hooks/")
	if slash := strings.IndexByte(id, '/'); slash >= 0 {
		id = id[:slash]
	}
	if id == "" {
		return "missing"
	}
	// Bound memory even for an attacker sending arbitrarily long path IDs; the full id is never stored.
	if len(id) > 128 {
		return id[:128]
	}
	return id
}

func writeRateLimited(c *gin.Context, wait time.Duration) {
	seconds := int(math.Ceil(wait.Seconds()))
	if seconds < 1 {
		seconds = 1
	}
	c.Header("Retry-After", strconv.Itoa(seconds))
	writeProblem(c, http.StatusTooManyRequests, "rate_limited", "Too Many Requests", "rate limit exceeded")
	c.Abort()
}
