package httpapi

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/auth"
	"github.com/czllo/event-center/server/internal/config"
	protocol "github.com/czllo/event-center/server/internal/mcp"
)

func mcpLimitedEngine(cfg configConfigForMCPTest) *gin.Engine {
	gin.SetMode(gin.TestMode)
	limiters := newRateLimiters(cfg.config())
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
	r.POST("/mcp", func(c *gin.Context) { c.Status(http.StatusOK) })
	return r
}

type configConfigForMCPTest struct {
	globalBurst int
	apiBurst    int
}

func (c configConfigForMCPTest) config() config.Config {
	cfg := limitedConfig()
	if c.globalBurst > 0 {
		cfg.RateLimitGlobalBurst = c.globalBurst
	}
	if c.apiBurst > 0 {
		cfg.RateLimitAPIBurst = c.apiBurst
	}
	return cfg
}

func TestRateLimitMCPByAuthenticatedKey(t *testing.T) {
	r := mcpLimitedEngine(configConfigForMCPTest{globalBurst: 100, apiBurst: 2})
	keyA := uuid.NewString()
	keyB := uuid.NewString()
	for i := 0; i < 2; i++ {
		if rec := hit(r, http.MethodPost, "/mcp", keyA); rec.Code != http.StatusOK {
			t.Fatalf("allowed /mcp request %d = %d", i, rec.Code)
		}
	}
	rec := hit(r, http.MethodPost, "/mcp", keyA)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("/mcp burst overflow = %d, want 429", rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" || rec.Header().Get("Content-Type") != "application/problem+json" {
		t.Fatalf("/mcp 429 headers missing: %v", rec.Header())
	}
	if rec := hit(r, http.MethodPost, "/mcp", keyB); rec.Code != http.StatusOK {
		t.Fatalf("different key must not inherit /mcp bucket, got %d", rec.Code)
	}
}

func TestRateLimitMCPGlobalBackstop(t *testing.T) {
	r := mcpLimitedEngine(configConfigForMCPTest{globalBurst: 1, apiBurst: 100})
	if rec := hit(r, http.MethodPost, "/mcp", uuid.NewString()); rec.Code != http.StatusOK {
		t.Fatalf("first /mcp request = %d", rec.Code)
	}
	if rec := hit(r, http.MethodPost, "/mcp", uuid.NewString()); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("global /mcp backstop = %d, want 429", rec.Code)
	}
}

func TestMCPObjectSchemaAndErrorContract(t *testing.T) {
	schema := mcpObject(map[string]any{"a": map[string]any{"type": "string"}}, "a")
	if schema["type"] != "object" {
		t.Fatalf("schema type = %v, want object", schema["type"])
	}
	if ap, ok := schema["additionalProperties"].(bool); !ok || ap {
		t.Fatalf("additionalProperties = %v, want false", schema["additionalProperties"])
	}
	required, ok := schema["required"].([]string)
	if !ok || len(required) != 1 || required[0] != "a" {
		t.Fatalf("required = %#v, want [a]", schema["required"])
	}
	noRequired := mcpObject(nil)
	if _, exists := noRequired["required"]; exists {
		t.Fatalf("empty required list should be omitted: %v", noRequired)
	}
	if props, ok := noRequired["properties"].(map[string]any); !ok || len(props) != 0 {
		t.Fatalf("nil properties should become empty object: %v", noRequired["properties"])
	}

	err := mcpError("conflict", "already exists")
	var pub *protocol.PublicError
	if !errors.As(err, &pub) || pub.Code != "conflict" || pub.Message != "already exists" {
		t.Fatalf("mcpError returned %#v, want PublicError conflict/already exists", err)
	}
}

