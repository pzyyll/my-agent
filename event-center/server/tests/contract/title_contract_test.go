package contract

import (
	"net/http"
	"regexp"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/routers/gorillamux"
)

func titleSchema(t *testing.T, label string, ref *openapi3.SchemaRef) *openapi3.Schema {
	t.Helper()
	if ref == nil || ref.Value == nil {
		t.Fatalf("%s schema is missing", label)
	}
	s := ref.Value
	if s.Type == nil || !s.Type.Is("string") {
		t.Fatalf("%s type = %v, want string", label, s.Type)
	}
	if s.MinLength != 1 {
		t.Fatalf("%s minLength = %d, want 1", label, s.MinLength)
	}
	if s.MaxLength == nil || *s.MaxLength != 120 {
		t.Fatalf("%s maxLength = %v, want 120", label, s.MaxLength)
	}
	if s.Nullable {
		t.Fatalf("%s must not be nullable", label)
	}
	if s.Pattern == "" {
		t.Fatalf("%s must declare a single-line pattern", label)
	}
	re, err := regexp.Compile(s.Pattern)
	if err != nil {
		t.Fatalf("%s pattern %q does not compile: %v", label, s.Pattern, err)
	}
	if !re.MatchString("Release alerts") {
		t.Errorf("%s pattern %q rejects a plain title", label, s.Pattern)
	}
	for _, bad := range []string{"a\x00b", "a\nb", "a\rb", "a\tb", "a\x1fb", "a\x7fb"} {
		if re.MatchString(bad) {
			t.Errorf("%s pattern %q accepts control characters", label, s.Pattern)
		}
	}
	desc := s.Description
	for _, want := range []string{"120", "control"} {
		if !strings.Contains(desc, want) {
			t.Errorf("%s description must mention %q: %q", label, want, desc)
		}
	}
	return s
}

func TestSubscriptionTitleContract(t *testing.T) {
	swagger := loadContract(t)
	titleSchema(t, "SubscriptionTitle", swagger.Components.Schemas["SubscriptionTitle"])

	subRef := swagger.Components.Schemas["Subscription"]
	if subRef == nil || subRef.Value == nil {
		t.Fatal("Subscription schema is missing")
	}
	sub := subRef.Value
	titleSchema(t, "Subscription.title", sub.Properties["title"])
	foundRequired := false
	for _, name := range sub.Required {
		if name == "title" {
			foundRequired = true
		}
	}
	if !foundRequired {
		t.Fatal("Subscription.title must be required")
	}

	create := requestSchema(t, contractOperation(t, swagger, http.MethodPost, "/api/v1/subscriptions"))
	titleSchema(t, "CreateSubscriptionRequest.title", create.Properties["title"])
	assertRequired(t, "CreateSubscriptionRequest", create, "consumer_id", "source_id", "title")

	patch := requestSchema(t, contractOperation(t, swagger, http.MethodPatch, "/api/v1/subscriptions/{id}"))
	titleSchema(t, "PatchSubscriptionRequest.title", patch.Properties["title"])
	assertRequired(t, "PatchSubscriptionRequest", patch)

	receiverPatch := requestSchema(t, contractOperation(t, swagger, http.MethodPatch, "/api/v1/receiver/subscriptions/{id}"))
	if _, exists := receiverPatch.Properties["title"]; exists {
		t.Fatal("PatchReceiverSubscriptionRequest must not accept title")
	}
}

