package httpapi

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/czllo/event-center/server/internal/config"
)

func TestSPAStaticHosting(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html><html><body>EventCenterSPA</body></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	assetsDir := filepath.Join(dir, "assets")
	if err := os.MkdirAll(assetsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assetsDir, "app.123.js"), []byte("console.log('ok');"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Sibling file outside web dir to assert path traversal cannot escape.
	outsideSecret := filepath.Join(filepath.Dir(dir), "outside-secret.txt")
	_ = os.WriteFile(outsideSecret, []byte("top-secret"), 0o600)
	t.Cleanup(func() { _ = os.Remove(outsideSecret) })

	srv := &Server{cfg: config.Config{WebDir: dir}}
	r := NewRouter(Dependencies{Server: srv})

	check := func(method, path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	// Root and client-side SPA routes return index.html with no-cache.
	for _, path := range []string{"/", "/sources/123", "/settings/security"} {
		rec := check(http.MethodGet, path)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "EventCenterSPA") {
			t.Fatalf("GET %s = %d %q, want 200 SPA index.html", path, rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "no-cache") {
			t.Fatalf("GET %s Cache-Control = %q, want no-cache", path, cc)
		}
	}

	// Static hashed asset returns 200 with immutable cache header.
	rec := check(http.MethodGet, "/assets/app.123.js")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "console.log('ok')") {
		t.Fatalf("GET asset = %d %q", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Fatalf("asset Cache-Control = %q, want immutable", cc)
	}

	// Path traversal does not disclose sibling files.
	rec = check(http.MethodGet, "/../outside-secret.txt")
	if strings.Contains(rec.Body.String(), "top-secret") {
		t.Fatalf("path traversal leaked secret: %d %q", rec.Code, rec.Body.String())
	}

	// Unknown /api/* and /hooks/* remain RFC 9457 JSON 404/401 (not SPA index.html).
	req := httptest.NewRequest(http.MethodGet, "/hooks/missing/subpath", nil)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Header().Get("Content-Type"), "application/problem+json") || strings.Contains(rec.Body.String(), "EventCenterSPA") {
		t.Fatalf("GET /hooks/missing/subpath = %d %q %q, want 404 problem+json", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	rec = check(http.MethodGet, "/api/v1/unknown-route")
	if (rec.Code != http.StatusNotFound && rec.Code != http.StatusUnauthorized) || !strings.Contains(rec.Header().Get("Content-Type"), "application/problem+json") {
		t.Fatalf("GET /api/v1/unknown-route = %d %q %q, want 404/401 problem+json", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	// Authenticated unknown /api/* specifically returns 404 problem+json (never SPA index.html).
	rec = check(http.MethodGet, "/api/nonexistent")
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Header().Get("Content-Type"), "application/problem+json") {
		t.Fatalf("GET /api/nonexistent = %d %q %q, want 404 problem+json", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
}
