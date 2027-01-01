package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"

	"github.com/gin-gonic/gin"
)

// subscriptionGuardFieldsByRoute lists the optional pointer fields that must reject explicit JSON null. Generated
// request bodies use optional pointers, so without this guard a null value would look identical to an omitted field
// when the global OpenAPI validator is disabled (or before the handler runs).
var subscriptionGuardFieldsByRoute = map[string][]string{
	"POST /api/v1/subscriptions":               {"consumer_id", "source_id", "title", "enabled", "filter", "instructions"},
	"PATCH /api/v1/subscriptions/:id":          {"title", "enabled", "filter", "upgrade_scope", "instructions", "expected_revision"},
	"PATCH /api/v1/receiver/subscriptions/:id": {"enabled", "instructions", "expected_revision"},
}

// isSubscriptionGuardRoute reports whether the route is one of the three subscription mutation routes whose
// bounded body is inspected for explicit nulls and therefore retained in the gin context.
func isSubscriptionGuardRoute(method, fullPath string) bool {
	_, ok := subscriptionGuardFieldsByRoute[method+" "+fullPath]
	return ok
}

// subscriptionPayloadGuardMiddleware rejects explicit JSON null for subscription instruction fields. It reads the
// already bounded bytes stored by receiverBodyLimitMiddleware instead of touching the request stream again, so it
// never performs an unbounded or duplicate read. It runs for management and receiver subscription mutations, never
// echoes submitted values and returns the sanitized RFC 9457 problem shape.
func subscriptionPayloadGuardMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		fields, ok := subscriptionGuardFieldsByRoute[c.Request.Method+" "+c.FullPath()]
		if !ok {
			c.Next()
			return
		}
		raw, ok := c.Get(boundedSubscriptionBodyKey)
		if !ok {
			c.Next()
			return
		}
		body, _ := raw.([]byte)
		if len(bytes.TrimSpace(body)) == 0 {
			c.Next()
			return
		}
		var object map[string]json.RawMessage
		if err := json.Unmarshal(body, &object); err != nil {
			// Malformed JSON is rejected by the OpenAPI validator or the strict binder below.
			c.Next()
			return
		}
		for _, field := range fields {
			value, present := object[field]
			if present && bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
				writeProblem(c, http.StatusBadRequest, "invalid_request", "Invalid Request", "invalid request")
				c.Abort()
				return
			}
		}
		c.Next()
	}
}