func TestSubscriptionTitleRequestValidation(t *testing.T) {
	swagger := loadContract(t)
	router, err := gorillamux.NewRouter(swagger)
	if err != nil {
		t.Fatalf("router: %v", err)
	}
	createPath := "/api/v1/subscriptions"
	createBase := `"consumer_id":"` + contractConsumerID + `","source_id":"` + contractSourceID + `"`
	maxASCII := strings.Repeat("a", 120)
	maxCJK := strings.Repeat("界", 120)
	maxAstral := strings.Repeat("😀", 120)

	cases := []struct {
		name    string
		method  string
		target  string
		body    string
		wantErr bool
	}{
		{"create valid title", http.MethodPost, createPath, `{` + createBase + `,"title":"Release alerts"}`, false},
		{"create trimmed input accepted by schema", http.MethodPost, createPath, `{` + createBase + `,"title":"  Release alerts  "}`, false},
		{"create max ASCII", http.MethodPost, createPath, `{` + createBase + `,"title":"` + maxASCII + `"}`, false},
		{"create max CJK", http.MethodPost, createPath, `{` + createBase + `,"title":"` + maxCJK + `"}`, false},
		{"create max astral", http.MethodPost, createPath, `{` + createBase + `,"title":"` + maxAstral + `"}`, false},
		{"create missing title", http.MethodPost, createPath, `{` + createBase + `}`, true},
		{"create null title", http.MethodPost, createPath, `{` + createBase + `,"title":null}`, true},
		{"create empty title", http.MethodPost, createPath, `{` + createBase + `,"title":""}`, true},
		{"create over ASCII", http.MethodPost, createPath, `{` + createBase + `,"title":"` + maxASCII + `a"}`, true},
		{"create over astral", http.MethodPost, createPath, `{` + createBase + `,"title":"` + maxAstral + `😀"}`, true},
		{"create newline title", http.MethodPost, createPath, `{` + createBase + `,"title":"a\nb"}`, true},
		{"create carriage return title", http.MethodPost, createPath, `{` + createBase + `,"title":"a\rb"}`, true},
		{"create tab title", http.MethodPost, createPath, `{` + createBase + `,"title":"a\tb"}`, true},
		{"create NUL title", http.MethodPost, createPath, `{` + createBase + `,"title":"a\u0000b"}`, true},
		{"create DEL title", http.MethodPost, createPath, `{` + createBase + `,"title":"a\u007fb"}`, true},
		{"create numeric title", http.MethodPost, createPath, `{` + createBase + `,"title":42}`, true},

		{"patch title only", http.MethodPatch, contractSubscriptionPath, `{"title":"New title"}`, false},
		{"patch trimmed input accepted by schema", http.MethodPatch, contractSubscriptionPath, `{"title":"  New title  "}`, false},
		{"patch title with filter", http.MethodPatch, contractSubscriptionPath, `{"title":"New title","filter":{"rules":[{"type":"github.issue.opened"}]}}`, false},
		{"patch title with instructions", http.MethodPatch, contractSubscriptionPath, `{"title":"New title","instructions":"rules","expected_revision":0}`, false},
		{"patch omitted title remains valid", http.MethodPatch, contractSubscriptionPath, `{"enabled":true}`, false},
		{"patch null title", http.MethodPatch, contractSubscriptionPath, `{"title":null}`, true},
		{"patch empty title", http.MethodPatch, contractSubscriptionPath, `{"title":""}`, true},
		{"patch over title", http.MethodPatch, contractSubscriptionPath, `{"title":"` + maxCJK + `界"}`, true},
		{"patch newline title", http.MethodPatch, contractSubscriptionPath, `{"title":"a\nb"}`, true},
		{"patch NUL title", http.MethodPatch, contractSubscriptionPath, `{"title":"a\u0000b"}`, true},
		{"patch numeric title", http.MethodPatch, contractSubscriptionPath, `{"title":42}`, true},

		{"receiver rejects title only", http.MethodPatch, contractReceiverPath, `{"title":"New title"}`, true},
		{"receiver rejects enabled with title", http.MethodPatch, contractReceiverPath, `{"enabled":true,"title":"New title"}`, true},
		{"receiver instructions shape unchanged", http.MethodPatch, contractReceiverPath, `{"instructions":"rules","expected_revision":0}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := compileRequest(t, swagger, router, tc.method, tc.target, tc.body)
			if tc.wantErr && err == nil {
				t.Fatalf("expected validation error for %s %s", tc.method, tc.target)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected validation error for %s %s: %s", tc.method, tc.target, sanitizedValidationError(err))
			}
		})
	}
}
