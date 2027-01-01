// Package httpapi wires the Event Center HTTP surface and its middleware.
package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/observability"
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
	r.Use(noStoreSensitiveMiddleware())
	r.Use(authMiddleware())
	r.Use(limiters.keyMiddleware())
	r.Use(managementMiddleware(srv))
	r.Use(hookBodyMiddleware(srv.cfg.BodyLimitBytes, srv.metrics))
	r.Use(mcpBodyLimitMiddleware(srv.cfg.BodyLimitBytes))
	r.Use(receiverBodyLimitMiddleware(srv.cfg.BodyLimitBytes, srv.cfg.ManagementBodyLimitBytes))
	r.Use(connectionBodyGuardMiddleware())
	r.Use(subscriptionPayloadGuardMiddleware())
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
		meta := requestMeta{IP: c.ClientIP(), UserAgent: c.Request.UserAgent()}
		c.Set("request_id", id)
		c.Set("request_meta", meta)
		c.Header("X-Request-ID", id)
		ctx := context.WithValue(c.Request.Context(), requestIDKey{}, id)
		ctx = context.WithValue(ctx, requestMetaKey{}, meta)
		c.Request = c.Request.WithContext(ctx)
		c.Next()
	}
}

type requestIDKey struct{}

type requestMeta struct {
	IP        string
	UserAgent string
}

type requestMetaKey struct{}

func requestMetaFrom(ctx context.Context) requestMeta {
	if g, ok := ctx.(interface{ Get(any) (any, bool) }); ok {
		if v, ok := g.Get("request_meta"); ok {
			if m, ok := v.(requestMeta); ok {
				return m
			}
		}
	}
	v, _ := ctx.Value(requestMetaKey{}).(requestMeta)
	return v
}

