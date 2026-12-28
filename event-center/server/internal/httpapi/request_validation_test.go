package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/czllo/event-center/server/internal/config"
)

func validationEngine() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(func(c *gin.Context) {
		switch c.Request.URL.Path {
		case "/api/v1/does-not-exist":
			c.AbortWithStatus(404)
			return
		}
		c.Next()
	})
	r.Use(newRequestValidationMiddleware(config.Config{RequestValidationEnabled: true}))
	r.POST("/api/v1/consumers", func(c *gin.Context) { c.Status(http.StatusCreated) })
	r.GET("/api/v1/consumers", func(c *gin.Context) { c.Status(http.StatusOK) })
	r.POST("/hooks/:public_id", func(c *gin.Context) {
		body, _ := io.ReadAll(c.Request.Body)
		c.String(http.StatusOK, string(body))
	})
	return r
}

func validationRequest(r http.Handler, method, path, contentType, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func TestOpenAPIValidationRejectsContractViolationsAsProblem(t *testing.T) {
	r := validationEngine()
	cases := []struct {
		name, method, path, contentType, body string
		status                                int
	}{
		{"missing required name", "POST", "/api/v1/consumers", "application/json", `{}`, 400},
		{"wrong type", "POST", "/api/v1/consumers", "application/json", `{"name":42}`, 400},
		{"too long name", "POST", "/api/v1/consumers", "application/json", `{"name":"` + strings.Repeat("a", 201) + `"}`, 400},
		{"query above maximum", "GET", "/api/v1/consumers?limit=101", "", "", 400},
		{"non-numeric query", "GET", "/api/v1/consumers?limit=abc", "", "", 400},
		{"invalid json", "POST", "/api/v1/consumers", "application/json", `{"name":`, 400},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := validationRequest(r, tc.method, tc.path, tc.contentType, tc.body)
			if rec.Code != tc.status {
				t.Fatalf("status = %d, want %d; body: %s", rec.Code, tc.status, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); ct != "application/problem+json" {
				t.Fatalf("Content-Type = %q", ct)
			}
			var problem map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil || problem["type"] != "about:blank#invalid_request" {
				t.Fatalf("not a rate/invalid request Problem: %v %s", err, rec.Body.String())
			}
		})
	}
}

func TestOpenAPIValidationAcceptsValidRequestsAndPreservesWebhookBytes(t *testing.T) {
	r := validationEngine()
	if rec := validationRequest(r, "POST", "/api/v1/consumers", "application/json", `{"name":"valid"}`); rec.Code != http.StatusCreated {
		t.Fatalf("valid create = %d: %s", rec.Code, rec.Body.String())
	}
	if rec := validationRequest(r, "GET", "/api/v1/consumers?limit=100", "", ""); rec.Code != http.StatusOK {
		t.Fatalf("valid list = %d: %s", rec.Code, rec.Body.String())
	}
	raw := []byte("{\n  \"action\": \"opened\", \"repository\": {\"full_name\":\"owner/repo\"}\n}")
	req := httptest.NewRequest("POST", "/hooks/test-public-id", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-GitHub-Event", "push")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), raw) {
		t.Fatalf("webhook raw body changed: code=%d body=%q", rec.Code, rec.Body.String())
	}
}

func TestOpenAPIValidationCanBeDisabledAndDoesNotTurnUnknownPathsInto400(t *testing.T) {
	gin.SetMode(gin.TestMode)
	off := gin.New()
	off.Use(newRequestValidationMiddleware(config.Config{}))
	off.POST("/api/v1/consumers", func(c *gin.Context) { c.Status(200) })
	if rec := validationRequest(off, "POST", "/api/v1/consumers", "application/json", `{}`); rec.Code != 200 {
		t.Fatalf("disabled validation = %d", rec.Code)
	}
	r := validationEngine()
	if rec := validationRequest(r, "GET", "/not-an-api-path", "", ""); rec.Code != 404 {
		t.Fatalf("unknown path = %d, want 404", rec.Code)
	}
}
