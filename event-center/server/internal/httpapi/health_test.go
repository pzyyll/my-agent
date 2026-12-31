package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/czllo/event-center/server/internal/buildinfo"
)

func TestHealth(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previous := buildinfo.Version
	buildinfo.Version = "1.2.3"
	t.Cleanup(func() { buildinfo.Version = previous })
	router := NewRouter(Dependencies{Ready: func(context.Context) error { return nil }})
	for _, path := range []string{"/healthz", "/readyz"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200; body: %s", path, rec.Code, rec.Body.String())
		}
		var body struct {
			Status                 string  `json:"status"`
			Version                string  `json:"version"`
			SubscriptionRules      *bool   `json:"subscription_rules"`
			SubscriptionRuleFormat *string `json:"subscription_rule_format"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode %s response: %v", path, err)
		}
		if body.Status != "ok" {
			t.Fatalf("%s status = %q, want ok", path, body.Status)
		}
		if body.Version != "1.2.3" {
			t.Fatalf("%s version = %q, want 1.2.3", path, body.Version)
		}
		if path == "/healthz" {
			if body.SubscriptionRules == nil || !*body.SubscriptionRules {
				t.Fatalf("/healthz subscription_rules = %v, want true; body: %s", body.SubscriptionRules, rec.Body.String())
			}
			if body.SubscriptionRuleFormat == nil || *body.SubscriptionRuleFormat != "single_type_v1" {
				t.Fatalf("/healthz subscription_rule_format = %v, want single_type_v1; body: %s", body.SubscriptionRuleFormat, rec.Body.String())
			}
		}
	}
}