func TestMCPToolScopeAndAdminRules(t *testing.T) {
	tool := mcpTool{routes: []string{"GET /api/v1/subscriptions", "POST /api/v1/subscriptions"}}
	reader := auth.Principal{Scopes: map[string]bool{"subscriptions:read": true}}
	if mcpToolAllowed(reader, tool) {
		t.Fatal("all listed routes must be satisfied")
	}
	writer := auth.Principal{Scopes: map[string]bool{"subscriptions:read": true, "subscriptions:write": true}}
	if !mcpToolAllowed(writer, tool) {
		t.Fatal("principal with both route scopes should be allowed")
	}
	unmapped := mcpTool{routes: []string{"GET /api/v1/not-mapped"}}
	if mcpToolAllowed(writer, unmapped) {
		t.Fatal("unmapped route must never be allowed")
	}
	replay := mcpTool{routes: []string{"POST /api/v1/events/:id/replay"}, admin: true}
	replayScopes := auth.Principal{Scopes: map[string]bool{"deliveries:replay": true}}
	if mcpToolAllowed(replayScopes, replay) {
		t.Fatal("deliveries:replay alone must not satisfy the admin tool")
	}
	fullAdminScopes := map[string]bool{}
	for _, scope := range auth.AdminManagementScopes {
		fullAdminScopes[scope] = true
	}
	fullAdmin := auth.Principal{AuthKind: "api_key", Scopes: fullAdminScopes}
	if !mcpToolAllowed(fullAdmin, replay) {
		t.Fatal("api key carrying every AdminManagementScopes entry should pass the admin check")
	}
	if !mcpToolReadOnly(mcpTool{name: "list_sources", routes: []string{"GET /api/v1/sources"}}) {
		t.Fatal("GET-only tool should be read-only")
	}
	if !mcpToolReadOnly(mcpTool{name: "preview_subscription", routes: []string{"POST /api/v1/subscriptions/preview"}}) {
		t.Fatal("preview_subscription should be marked read-only")
	}
	if mcpToolReadOnly(mcpTool{name: "create_webhook", routes: []string{"POST /api/v1/sources"}}) {
		t.Fatal("create_webhook must not be marked read-only")
	}
}

func TestMCPNoStoreResponsesOverridesCacheHeader(t *testing.T) {
	for name, write := range map[string]func(http.ResponseWriter){
		"explicit header": func(w http.ResponseWriter) {
			w.Header().Set("Cache-Control", "no-cache, no-transform")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		},
		"implicit header": func(w http.ResponseWriter) {
			w.Header().Set("Cache-Control", "no-cache, no-transform")
			_, _ = w.Write([]byte(`{"ok":true}`))
		},
	} {
		rec := httptest.NewRecorder()
		handler := mcpNoStoreResponses(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { write(w) }))
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/mcp", nil))
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: MCP response = %d Cache-Control %q, want 200 no-store", name, rec.Code, rec.Header().Get("Cache-Control"))
		}
	}
}

func TestMCPRouteIsNotSPAOrOpenAPIProblem(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("EventCenterSPA"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv := &Server{cfg: config.Config{WebDir: dir, BodyLimitBytes: 1 << 20, RequestValidationEnabled: true}}
	r := NewRouter(Dependencies{Server: srv})

	// The SPA still serves ordinary routes.
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/sources/123", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "EventCenterSPA") {
		t.Fatalf("SPA route = %d %q, want index.html", rec.Code, rec.Body.String())
	}
	// /mcp is handled by its own auth layer, never by the SPA or REST OpenAPI validator.
	for _, path := range []string{"/mcp", "/mcp/anything"} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("GET %s = %d, want 401", path, rec.Code)
		}
		if !strings.Contains(rec.Header().Get("Content-Type"), "application/problem+json") {
			t.Fatalf("GET %s Content-Type = %q, want problem+json", path, rec.Header().Get("Content-Type"))
		}
		if strings.Contains(rec.Body.String(), "EventCenterSPA") {
			t.Fatalf("GET %s returned SPA content: %s", path, rec.Body.String())
		}
	}
}