func requestIDFrom(ctx context.Context) string {
	if g, ok := ctx.(interface{ Get(any) (any, bool) }); ok {
		if v, ok := g.Get("request_id"); ok {
			if s, ok := v.(string); ok {
				return s
			}
		}
	}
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

// boundedSubscriptionBodyKey carries the bounded raw request body from receiverBodyLimitMiddleware to
// subscriptionPayloadGuardMiddleware for the three guarded subscription routes only, so the guard never reads the
// request stream a second time.
const boundedSubscriptionBodyKey = "bounded_subscription_request_body"

// isManagementSubscriptionMutation limits bounded body reads and payload inspection to the two management
// subscription routes whose optional instruction pointers need explicit-null guarding. Other management routes keep
// their existing behavior.
func isManagementSubscriptionMutation(method, fullPath string) bool {
	switch method {
	case http.MethodPost:
		return fullPath == "/api/v1/subscriptions"
	case http.MethodPatch:
		return fullPath == "/api/v1/subscriptions/:id"
	}
	return false
}

// receiverBodyLimitMiddleware bounds body reads on the independent receiver surface (including the public pair
// endpoint) with receiverLimit and on management subscription create/update routes with managementLimit, before
// schema validation or strict binding. Both limits are separate because management subscription bodies carry
// structured filters and up to 16000-code-point instructions; a small webhook/receiver limit must not reject valid
// management payloads. It returns the same RFC 9457 problem shape as other limits, aborts on read failures so
// partial bodies never reach downstream handlers, and hands the bounded bytes to the subscription payload guard
// through the gin context.
func receiverBodyLimitMiddleware(receiverLimit, managementLimit int64) gin.HandlerFunc {
	if receiverLimit <= 0 {
		receiverLimit = 1 << 20
	}
	if managementLimit <= 0 {
		managementLimit = 1 << 20
	}
	return func(c *gin.Context) {
		isReceiver := isReceiverPath(c.Request.URL.Path)
		isManagement := isManagementSubscriptionMutation(c.Request.Method, c.FullPath())
		if (!isReceiver && !isManagement) || c.Request.Body == nil || c.Request.Method == http.MethodGet || c.Request.Method == http.MethodHead {
			c.Next()
			return
		}
		effective := receiverLimit
		if isManagement {
			effective = managementLimit
		}
		if c.Request.ContentLength > effective {
			writeProblem(c, http.StatusRequestEntityTooLarge, "payload_too_large", "Payload Too Large", "request body exceeds limit")
			c.Abort()
			return
		}
		body, err := io.ReadAll(io.LimitReader(c.Request.Body, effective+1))
		if err != nil {
			writeProblem(c, http.StatusBadRequest, "bad_request", "Bad Request", "could not read request body")
			c.Abort()
			return
		}
		if int64(len(body)) > effective {
			writeProblem(c, http.StatusRequestEntityTooLarge, "payload_too_large", "Payload Too Large", "request body exceeds limit")
			c.Abort()
			return
		}
		c.Request.Body = io.NopCloser(bytes.NewReader(body))
		// Only the three subscription payload guard routes keep the raw bytes; receiver pairing codes and other
		// receiver bodies are bounded and restored but never retained in the gin context.
		if isSubscriptionGuardRoute(c.Request.Method, c.FullPath()) {
			c.Set(boundedSubscriptionBodyKey, body)
		}
		c.Next()
	}
}

// hookBodyMiddleware reads the raw webhook body (bounded by the configured limit) so signatures can be verified.
func hookBodyMiddleware(limit int64, metrics *observability.Metrics) gin.HandlerFunc {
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
			metrics.RecordValidationFailure()
			writeProblem(c, http.StatusBadRequest, "bad_request", "Bad Request", "could not read request body")
			c.Abort()
			return
		}
		if int64(len(body)) > limit {
			metrics.RecordValidationFailure()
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
	"GET /api/v1/sources":                                     "sources:read",
	"POST /api/v1/sources":                                    "sources:write",
	"GET /api/v1/sources/:id":                                 "sources:read",
	"PATCH /api/v1/sources/:id":                               "sources:write",
	"DELETE /api/v1/sources/:id":                              "sources:write",
	"GET /api/v1/sources/:id/webhook":                         "sources:read",
	"POST /api/v1/sources/:id/webhook/rotate-secret":          "sources:write",
	"POST /api/v1/sources/:id/webhook/verify":                 "sources:write",
	"GET /api/v1/sources/:id/watcher":                         "sources:read",
	"PATCH /api/v1/sources/:id/watcher":                       "sources:write",
	"POST /api/v1/sources/:id/watcher/check":                  "sources:write",
	"GET /api/v1/consumers":                                   "consumers:read",
	"POST /api/v1/consumers":                                  "consumers:write",
	"GET /api/v1/consumers/:id":                               "consumers:read",
	"PATCH /api/v1/consumers/:id":                             "consumers:write",
	"DELETE /api/v1/consumers/:id":                            "consumers:write",
	"POST /api/v1/consumers/:id/connections":                  "consumers:write",
	"GET /api/v1/consumers/:id/connections":                   "consumers:read",
	"DELETE /api/v1/consumers/:id/connections/:connection_id": "consumers:write",
	"GET /api/v1/keys":                                        "keys:manage",
	"POST /api/v1/keys":                                       "keys:manage",
	"DELETE /api/v1/keys/:id":                                 "keys:manage",
	"DELETE /api/v1/keys/:id/permanent":                       "keys:manage",
	"GET /api/v1/audit-logs":                                  "audit:read",
	"GET /api/v1/overview":                                    "events:read",
	"GET /api/v1/settings":                                    "settings:read",
	"GET /api/v1/subscriptions":                               "subscriptions:read",
	"POST /api/v1/subscriptions":                              "subscriptions:write",
	"POST /api/v1/subscriptions/preview":                      "subscriptions:read",
	"GET /api/v1/subscriptions/:id":                           "subscriptions:read",
	"PATCH /api/v1/subscriptions/:id":                         "subscriptions:write",
	"DELETE /api/v1/subscriptions/:id":                        "subscriptions:write",
	"GET /api/v1/events":                                      "events:read",
	"GET /api/v1/events/:id":                                  "events:read",
	"GET /api/v1/events/:id/raw":                              "events:read",
	"POST /api/v1/events/:id/replay":                          "deliveries:replay",
	"GET /api/v1/deliveries":                                  "events:read",
	"POST /api/v1/deliveries/claim":                           "deliveries:consume",
	"GET /api/v1/deliveries/stream":                           "deliveries:consume",
	"POST /api/v1/deliveries/:id/ack":                         "deliveries:consume",
	"POST /api/v1/deliveries/:id/nack":                        "deliveries:consume",
	"POST /api/v1/deliveries/:id/replay":                      "deliveries:replay",
}

var publicAuthRoutes = map[string]bool{
	"GET /api/v1/auth/setup/status":          true,
	"POST /api/v1/auth/setup":                true,
	"POST /api/v1/auth/login":                true,
	"POST /api/v1/auth/passkey/login/begin":  true,
	"POST /api/v1/auth/passkey/login/finish": true,
}

var mfaAllowedRoutes = map[string]bool{
	"GET /api/v1/auth/me":                   true,
	"POST /api/v1/auth/logout":              true,
	"POST /api/v1/auth/mfa/totp/verify":     true,
	"POST /api/v1/auth/mfa/recovery/verify": true,
	"POST /api/v1/auth/mfa/passkey/begin":   true,
	"POST /api/v1/auth/mfa/passkey/finish":  true,
}

var sessionOnlyAuthRoutes = map[string]bool{
	"GET /api/v1/auth/me":                        true,
	"POST /api/v1/auth/logout":                   true,
	"GET /api/v1/auth/sessions":                  true,
	"POST /api/v1/auth/sessions/revoke-others":   true,
	"DELETE /api/v1/auth/sessions/:id":           true,
	"POST /api/v1/auth/password":                 true,
	"POST /api/v1/auth/mfa/totp/begin":           true,
	"POST /api/v1/auth/mfa/totp/confirm":         true,
	"POST /api/v1/auth/mfa/totp/disable":         true,
	"POST /api/v1/auth/mfa/totp/verify":          true,
	"POST /api/v1/auth/mfa/recovery/verify":      true,
	"POST /api/v1/auth/mfa/recovery/regenerate":  true,
	"POST /api/v1/auth/mfa/passkey/begin":        true,
	"POST /api/v1/auth/mfa/passkey/finish":       true,
	"GET /api/v1/auth/passkeys":                  true,
	"POST /api/v1/auth/passkeys/register/begin":  true,
	"POST /api/v1/auth/passkeys/register/finish": true,
	"DELETE /api/v1/auth/passkeys/:id":           true,
}

func allowedOriginsFrom(srv *Server) map[string]bool {
	out := make(map[string]bool)
	if srv == nil {
		return out
	}
	if u, err := url.Parse(srv.cfg.PublicBaseURL); err == nil && u.Scheme != "" && u.Host != "" {
		out[strings.ToLower(u.Scheme+"://"+u.Host)] = true
	}
	for _, raw := range srv.cfg.WebAuthnRPOrigins {
		if u, err := url.Parse(raw); err == nil && u.Scheme != "" && u.Host != "" {
			out[strings.ToLower(u.Scheme+"://"+u.Host)] = true
		}
	}
	return out
}

func isWriteMethod(method string) bool {
	return method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions
}

const receiverPairPath = "/api/v1/receiver/pair"

// isReceiverPath reports whether path belongs to the independent receiver surface.
func isReceiverPath(path string) bool {
	return path == "/api/v1/receiver" || strings.HasPrefix(path, "/api/v1/receiver/")
}

// noStoreSensitiveMiddleware marks receiver traffic and connection issuance as non-cacheable, including errors.
func noStoreSensitiveMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		p := c.Request.URL.Path
		if isReceiverPath(p) || (c.Request.Method == http.MethodPost && strings.HasPrefix(p, "/api/v1/consumers/") && strings.HasSuffix(p, "/connections")) {
			c.Header("Cache-Control", "no-store")
		}
		c.Next()
	}
}

