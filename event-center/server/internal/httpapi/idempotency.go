package httpapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/store"
)

type captureWriter struct {
	gin.ResponseWriter
	body bytes.Buffer
}

func (w *captureWriter) Write(b []byte) (int, error) {
	w.body.Write(b)
	return w.ResponseWriter.Write(b)
}

// idempotencyEligible limits Idempotency-Key caching to management writes that never return one-time credentials or
// touch delivery leases. Consumer delivery endpoints are always excluded; responses that issue secrets (sources with
// webhook_secret, secret rotation, API key issuance) are excluded so a one-time secret is never stored or replayed.
func idempotencyEligible(method, fullPath, rawPath string) bool {
	if !strings.HasPrefix(rawPath, "/api/v1/") || method == http.MethodGet || method == http.MethodHead {
		return false
	}
	if fullPath == "" {
		return false
	}
	if strings.HasPrefix(rawPath, "/api/v1/deliveries") || strings.HasPrefix(rawPath, "/api/v1/auth/") || strings.HasPrefix(rawPath, "/api/v1/receiver") {
		return false
	}
	key := method + " " + fullPath
	switch key {
	case "POST /api/v1/sources",
		"POST /api/v1/sources/:id/webhook/rotate-secret",
		"POST /api/v1/keys",
		"POST /api/v1/events/:id/replay",
		"POST /api/v1/consumers/:id/connections":
		return false
	}
	return true
}

var sensitiveResponseKeys = map[string]bool{
	"webhook_secret": true, "secret": true, "key": true, "lease_token": true,
	"connection_url": true, "token": true,
	"totp_secret": true, "otpauth_uri": true, "recovery_codes": true,
}

func containsSensitiveResponseKey(raw []byte) bool {
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return true // not JSON: do not cache unknown bytes
	}
	var walk func(v any) bool
	walk = func(v any) bool {
		switch t := v.(type) {
		case map[string]any:
			for k, child := range t {
				if sensitiveResponseKeys[k] || walk(child) {
					return true
				}
			}
		case []any:
			for _, child := range t {
				if walk(child) {
					return true
				}
			}
		}
		return false
	}
	return walk(value)
}

func isTransactionalEventReplay(method, fullPath string) bool {
	return method == http.MethodPost && fullPath == "/api/v1/events/:id/replay"
}

// managementMiddleware implements principal-scoped Idempotency-Key replay for eligible management writes and writes
// redacted audit rows. It is skipped entirely for /api/v1/deliveries consumer endpoints and for targeted event replay,
// whose idempotency record and delivery mutation commit atomically in the store.
func managementMiddleware(srv *Server) gin.HandlerFunc {
	return func(c *gin.Context) {
		path := c.Request.URL.Path
		if isTransactionalEventReplay(c.Request.Method, c.FullPath()) {
			c.Next()
			return
		}
		if srv.store == nil || !strings.HasPrefix(path, "/api/v1/") || strings.HasPrefix(path, "/api/v1/deliveries") || strings.HasPrefix(path, "/api/v1/auth/") || c.Request.Method == http.MethodGet {
			c.Next()
			return
		}
		principal, ok := principalFromCtx(c.Request.Context())
		if !ok {
			c.Next()
			return
		}
		rawBody, _ := io.ReadAll(c.Request.Body)
		c.Request.Body = io.NopCloser(bytes.NewReader(rawBody))
		idemKey := strings.TrimSpace(c.GetHeader("Idempotency-Key"))
		eligible := idemKey != "" && idempotencyEligible(c.Request.Method, c.FullPath(), path)
		hash := sha256.Sum256(append([]byte(c.Request.Method+" "+path+"\n"), rawBody...))
		reqHash := hex.EncodeToString(hash[:])
		ctx := c.Request.Context()
		if eligible {
			rec, err := srv.store.GetIdempotency(ctx, principal.KeyID, idemKey)
			if err == nil {
				if rec.Method != c.Request.Method || rec.Path != path || rec.RequestHash != reqHash {
					writeProblem(c, http.StatusConflict, "idempotency_conflict", "Idempotency-Key reused with a different request", "the same Idempotency-Key was used for different input")
					c.Abort()
					return
				}
				c.Header("Content-Type", rec.ContentType)
				c.Header("Idempotency-Replayed", "true")
				c.Data(rec.Status, rec.ContentType, rec.ResponseBody)
				c.Abort()
				return
			}
		}
		cw := &captureWriter{ResponseWriter: c.Writer}
		c.Writer = cw
		c.Next()
		status := c.Writer.Status()
		contentType := c.Writer.Header().Get("Content-Type")
		if eligible && status >= 200 && status < 300 && !containsSensitiveResponseKey(cw.body.Bytes()) {
			_ = srv.store.PutIdempotency(ctx, store.IdempotencyRecord{PrincipalID: principal.KeyID, Key: idemKey, Method: c.Request.Method, Path: path, RequestHash: reqHash, Status: status, ContentType: contentType, ResponseBody: cw.body.Bytes()})
		}
		resource := resourceFromPath(path)
		actorUserID := principal.UserID
		_ = srv.store.InsertAudit(ctx, store.AuditEntry{ActorKeyID: principal.KeyID, ActorUserID: actorUserID, ActorName: principal.Name, Action: c.Request.Method + " " + resource, Resource: resource, ResourceID: c.Param("id"), RequestID: requestIDFrom(ctx), Status: status, Metadata: []byte(`{}`)})
	}
}

func resourceFromPath(p string) string {
	parts := strings.Split(strings.Trim(p, "/"), "/")
	if len(parts) >= 3 {
		return parts[2]
	}
	return p
}

var _ = auth.Principal{}
