package contract

import (
	"encoding/json"
	"net/http"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/routers/gorillamux"
	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/httpapi/generated"
)

const (
	instructionsLimit        = 16000
	contractSubscriptionID   = "33333333-3333-4333-8333-333333333333"
	contractConsumerID       = "11111111-1111-4111-8111-111111111111"
	contractSourceID         = "55555555-5555-4555-8555-555555555555"
	contractSubscriptionPath = "/api/v1/subscriptions/" + contractSubscriptionID
	contractReceiverPath     = "/api/v1/receiver/subscriptions/" + contractSubscriptionID
)

func contractOperation(t *testing.T, swagger *openapi3.T, method, path string) *openapi3.Operation {
	t.Helper()
	item := swagger.Paths.Find(path)
	if item == nil {
		t.Fatalf("%s %s: path is missing", method, path)
	}
	var op *openapi3.Operation
	switch method {
	case http.MethodGet:
		op = item.Get
	case http.MethodPost:
		op = item.Post
	case http.MethodPatch:
		op = item.Patch
	case http.MethodDelete:
		op = item.Delete
	}
	if op == nil {
		t.Fatalf("%s %s: operation is missing", method, path)
	}
	return op
}

func instructionsSchema(t *testing.T, label string, ref *openapi3.SchemaRef) *openapi3.Schema {
	t.Helper()
	if ref == nil || ref.Value == nil {
		t.Fatalf("%s schema is missing", label)
	}
	s := ref.Value
	if s.Type == nil || !s.Type.Is("string") {
		t.Fatalf("%s type = %v, want string", label, s.Type)
	}
	if s.MaxLength == nil || *s.MaxLength != instructionsLimit {
		t.Fatalf("%s maxLength = %v, want %d", label, s.MaxLength, instructionsLimit)
	}
	if s.Nullable {
		t.Fatalf("%s must not be nullable", label)
	}
	if s.Pattern == "" {
		t.Fatalf("%s must declare a pattern that rejects NUL", label)
	}
	re, err := regexp.Compile(s.Pattern)
	if err != nil {
		t.Fatalf("%s pattern %q does not compile: %v", label, s.Pattern, err)
	}
	if !re.MatchString("plain text\nsecond line") {
		t.Errorf("%s pattern %q rejects multi-line Markdown text", label, s.Pattern)
	}
	if re.MatchString("bad\x00text") {
		t.Errorf("%s pattern %q accepts NUL", label, s.Pattern)
	}
	return s
}

func instructionsRevisionSchema(t *testing.T, label string, ref *openapi3.SchemaRef) {
	t.Helper()
	if ref == nil || ref.Value == nil {
		t.Fatalf("%s schema is missing", label)
	}
	s := ref.Value
	if s.Type == nil || !s.Type.Is("integer") {
		t.Fatalf("%s type = %v, want integer", label, s.Type)
	}
	if s.Format != "int64" {
		t.Fatalf("%s format = %q, want int64", label, s.Format)
	}
	if s.Min == nil || *s.Min != 0 {
		t.Fatalf("%s minimum = %v, want 0", label, s.Min)
	}
	if s.Nullable {
		t.Fatalf("%s must not be nullable", label)
	}
}

func instructionsUpdatedAtSchema(t *testing.T, label string, ref *openapi3.SchemaRef) {
	t.Helper()
	if ref == nil || ref.Value == nil {
		t.Fatalf("%s schema is missing", label)
	}
	s := ref.Value
	if s.Type == nil || !s.Type.Is("string") || s.Format != "date-time" {
		t.Fatalf("%s type/format = %v/%q, want string/date-time", label, s.Type, s.Format)
	}
	if s.Nullable {
		t.Fatalf("%s must not be nullable", label)
	}
}

func assertNotRequired(t *testing.T, label string, s *openapi3.Schema, fields ...string) {
	t.Helper()
	for _, field := range fields {
		for _, required := range s.Required {
			if required == field {
				t.Errorf("%s.%s must stay optional in the response schema", label, field)
			}
		}
	}
}