func checkSameOrigin(c *gin.Context, srv *Server, requireHeader bool) bool {
	if !isWriteMethod(c.Request.Method) {
		return true
	}
	allowed := allowedOriginsFrom(srv)
	origin := strings.TrimSpace(c.GetHeader("Origin"))
	if origin != "" {
		if u, err := url.Parse(origin); err != nil || !allowed[strings.ToLower(u.Scheme+"://"+u.Host)] {
			return false
		}
	} else if ref := strings.TrimSpace(c.GetHeader("Referer")); ref != "" {
		if u, err := url.Parse(ref); err != nil || !allowed[strings.ToLower(u.Scheme+"://"+u.Host)] {
			return false
		}
	}
	if requireHeader && !strings.EqualFold(strings.TrimSpace(c.GetHeader("X-Requested-With")), "fetch") {
		return false
	}
	return true
}

func authMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		path := c.Request.URL.Path
		if isMCPPath(path) {
			var srv *Server
			if v, ok := c.Get("server"); ok {
				srv, _ = v.(*Server)
			}
			if !mcpOriginAllowed(c, srv) {
				writeProblem(c, http.StatusForbidden, "csrf_failed", "Forbidden", "cross-origin request denied")
				c.Abort()
				return
			}
			var token string
			if header := c.GetHeader("Authorization"); strings.HasPrefix(header, "Bearer ") {
				token = strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
			}
			if token == "" {
				c.Header("WWW-Authenticate", "Bearer")
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "Bearer API key required")
				c.Abort()
				return
			}
			authenticate := authenticateFromGin(c)
			if authenticate == nil {
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "authentication is not configured")
				c.Abort()
				return
			}
			principal, err := authenticate(c.Request.Context(), token)
			if err != nil {
				c.Header("WWW-Authenticate", "Bearer")
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "invalid or revoked API key")
				c.Abort()
				return
			}
			c.Request = c.Request.WithContext(auth.WithPrincipal(c.Request.Context(), principal))
			c.Set("principal", principal)
			c.Next()
			return
		}
		if !strings.HasPrefix(path, "/api/v1/") {
			c.Next()
			return
		}
		if isReceiverPath(path) {
			if path == receiverPairPath {
				// The one-time pairing code is the credential; cookies and other headers are ignored.
				c.Next()
				return
			}
			var srv *Server
			if v, ok := c.Get("server"); ok {
				srv, _ = v.(*Server)
			}
			header := c.GetHeader("Authorization")
			if !strings.HasPrefix(header, "Bearer ") {
				c.Header("WWW-Authenticate", "Bearer")
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "receiver bearer token required")
				c.Abort()
				return
			}
			token := strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
			if srv == nil || srv.store == nil {
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "authentication is not configured")
				c.Abort()
				return
			}
			principal, err := auth.AuthenticateReceiver(c.Request.Context(), srv.store, token)
			if err != nil {
				c.Header("WWW-Authenticate", "Bearer")
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "invalid or revoked receiver token")
				c.Abort()
				return
			}
			c.Request = c.Request.WithContext(auth.WithReceiver(c.Request.Context(), principal))
			c.Set("receiver", principal)
			c.Next()
			return
		}
		routeKey := c.Request.Method + " " + c.FullPath()
		var srv *Server
		if v, ok := c.Get("server"); ok {
			srv, _ = v.(*Server)
		}
		header := c.GetHeader("Authorization")
		if strings.HasPrefix(header, "Bearer ") {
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
			scope, ok := scopeByRoute[routeKey]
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
			return
		}
		if publicAuthRoutes[routeKey] {
			if !checkSameOrigin(c, srv, false) {
				writeProblem(c, http.StatusForbidden, "csrf_failed", "Forbidden", "cross-origin request denied")
				c.Abort()
				return
			}
			c.Next()
			return
		}
		if rawCookie, err := c.Cookie(auth.SessionCookieName); err == nil && strings.TrimSpace(rawCookie) != "" {
			if srv == nil || srv.store == nil {
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "authentication is not configured")
				c.Abort()
				return
			}
			ses, user, err := srv.store.FindActiveAdminSession(c.Request.Context(), auth.HashKey(strings.TrimSpace(rawCookie)), srv.cfg.SessionIdleTTL)
			if err != nil {
				writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "invalid or expired session")
				c.Abort()
				return
			}
			if !checkSameOrigin(c, srv, true) {
				writeProblem(c, http.StatusForbidden, "csrf_failed", "Forbidden", "CSRF check failed")
				c.Abort()
				return
			}
			if ses.Kind == "mfa_pending" && !mfaAllowedRoutes[routeKey] {
				writeProblem(c, http.StatusUnauthorized, "mfa_required", "Unauthorized", "multi-factor verification required")
				c.Abort()
				return
			}
			userID := user.ID
			sesID := ses.ID
			scopes := make(map[string]bool, len(auth.AdminManagementScopes))
			for _, sc := range auth.AdminManagementScopes {
				scopes[sc] = true
			}
			principal := auth.Principal{
				AuthKind:    "admin_user",
				UserID:      &userID,
				SessionID:   &sesID,
				SessionKind: ses.Kind,
				Name:        "admin:" + user.Username,
				Scopes:      scopes,
			}
			if !sessionOnlyAuthRoutes[routeKey] {
				scope, ok := scopeByRoute[routeKey]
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
			}
			c.Request = c.Request.WithContext(auth.WithPrincipal(c.Request.Context(), principal))
			c.Set("principal", principal)
			c.Next()
			return
		}
		writeProblem(c, http.StatusUnauthorized, "unauthorized", "Unauthorized", "authentication required")
		c.Abort()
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
			detail := err.Error()
			if isReceiverPath(c.Request.URL.Path) {
				detail = "invalid request"
			}
			writeProblem(c, http.StatusBadRequest, "bad_request", "Bad Request", detail)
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
	r.Any("/mcp", gin.WrapH(srv.mcpHTTPHandler()))
	r.NoRoute(func(c *gin.Context) {
		p := c.Request.URL.Path
		if srv.cfg.WebDir != "" && (c.Request.Method == http.MethodGet || c.Request.Method == http.MethodHead) &&
			!strings.HasPrefix(p, "/api/") && p != "/api" && !strings.HasPrefix(p, "/hooks/") && p != "/hooks" && !isMCPPath(p) {
			if serveSPA(c, srv.cfg.WebDir) {
				return
			}
		}
		writeProblem(c, http.StatusNotFound, "not_found", "Not Found", "route not found")
	})
}

