package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/czllo/event-center/server/internal/config"
)

func receiverInstructionsValidationEngine(validationEnabled bool) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(newRequestValidationMiddleware(config.Config{RequestValidationEnabled: validationEnabled}))
	r.PATCH("/api/v1/receiver/subscriptions/:id", func(c *gin.Context) { c.Status(http.StatusOK) })
	return r
}

// TestReceiverInstructionsValidatedWhenGlobalValidationDisabled guards the receiver surface: turning off the
// global OpenAPI validator must not let malformed receiver instruction requests reach the handler.
func TestReceiverInstructionsValidatedWhenGlobalValidationDisabled(t *testing.T) {
	const subID = "33333333-3333-4333-8333-333333333333"
	path := "/api/v1/receiver/subscriptions/" + subID
	cases := []struct {
		name       string
		body       string
		wantStatus int
	}{
		{"enabled only", `{"enabled":true}`, http.StatusOK},
		{"instructions pair", `{"instructions":"# Rules","expected_revision":0}`, http.StatusOK},
		{"clear instructions", `{"instructions":"","expected_revision":2}`, http.StatusOK},
		{"empty object", `{}`, http.StatusBadRequest},
		{"instructions missing revision", `{"instructions":"rules"}`, http.StatusBadRequest},
		{"revision missing instructions", `{"expected_revision":0}`, http.StatusBadRequest},
		{"mixed shapes", `{"enabled":true,"instructions":"rules","expected_revision":0}`, http.StatusBadRequest},
		{"enabled and instructions", `{"enabled":false,"instructions":"rules"}`, http.StatusBadRequest},
		{"filter mixed in", `{"enabled":true,"filter":{"rules":[{"type":"github.issue.opened"}]}}`, http.StatusBadRequest},
		{"extra ownership field", `{"enabled":true,"consumer_id":"11111111-1111-4111-8111-111111111111"}`, http.StatusBadRequest},
		{"enabled wrong type", `{"enabled":"true"}`, http.StatusBadRequest},
		{"instructions null", `{"instructions":null,"expected_revision":0}`, http.StatusBadRequest},
		{"revision negative", `{"instructions":"rules","expected_revision":-1}`, http.StatusBadRequest},
		{"instructions over limit", `{"instructions":"` + strings.Repeat("a", 16001) + `","expected_revision":0}`, http.StatusBadRequest},
		{"instructions NUL", `{"instructions":"a\u0000b","expected_revision":0}`, http.StatusBadRequest},
	}
	for _, enabled := range []bool{false, true} {
		engine := receiverInstructionsValidationEngine(enabled)
		for _, tc := range cases {
			t.Run(map[bool]string{false: "validation-off", true: "validation-on"}[enabled]+"/"+tc.name, func(t *testing.T) {
				rec := validationRequest(engine, http.MethodPatch, path, "application/json", tc.body)
				if rec.Code != tc.wantStatus {
					t.Fatalf("status = %d, want %d; body: %s", rec.Code, tc.wantStatus, rec.Body.String())
				}
				if tc.wantStatus == http.StatusOK {
					return
				}
				if ct := rec.Header().Get("Content-Type"); ct != "application/problem+json" {
					t.Fatalf("Content-Type = %q, want application/problem+json", ct)
				}
				var problem map[string]any
				if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
					t.Fatalf("decode problem: %v", err)
				}
				if problem["type"] != "about:blank#invalid_request" {
					t.Fatalf("problem type = %v, want about:blank#invalid_request", problem["type"])
				}
				if problem["detail"] != "invalid request" {
					t.Fatalf("problem detail = %v, want sanitized invalid request", problem["detail"])
				}
				for _, secret := range []string{"Rules", "rules", "consumer_id"} {
					if strings.Contains(rec.Body.String(), secret) {
						t.Fatalf("validation error echoed request content %q", secret)
					}
				}
			})
		}
	}
}