func enumStrings(values []any) []string {
	out := make([]string, 0, len(values))
	for _, v := range values {
		s, ok := v.(string)
		if !ok {
			return nil
		}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func assertProblemResponse(t *testing.T, label string, op *openapi3.Operation, status int) *openapi3.Schema {
	t.Helper()
	resp := response(t, op, status)
	mt := resp.Content.Get("application/problem+json")
	if mt == nil || mt.Schema == nil || mt.Schema.Value == nil {
		t.Fatalf("%s response %d must use application/problem+json with a schema", label, status)
	}
	assertFields(t, label+" Problem", mt.Schema.Value,
		"type", "title", "status", "detail", "instance", "request_id")
	return mt.Schema.Value
}

func TestSubscriptionInstructionsContract(t *testing.T) {
	swagger := loadContract(t)
	subRef := swagger.Components.Schemas["Subscription"]
	if subRef == nil || subRef.Value == nil {
		t.Fatal("Subscription schema is missing")
	}
	sub := subRef.Value
	instructionsSchema(t, "Subscription.instructions", sub.Properties["instructions"])
	instructionsRevisionSchema(t, "Subscription.instructions_revision", sub.Properties["instructions_revision"])
	instructionsUpdatedAtSchema(t, "Subscription.instructions_updated_at", sub.Properties["instructions_updated_at"])

	updatedBy := sub.Properties["instructions_updated_by"]
	if updatedBy == nil || updatedBy.Value == nil {
		t.Fatal("Subscription.instructions_updated_by is missing")
	}
	if updatedBy.Value.Type == nil || !updatedBy.Value.Type.Is("string") {
		t.Fatalf("Subscription.instructions_updated_by type = %v, want string", updatedBy.Value.Type)
	}
	gotSources := enumStrings(updatedBy.Value.Enum)
	wantSources := []string{"legacy", "management", "mcp", "receiver"}
	if strings.Join(gotSources, ",") != strings.Join(wantSources, ",") {
		t.Fatalf("Subscription.instructions_updated_by enum = %v, want %v", gotSources, wantSources)
	}
	if len(updatedBy.Value.Enum) != len(wantSources) {
		t.Fatalf("Subscription.instructions_updated_by has non-string or duplicate values: %v", updatedBy.Value.Enum)
	}
	assertNotRequired(t, "Subscription", sub,
		"instructions", "instructions_revision", "instructions_updated_at", "instructions_updated_by")

	create := contractOperation(t, swagger, http.MethodPost, "/api/v1/subscriptions")
	createSchema := requestSchema(t, create)
	assertFields(t, "CreateSubscriptionRequest", createSchema,
		"consumer_id", "source_id", "title", "enabled", "filter", "instructions")
	assertRequired(t, "CreateSubscriptionRequest", createSchema, "consumer_id", "source_id", "title")
	instructionsSchema(t, "CreateSubscriptionRequest.instructions", createSchema.Properties["instructions"])
	if _, ok := createSchema.Properties["expected_revision"]; ok {
		t.Error("CreateSubscriptionRequest must not take expected_revision")
	}
}

func TestPatchSubscriptionInstructionsContract(t *testing.T) {
	swagger := loadContract(t)
	op := contractOperation(t, swagger, http.MethodPatch, "/api/v1/subscriptions/{id}")
	if !strings.Contains(op.Description, "instructions_conflict") {
		t.Errorf("patchSubscription description must document instructions_conflict, got %q", op.Description)
	}
	assertProblemResponse(t, "patchSubscription", op, 409)

	s := requestSchema(t, op)
	assertFields(t, "PatchSubscriptionRequest", s,
		"title", "enabled", "filter", "upgrade_scope", "instructions", "expected_revision")
	assertRequired(t, "PatchSubscriptionRequest", s)
	instructionsSchema(t, "PatchSubscriptionRequest.instructions", s.Properties["instructions"])
	instructionsRevisionSchema(t, "PatchSubscriptionRequest.expected_revision", s.Properties["expected_revision"])
}

func TestPatchReceiverSubscriptionInstructionsContract(t *testing.T) {
	swagger := loadContract(t)
	op := contractOperation(t, swagger, http.MethodPatch, "/api/v1/receiver/subscriptions/{id}")
	if !strings.Contains(op.Description, "instructions_conflict") {
		t.Errorf("patchReceiverSubscription description must document instructions_conflict, got %q", op.Description)
	}
	assertProblemResponse(t, "patchReceiverSubscription", op, 409)

	s := requestSchema(t, op)
	assertFields(t, "PatchReceiverSubscriptionRequest", s, "enabled", "instructions", "expected_revision")
	assertRequired(t, "PatchReceiverSubscriptionRequest", s)
	assertStrictRequest(t, "PatchReceiverSubscriptionRequest", s)
	if s.Properties["enabled"] == nil || s.Properties["enabled"].Value == nil ||
		s.Properties["enabled"].Value.Type == nil || !s.Properties["enabled"].Value.Type.Is("boolean") ||
		s.Properties["enabled"].Value.Nullable {
		t.Fatal("PatchReceiverSubscriptionRequest.enabled must be a non-nullable boolean")
	}
	instructionsSchema(t, "PatchReceiverSubscriptionRequest.instructions", s.Properties["instructions"])
	instructionsRevisionSchema(t, "PatchReceiverSubscriptionRequest.expected_revision", s.Properties["expected_revision"])
	if len(s.AnyOf) == 0 && len(s.OneOf) == 0 {
		t.Fatal("PatchReceiverSubscriptionRequest must enforce the either-or shapes in the schema")
	}
}

func TestClaimedDeliveryInstructionsContract(t *testing.T) {
	swagger := loadContract(t)
	claimedRef := swagger.Components.Schemas["ClaimedDelivery"]
	if claimedRef == nil || claimedRef.Value == nil {
		t.Fatal("ClaimedDelivery schema is missing")
	}
	claimed := claimedRef.Value
	assertRequired(t, "ClaimedDelivery", claimed, "delivery_id", "lease_token", "lease_expires_at", "event")
	assertNotRequired(t, "ClaimedDelivery", claimed, "subscription_id", "instructions", "instructions_revision")

	subID := claimed.Properties["subscription_id"]
	if subID == nil || subID.Value == nil || subID.Value.Type == nil || !subID.Value.Type.Is("string") || subID.Value.Format != "uuid" {
		t.Fatal("ClaimedDelivery.subscription_id must be an optional uuid")
	}
	instructionsSchema(t, "ClaimedDelivery.instructions", claimed.Properties["instructions"])
	instructionsRevisionSchema(t, "ClaimedDelivery.instructions_revision", claimed.Properties["instructions_revision"])
}

func TestInstructionsRequestValidation(t *testing.T) {
	swagger := loadContract(t)
	router, err := gorillamux.NewRouter(swagger)
	if err != nil {
		t.Fatalf("router: %v", err)
	}
	maxText := strings.Repeat("中", instructionsLimit)
	overText := strings.Repeat("中", instructionsLimit+1)
	maxAstral := strings.Repeat("😀", instructionsLimit)

	cases := []struct {
		name    string
		method  string
		target  string
		body    string
		wantErr bool
	}{
		// Receiver PATCH: exactly {enabled} or {instructions, expected_revision}.
		{"receiver pause", http.MethodPatch, contractReceiverPath, `{"enabled":true}`, false},
		{"receiver resume", http.MethodPatch, contractReceiverPath, `{"enabled":false}`, false},
		{"receiver clear instructions", http.MethodPatch, contractReceiverPath, `{"instructions":"","expected_revision":0}`, false},
		{"receiver markdown instructions", http.MethodPatch, contractReceiverPath, `{"instructions":"# Rules\n\n- line","expected_revision":7}`, false},
		{"receiver max code points", http.MethodPatch, contractReceiverPath, `{"instructions":"` + maxText + `","expected_revision":0}`, false},
		{"receiver max astral code points", http.MethodPatch, contractReceiverPath, `{"instructions":"` + maxAstral + `","expected_revision":0}`, false},
		{"receiver empty object", http.MethodPatch, contractReceiverPath, `{}`, true},
		{"receiver missing revision", http.MethodPatch, contractReceiverPath, `{"instructions":"rules"}`, true},
		{"receiver missing instructions", http.MethodPatch, contractReceiverPath, `{"expected_revision":0}`, true},
		{"receiver mixed enabled and instructions", http.MethodPatch, contractReceiverPath, `{"enabled":true,"instructions":"rules","expected_revision":0}`, true},
		{"receiver mixed enabled and instructions only", http.MethodPatch, contractReceiverPath, `{"enabled":true,"instructions":"rules"}`, true},
		{"receiver mixed enabled and revision", http.MethodPatch, contractReceiverPath, `{"enabled":true,"expected_revision":0}`, true},
		{"receiver rejects filter", http.MethodPatch, contractReceiverPath, `{"enabled":true,"filter":{"rules":[{"type":"github.issue.opened"}]}}`, true},
		{"receiver rejects consumer_id", http.MethodPatch, contractReceiverPath, `{"enabled":true,"consumer_id":"` + contractConsumerID + `"}`, true},
		{"receiver rejects scope", http.MethodPatch, contractReceiverPath, `{"instructions":"rules","expected_revision":0,"scope_mode":"current"}`, true},
		{"receiver enabled must be boolean", http.MethodPatch, contractReceiverPath, `{"enabled":"true"}`, true},
		{"receiver enabled null", http.MethodPatch, contractReceiverPath, `{"enabled":null}`, true},
		{"receiver instructions null with revision", http.MethodPatch, contractReceiverPath, `{"instructions":null,"expected_revision":0}`, true},
		{"receiver revision null with instructions", http.MethodPatch, contractReceiverPath, `{"instructions":"rules","expected_revision":null}`, true},
		{"receiver instructions null alone", http.MethodPatch, contractReceiverPath, `{"instructions":null}`, true},
		{"receiver revision null alone", http.MethodPatch, contractReceiverPath, `{"expected_revision":null}`, true},
		{"receiver negative revision", http.MethodPatch, contractReceiverPath, `{"instructions":"rules","expected_revision":-1}`, true},
		{"receiver fractional revision", http.MethodPatch, contractReceiverPath, `{"instructions":"rules","expected_revision":1.5}`, true},
		{"receiver string revision", http.MethodPatch, contractReceiverPath, `{"instructions":"rules","expected_revision":"0"}`, true},
		{"receiver numeric instructions", http.MethodPatch, contractReceiverPath, `{"instructions":42,"expected_revision":0}`, true},
		{"receiver over max code points", http.MethodPatch, contractReceiverPath, `{"instructions":"` + overText + `","expected_revision":0}`, true},
		{"receiver NUL in instructions", http.MethodPatch, contractReceiverPath, `{"instructions":"a\u0000b","expected_revision":0}`, true},

		// Create subscription accepts optional instructions within the same content bounds.
		{"create without instructions", http.MethodPost, "/api/v1/subscriptions", `{"consumer_id":"` + contractConsumerID + `","source_id":"` + contractSourceID + `","title":"Contract title"}`, false},
		{"create with instructions", http.MethodPost, "/api/v1/subscriptions", `{"consumer_id":"` + contractConsumerID + `","source_id":"` + contractSourceID + `","title":"Contract title","instructions":"rules"}`, false},
		{"create instructions null", http.MethodPost, "/api/v1/subscriptions", `{"consumer_id":"` + contractConsumerID + `","source_id":"` + contractSourceID + `","title":"Contract title","instructions":null}`, true},
		{"create over max code points", http.MethodPost, "/api/v1/subscriptions", `{"consumer_id":"` + contractConsumerID + `","source_id":"` + contractSourceID + `","title":"Contract title","instructions":"` + overText + `"}`, true},
		{"create NUL in instructions", http.MethodPost, "/api/v1/subscriptions", `{"consumer_id":"` + contractConsumerID + `","source_id":"` + contractSourceID + `","title":"Contract title","instructions":"a\u0000b"}`, true},
		{"create numeric instructions", http.MethodPost, "/api/v1/subscriptions", `{"consumer_id":"` + contractConsumerID + `","source_id":"` + contractSourceID + `","title":"Contract title","instructions":42}`, true},

		// Management PATCH keeps existing operations and pairs instructions with expected_revision.
		{"management no-op", http.MethodPatch, contractSubscriptionPath, `{}`, false},
		{"management enable only", http.MethodPatch, contractSubscriptionPath, `{"enabled":true}`, false},
		{"management filter only", http.MethodPatch, contractSubscriptionPath, `{"filter":{"rules":[{"type":"github.issue.opened"}]}}`, false},
		{"management upgrade scope only", http.MethodPatch, contractSubscriptionPath, `{"upgrade_scope":true}`, false},
		{"management instructions pair", http.MethodPatch, contractSubscriptionPath, `{"instructions":"rules","expected_revision":0}`, false},
		{"management clear instructions", http.MethodPatch, contractSubscriptionPath, `{"instructions":"","expected_revision":4}`, false},
		{"management combined update", http.MethodPatch, contractSubscriptionPath, `{"enabled":false,"instructions":"rules","expected_revision":2}`, false},
		{"management max code points", http.MethodPatch, contractSubscriptionPath, `{"instructions":"` + maxText + `","expected_revision":0}`, false},
		{"management missing revision", http.MethodPatch, contractSubscriptionPath, `{"instructions":"rules"}`, true},
		{"management missing instructions", http.MethodPatch, contractSubscriptionPath, `{"expected_revision":0}`, true},
		{"management instructions null with revision", http.MethodPatch, contractSubscriptionPath, `{"instructions":null,"expected_revision":0}`, true},
		{"management revision null with instructions", http.MethodPatch, contractSubscriptionPath, `{"instructions":"rules","expected_revision":null}`, true},
		{"management instructions null alone", http.MethodPatch, contractSubscriptionPath, `{"instructions":null}`, true},
		{"management revision null alone", http.MethodPatch, contractSubscriptionPath, `{"expected_revision":null}`, true},
		{"management negative revision", http.MethodPatch, contractSubscriptionPath, `{"instructions":"rules","expected_revision":-1}`, true},
		{"management fractional revision", http.MethodPatch, contractSubscriptionPath, `{"instructions":"rules","expected_revision":1.5}`, true},
		{"management string revision", http.MethodPatch, contractSubscriptionPath, `{"instructions":"rules","expected_revision":"0"}`, true},
		{"management numeric instructions", http.MethodPatch, contractSubscriptionPath, `{"instructions":42,"expected_revision":0}`, true},
		{"management over max code points", http.MethodPatch, contractSubscriptionPath, `{"instructions":"` + overText + `","expected_revision":0}`, true},
		{"management NUL in instructions", http.MethodPatch, contractSubscriptionPath, `{"instructions":"a\u0000b","expected_revision":0}`, true},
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

// sanitizedValidationError keeps schema diagnostics without echoing the submitted instructions text.
func sanitizedValidationError(err error) string {
	message := err.Error()
	for _, marker := range []string{"\nSchema:", "\nValue:"} {
		if i := strings.Index(message, marker); i >= 0 {
			message = message[:i]
		}
	}
	if len(message) > 300 {
		message = message[:300] + "..."
	}
	return message
}

func TestPatchReceiverSubscriptionRequestGeneratedPointers(t *testing.T) {
	requestType := reflect.TypeOf(generated.PatchReceiverSubscriptionRequest{})
	wantFields := map[string]reflect.Type{
		"Enabled":          reflect.TypeOf((*bool)(nil)),
		"Instructions":     reflect.TypeOf((*string)(nil)),
		"ExpectedRevision": reflect.TypeOf((*int64)(nil)),
	}
	for name, want := range wantFields {
		field, ok := requestType.FieldByName(name)
		if !ok {
			t.Fatalf("generated PatchReceiverSubscriptionRequest.%s is missing", name)
		}
		if field.Type != want {
			t.Errorf("generated PatchReceiverSubscriptionRequest.%s type = %s, want %s", name, field.Type, want)
		}
	}

	decode := func(body string) map[string]reflect.Value {
		var req generated.PatchReceiverSubscriptionRequest
		if err := json.Unmarshal([]byte(body), &req); err != nil {
			t.Fatalf("unmarshal %s: %v", body, err)
		}
		out := map[string]reflect.Value{}
		value := reflect.ValueOf(req)
		for name := range wantFields {
			field := value.FieldByName(name)
			if field.Kind() != reflect.Ptr {
				t.Fatalf("generated PatchReceiverSubscriptionRequest.%s is %s, want pointer", name, field.Kind())
			}
			out[name] = field
		}
		return out
	}

	enabledOnly := decode(`{"enabled":true}`)
	if (*enabledOnly["Enabled"].Interface().(*bool)) != true {
		t.Error("enabled pointer was not decoded")
	}
	if !enabledOnly["Instructions"].IsNil() || !enabledOnly["ExpectedRevision"].IsNil() {
		t.Error("absent fields must stay nil pointers")
	}
	instructionsOnly := decode(`{"instructions":"rules","expected_revision":3}`)
	if got := *instructionsOnly["Instructions"].Interface().(*string); got != "rules" {
		t.Errorf("instructions pointer = %q, want rules", got)
	}
	if got := *instructionsOnly["ExpectedRevision"].Interface().(*int64); got != 3 {
		t.Errorf("expected_revision pointer = %d, want 3", got)
	}
	if !instructionsOnly["Enabled"].IsNil() {
		t.Error("absent enabled must stay a nil pointer")
	}

	// Direct struct construction with pointer fields must marshal cleanly for handlers and tests.
	constructed := reflect.New(requestType).Elem()
	constructed.FieldByName("Enabled").Set(reflect.ValueOf(func() *bool { v := true; return &v }()))
	payload, err := json.Marshal(constructed.Interface())
	if err != nil {
		t.Fatalf("marshal constructed request: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatalf("decode marshaled request: %v", err)
	}
	if len(decoded) != 1 || decoded["enabled"] != true {
		t.Errorf("marshaled request = %s, want {\"enabled\":true}", payload)
	}
}

func TestGeneratedInstructionsModelsAreDirectlyUsable(t *testing.T) {
	enabled := true
	text := "rules"
	revision := int64(2)
	updatedAt := time.Now().UTC()
	updatedBy := generated.SubscriptionInstructionsUpdatedByManagement
	subscriptionID := uuid.MustParse(contractSubscriptionID)

	receiverEnabled := generated.PatchReceiverSubscriptionRequest{Enabled: &enabled}
	receiverInstructions := generated.PatchReceiverSubscriptionRequest{Instructions: &text, ExpectedRevision: &revision}
	if receiverEnabled.Enabled == nil || !*receiverEnabled.Enabled {
		t.Error("receiver enabled pointer is not usable")
	}
	if receiverInstructions.Instructions == nil || *receiverInstructions.Instructions != text {
		t.Error("receiver instructions pointer is not usable")
	}
	if receiverInstructions.ExpectedRevision == nil || *receiverInstructions.ExpectedRevision != revision {
		t.Error("receiver expected_revision pointer is not usable")
	}

	patch := generated.PatchSubscriptionRequest{Instructions: &text, ExpectedRevision: &revision}
	create := generated.CreateSubscriptionRequest{Title: "Contract title", Instructions: &text}
	claimed := generated.ClaimedDelivery{
		SubscriptionId:       &subscriptionID,
		Instructions:         &text,
		InstructionsRevision: &revision,
	}
	subscription := generated.Subscription{
		Title:                 "Contract title",
		Instructions:          &text,
		InstructionsRevision:  &revision,
		InstructionsUpdatedAt: &updatedAt,
		InstructionsUpdatedBy: &updatedBy,
	}
	if patch.Instructions == nil || create.Instructions == nil || claimed.Instructions == nil || subscription.Instructions == nil {
		t.Error("generated instructions pointer fields are missing")
	}
	if claimed.SubscriptionId == nil || *claimed.SubscriptionId != subscriptionID {
		t.Error("claimed delivery subscription_id pointer is not usable")
	}

	// A generated 409 response must be usable as Problem for both management and receiver PATCH handlers.
	problem := generated.Problem{Type: "about:blank#instructions_conflict", Title: "Instructions conflict", Status: 409}
	_ = generated.PatchSubscription409ApplicationProblemPlusJSONResponse(problem)
	_ = generated.PatchReceiverSubscription409ApplicationProblemPlusJSONResponse(problem)

	// PatchSubscriptionRequest gained a custom union unmarshaler; nested filter decoding must keep working.
	var decoded generated.PatchSubscriptionRequest
	body := `{"filter":{"exclude_actors":["bot"],"rules":[{"type":"github.issue.opened","conditions":[{"field":"conclusion","operator":"in","values":["failure",1,true]}]}]},"instructions":"rules","expected_revision":2}`
	if err := json.Unmarshal([]byte(body), &decoded); err != nil {
		t.Fatalf("unmarshal PatchSubscriptionRequest: %v", err)
	}
	if decoded.Filter == nil || decoded.Filter.Rules == nil || len(*decoded.Filter.Rules) != 1 {
		t.Fatalf("PatchSubscriptionRequest.filter was not decoded: %#v", decoded.Filter)
	}
	if decoded.Filter.ExcludeActors == nil || len(*decoded.Filter.ExcludeActors) != 1 || (*decoded.Filter.ExcludeActors)[0] != "bot" {
		t.Errorf("PatchSubscriptionRequest.filter.exclude_actors = %v, want [bot]", decoded.Filter.ExcludeActors)
	}
	rule := (*decoded.Filter.Rules)[0]
	if rule.Type != "github.issue.opened" || rule.Conditions == nil || len(*rule.Conditions) != 1 {
		t.Fatalf("PatchSubscriptionRequest.filter.rules = %#v", rule)
	}
	if decoded.Instructions == nil || *decoded.Instructions != "rules" || decoded.ExpectedRevision == nil || *decoded.ExpectedRevision != 2 {
		t.Errorf("PatchSubscriptionRequest instructions pair not decoded: instructions=%v expected_revision=%v", decoded.Instructions, decoded.ExpectedRevision)
	}
}