func serveSPA(c *gin.Context, webDir string) bool {
	absRoot, err := filepath.Abs(webDir)
	if err != nil {
		return false
	}
	cleanURL := path.Clean("/" + strings.TrimLeft(c.Request.URL.Path, "/"))
	rel := filepath.FromSlash(strings.TrimPrefix(cleanURL, "/"))
	candidate := filepath.Join(absRoot, rel)
	// Reject any path escape outside absRoot.
	if candidate != absRoot && !strings.HasPrefix(candidate, absRoot+string(os.PathSeparator)) {
		return false
	}
	if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
		if strings.HasPrefix(cleanURL, "/assets/") || strings.HasPrefix(cleanURL, "/static/") {
			c.Header("Cache-Control", "public, max-age=31536000, immutable")
		} else if filepath.Base(candidate) == "index.html" {
			c.Header("Cache-Control", "no-cache")
		}
		http.ServeFile(c.Writer, c.Request, candidate)
		return true
	}
	// Do not mask missing static bundle files behind index.html.
	if strings.HasPrefix(cleanURL, "/assets/") || strings.HasPrefix(cleanURL, "/static/") {
		return false
	}
	indexPath := filepath.Join(absRoot, "index.html")
	if info, err := os.Stat(indexPath); err == nil && !info.IsDir() {
		c.Header("Cache-Control", "no-cache")
		http.ServeFile(c.Writer, c.Request, indexPath)
		return true
	}
	return false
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
