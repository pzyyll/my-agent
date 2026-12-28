package httpapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"strings"
	"time"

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

// managementMiddleware implements Idempotency-Key replay for management writes and writes redacted audit rows.
func managementMiddleware(srv *Server) gin.HandlerFunc {
	return func(c *gin.Context) {
		if srv.store == nil || !strings.HasPrefix(c.Request.URL.Path, "/api/v1/") || c.Request.Method == http.MethodGet {
			c.Next()
			return
		}
		rawBody, _ := io.ReadAll(c.Request.Body)
		c.Request.Body = io.NopCloser(bytes.NewReader(rawBody))
		idemKey := strings.TrimSpace(c.GetHeader("Idempotency-Key"))
		hash := sha256.Sum256(append([]byte(c.Request.Method+" "+c.Request.URL.Path+"\n"), rawBody...))
		reqHash := hex.EncodeToString(hash[:])
		ctx := c.Request.Context()
		if idemKey != "" {
			rec, err := srv.store.GetIdempotency(ctx, idemKey)
			if err == nil {
				if rec.Method != c.Request.Method || rec.Path != c.Request.URL.Path || rec.RequestHash != reqHash {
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
		if idemKey != "" && status >= 200 && status < 300 {
			_ = srv.store.PutIdempotency(ctx, store.IdempotencyRecord{Key: idemKey, Method: c.Request.Method, Path: c.Request.URL.Path, RequestHash: reqHash, Status: status, ContentType: contentType, ResponseBody: cw.body.Bytes()})
		}
		if p, ok := auth.PrincipalFrom(ctx); ok {
			resource := resourceFromPath(c.Request.URL.Path)
			_ = srv.store.InsertAudit(ctx, store.AuditEntry{ActorKeyID: p.KeyID, ActorName: p.Name, Action: c.Request.Method + " " + resource, Resource: resource, ResourceID: c.Param("id"), RequestID: requestIDFrom(ctx), Status: status, Metadata: []byte(`{}`)})
		}
	}
}

func resourceFromPath(p string) string {
	parts := strings.Split(strings.Trim(p, "/"), "/")
	if len(parts) >= 3 {
		return parts[2]
	}
	return p
}

var _ = time.Now
