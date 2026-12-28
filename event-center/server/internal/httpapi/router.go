// Package httpapi wires the Event Center HTTP surface and its middleware.
package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
)

// Dependencies are the collaborators the HTTP layer needs. A nil Server builds health-only routes for unit tests.
type Dependencies struct {
	Logger *zap.Logger
	Server *Server
	Ready  func(context.Context) error
}

// NewRouter builds the Gin engine, middleware and the generated strict server routes.
func NewRouter(deps Dependencies) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.MaxMultipartMemory = 1 << 20
	r.Use(gin.Recovery())
	r.Use(requestIDMiddleware())
	if deps.Logger != nil {
		r.Use(requestLogger(deps.Logger))
	}
	srv := deps.Server
	if srv == nil {
		srv = &Server{ready: deps.Ready}
	}
	r.Use(func(c *gin.Context) {
		c.Set("server", srv)
		c.Next()
	})
	limiters := newRateLimiters(srv.cfg)
	r.Use(limiters.globalMiddleware())
	r.Use(authMiddleware())
	r.Use(limiters.keyMiddleware())
	r.Use(managementMiddleware(srv))
	r.Use(hookBodyMiddleware(srv.cfg.BodyLimitBytes))
	r.Use(newRequestValidationMiddleware(srv.cfg))
	registerRoutes(r, srv)
	return r
}

func requestIDMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := strings.TrimSpace(c.GetHeader("X-Request-ID"))
		if id == "" {
			id = uuid.NewString()
		}
		c.Set("request_id", id)
		c.Header("X-Request-ID", id)
		c.Request = c.Request.WithContext(context.WithValue(c.Request.Context(), requestIDKey{}, id))
		c.Next()
	}
}

type requestIDKey struct{}

func requestIDFrom(ctx context.Context) string {
	v, _ := ctx.Value(requestIDKey{}).(string)
	return v
}

func requestLogger(logger *zap.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		// Never log Authorization headers, request bodies or webhook secrets.
		logger.Info("http_request",
			zap.String("method", c.Request.Method),
			zap.String("path", c.FullPath()),
			zap.Int("status", c.Writer.Status()),
			zap.String("request_id", c.GetString("request_id")),
			zap.Duration("latency", time.Since(start)),
		)
	}
}

// hookBodyMiddleware reads the raw webhook body (bounded by the configured limit) so signatures can be verified.
func hookBodyMiddleware(limit int64) gin.HandlerFunc {
	if limit <= 0 {
		limit = 1 << 20
	}
	return func(c *gin.Context) {
		if c.Request.Method != http.MethodPost || !strings.HasPrefix(c.Request.URL.Path, "/hooks/") {
			c.Next()
			return
		}
		body, err := io.ReadAll(io.LimitReader(c.Request.Body, limit+1))
		if err != nil {
			writeProblem(c, http.StatusBadRequest, "bad_request", "Bad Request", "could not read request body")
			c.Abort()
			return
		}
		if int64(len(body)) > limit {
			writeProblem(c, http.StatusRequestEntityTooLarge, "payload_too_large", "Payload Too Large", "webhook body exceeds limit")
			c.Abort()
			return
		}
		c.Request.Body = io.NopCloser(bytes.NewReader(body))
		ctx := withHookRequest(c.Request.Context(), hookRequest{raw: body, headers: c.Request.Header.Clone()})
		c.Request = c.Request.WithContext(ctx)
		c.Set("hook_request", hookRequest{raw: body, headers: c.Request.Header.Clone()})
		c.Next()
	}
}

var scopeByRoute = map[string]string{
	"GET /api/v1/sources":                            "sources:read",
	"POST /api/v1/sources":                           "sources:write",
	"GET /api/v1/sources/:id":                        "sources:read",
	"PATCH /api/v1/sources/:id":                      "sources:write",
	"DELETE /api/v1/sources/:id":                     "sources:write",
	"GET /api/v1/sources/:id/webhook":                "sources:read",
	"POST /api/v1/sources/:id/webhook/rotate-secret": "sources:write",
	"POST /api/v1/sources/:id/webhook/verify":        "sources:write",
	"GET /api/v1/sources/:id/watcher":                "sources:read",
	"PATCH /api/v1/sources/:id/watcher":              "sources:write",
	"POST /api/v1/sources/:id/watcher/check":         "sources:write",
	"GET /api/v1/consumers":                          "consumers:read",
	"POST /api/v1/consumers":                         "consumers:write",
	"GET /api/v1/consumers/:id":                      "consumers:read",
	"PATCH /api/v1/consumers/:id":                    "consumers:write",
	"POST /api/v1/consumers/:id/keys":                "keys:manage",
	"DELETE /api/v1/keys/:id":                        "keys:manage",
	"GET /api/v1/subscriptions":                      "subscriptions:read",
	"POST /api/v1/subscriptions":                     "subscriptions:write",
	"GET /api/v1/subscriptions/:id":                  "subscriptions:read",
	"PATCH /api/v1/subscriptions/:id":                "subscriptions:write",
	"DELETE /api/v1/subscriptions/:id":               "subscriptions:write",
	"GET /api/v1/events":                             "events:read",
	"GET /api/v1/events/:id":                         "events:read",
	"GET /api/v1/deliveries":                         "events:read",
	"POST /api/v1/deliveries/claim":                  "deliveries:consume",
	"POST /api/v1/deliveries/:id/ack":                "deliveries:consume",
	"POST /api/v1/deliveries/:id/nack":               "deliveries:consume",
	"POST /api/v1/deliveries/:id/replay":             "deliveries:replay",
}

func authMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		path := c.Request.URL.Path
		if !strings.HasPrefix(path, "/api/v1/") {
			c.Next()
			return
		}
		header := c.GetHeader("Authorization")
		if !strings.HasPrefix(header, "Bearer ") {
			writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "Bearer API key required")
			c.Abort()
			return
		}
		// The store is reached through the request's server; auth middleware gets it from the context value set in routes.
		authenticate := authenticateFromGin(c)
		if authenticate == nil {
			writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "authentication is not configured")
			c.Abort()
			return
		}
		principal, err := authenticate(c.Request.Context(), strings.TrimPrefix(header, "Bearer "))
		if err != nil {
			writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "invalid or revoked API key")
			c.Abort()
			return
		}
		scope, ok := scopeByRoute[c.Request.Method+" "+c.FullPath()]
		if !ok {
			writeProblem(c, http.StatusForbidden, "forbidden", "Forbidden", "route is not mapped to a scope")
			c.Abort()
			return
		}
		if !principal.Has(scope) {
			writeProblem(c, http.StatusForbidden, "forbidden", "Forbidden", "missing scope: "+scope)
			c.Abort()
			return
		}
		c.Request = c.Request.WithContext(auth.WithPrincipal(c.Request.Context(), principal))
		c.Set("principal", principal)
		c.Next()
	}
}

// authenticateFromGin is a seam filled by registerRoutes through the server instance.
var authenticateHook func(*Server) func(context.Context, string) (auth.Principal, error)

func authenticateFromGin(c *gin.Context) func(context.Context, string) (auth.Principal, error) {
	srv, ok := c.Get("server")
	if !ok {
		return nil
	}
	s, ok := srv.(*Server)
	if !ok || s.store == nil {
		return nil
	}
	return func(ctx context.Context, raw string) (auth.Principal, error) {
		return auth.Authenticate(ctx, s.store, raw)
	}
}

func registerRoutes(r *gin.Engine, srv *Server) {
	strict := gen.NewStrictHandlerWithOptions(srv, nil, gen.StrictGinServerOptions{
		RequestErrorHandlerFunc: func(c *gin.Context, err error) {
			writeProblem(c, http.StatusBadRequest, "bad_request", "Bad Request", err.Error())
		},
		HandlerErrorFunc: func(c *gin.Context, err error) {
			srv.logger().Error("handler_failed", zap.String("request_id", c.GetString("request_id")), zap.String("error", err.Error()))
			writeProblem(c, http.StatusInternalServerError, "internal_error", "Internal Server Error", "internal error")
		},
		ResponseErrorHandlerFunc: func(c *gin.Context, err error) {
			srv.logger().Error("response_failed", zap.String("error", err.Error()))
			writeProblem(c, http.StatusInternalServerError, "internal_error", "Internal Server Error", "internal error")
		},
	})
	gen.RegisterHandlersWithOptions(r, strict, gen.GinServerOptions{
		ErrorHandler: func(c *gin.Context, err error, status int) {
			writeProblem(c, status, "", "Request failed", err.Error())
		},
	})
	r.NoRoute(func(c *gin.Context) {
		writeProblem(c, http.StatusNotFound, "not_found", "Not Found", "route not found")
	})
}

func writeProblem(c *gin.Context, status int, typ, title, detail string) {
	body := map[string]any{"type": "about:blank#" + typ, "title": title, "status": status, "detail": detail, "instance": c.Request.URL.Path}
	if id := c.GetString("request_id"); id != "" {
		body["request_id"] = id
	}
	raw, _ := json.Marshal(body)
	c.Header("Content-Type", "application/problem+json")
	c.Data(status, "application/problem+json", raw)
}
