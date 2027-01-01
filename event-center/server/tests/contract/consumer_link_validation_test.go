package contract

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/getkin/kin-openapi/routers"
	"github.com/getkin/kin-openapi/routers/gorillamux"
)

// compileRequest validates one request against the embedded contract with the same OpenAPI filter
// the server uses at runtime, with authentication stubbed out because auth is enforced separately.
func compileRequest(t *testing.T, swagger *openapi3.T, router routers.Router, method, target, body string) error {
	t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), method, "http://event-center.test"+target, strings.NewReader(body))
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	route, pathParams, err := router.FindRoute(req)
	if err != nil {
		t.Fatalf("route %s %s: %v", method, target, err)
	}
	input := &openapi3filter.RequestValidationInput{
		Request:     req,
		PathParams:  pathParams,
		QueryParams: req.URL.Query(),
		Route:       route,
		Options: &openapi3filter.Options{
			AuthenticationFunc: openapi3filter.NoopAuthenticationFunc,
		},
	}
	return openapi3filter.ValidateRequest(context.Background(), input)
}

func TestConsumerLinkRequestValidation(t *testing.T) {
	swagger := loadContract(t)
	router, err := gorillamux.NewRouter(swagger)
	if err != nil {
		t.Fatalf("router: %v", err)
	}
	const (
		consumerID   = "11111111-1111-4111-8111-111111111111"
		connectionID = "22222222-2222-4222-8222-222222222222"
		subID        = "33333333-3333-4333-8333-333333333333"
		deliveryID   = "44444444-4444-4444-8444-444444444444"
	)

	cases := []struct {
		name    string
		method  string
		target  string
		body    string
		wantErr bool
	}{
		{"pair valid", "POST", "/api/v1/receiver/pair", `{"code":"ecl_abc"}`, false},
		{"pair unknown field", "POST", "/api/v1/receiver/pair", `{"code":"ecl_abc","consumer_id":"` + consumerID + `"}`, true},
		{"pair missing code", "POST", "/api/v1/receiver/pair", `{}`, true},
		{"pair empty code", "POST", "/api/v1/receiver/pair", `{"code":""}`, true},

		{"patch enabled only", "PATCH", "/api/v1/receiver/subscriptions/" + subID, `{"enabled":true}`, false},
		{"patch rejects filter", "PATCH", "/api/v1/receiver/subscriptions/" + subID, `{"enabled":true,"filter":{"rules":[{"type":"github.issue.opened"}]}}`, true},
		{"patch rejects consumer", "PATCH", "/api/v1/receiver/subscriptions/" + subID, `{"enabled":true,"consumer_id":"` + consumerID + `"}`, true},
		{"patch requires enabled", "PATCH", "/api/v1/receiver/subscriptions/" + subID, `{}`, true},
		{"patch enabled must be boolean", "PATCH", "/api/v1/receiver/subscriptions/" + subID, `{"enabled":"true"}`, true},

		{"claim empty object", "POST", "/api/v1/receiver/claim", `{}`, false},
		{"claim with bounds", "POST", "/api/v1/receiver/claim", `{"limit":100,"wait_seconds":60}`, false},
		{"claim rejects consumer_id", "POST", "/api/v1/receiver/claim", `{"consumer_id":"` + consumerID + `"}`, true},
		{"claim rejects limit zero", "POST", "/api/v1/receiver/claim", `{"limit":0}`, true},
		{"claim rejects limit over max", "POST", "/api/v1/receiver/claim", `{"limit":101}`, true},
		{"claim rejects wait over max", "POST", "/api/v1/receiver/claim", `{"wait_seconds":61}`, true},

		{"ack valid", "POST", "/api/v1/receiver/deliveries/" + deliveryID + "/ack", `{"lease_token":"lease-1"}`, false},
		{"ack rejects consumer_id", "POST", "/api/v1/receiver/deliveries/" + deliveryID + "/ack", `{"lease_token":"lease-1","consumer_id":"` + consumerID + `"}`, true},
		{"ack requires lease", "POST", "/api/v1/receiver/deliveries/" + deliveryID + "/ack", `{}`, true},
		{"nack valid with error", "POST", "/api/v1/receiver/deliveries/" + deliveryID + "/nack", `{"lease_token":"lease-1","error":"processor failed"}`, false},
		{"nack rejects consumer_id", "POST", "/api/v1/receiver/deliveries/" + deliveryID + "/nack", `{"lease_token":"lease-1","consumer_id":"` + consumerID + `"}`, true},
		{"nack error length bound", "POST", "/api/v1/receiver/deliveries/" + deliveryID + "/nack", `{"lease_token":"lease-1","error":"` + strings.Repeat("x", 1001) + `"}`, true},

		{"deliveries requires subscription_id", "GET", "/api/v1/receiver/deliveries", ``, true},
		{"deliveries valid", "GET", "/api/v1/receiver/deliveries?subscription_id=" + subID, ``, false},
		{"deliveries rejects bad status", "GET", "/api/v1/receiver/deliveries?subscription_id=" + subID + "&status=bogus", ``, true},

		{"revoke valid", "DELETE", "/api/v1/consumers/" + consumerID + "/connections/" + connectionID, ``, false},
		{"create connection without body", "POST", "/api/v1/consumers/" + consumerID + "/connections", ``, false},
		{"list connections valid", "GET", "/api/v1/consumers/" + consumerID + "/connections", ``, false},
		{"receiver stream valid", "GET", "/api/v1/receiver/stream", ``, false},
		{"receiver subscriptions valid", "GET", "/api/v1/receiver/subscriptions?limit=10", ``, false},
		{"receiver source valid", "GET", "/api/v1/receiver/sources/" + subID, ``, false},
		{"receiver event valid", "GET", "/api/v1/receiver/events/" + deliveryID, ``, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := compileRequest(t, swagger, router, tc.method, tc.target, tc.body)
			if tc.wantErr && err == nil {
				t.Fatalf("expected validation error for %s %s %s", tc.method, tc.target, tc.body)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected validation error for %s %s %s: %v", tc.method, tc.target, tc.body, err)
			}
		})
	}
}
