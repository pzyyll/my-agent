package contract

import (
	"context"
	"sort"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"

	"github.com/czllo/event-center/server/internal/httpapi/generated"
)

type operationRef struct {
	method string
	path   string
}

var consumerLinkOperations = map[string]operationRef{
	"createConsumerConnection":   {"POST", "/api/v1/consumers/{id}/connections"},
	"listConsumerConnections":    {"GET", "/api/v1/consumers/{id}/connections"},
	"revokeConsumerConnection":   {"DELETE", "/api/v1/consumers/{id}/connections/{connection_id}"},
	"pairReceiver":               {"POST", "/api/v1/receiver/pair"},
	"getReceiver":                {"GET", "/api/v1/receiver"},
	"listReceiverSubscriptions":  {"GET", "/api/v1/receiver/subscriptions"},
	"getReceiverSubscription":    {"GET", "/api/v1/receiver/subscriptions/{id}"},
	"patchReceiverSubscription":  {"PATCH", "/api/v1/receiver/subscriptions/{id}"},
	"deleteReceiverSubscription": {"DELETE", "/api/v1/receiver/subscriptions/{id}"},
	"getReceiverSource":          {"GET", "/api/v1/receiver/sources/{id}"},
	"listReceiverDeliveries":     {"GET", "/api/v1/receiver/deliveries"},
	"getReceiverEvent":           {"GET", "/api/v1/receiver/events/{id}"},
	"streamReceiver":             {"GET", "/api/v1/receiver/stream"},
	"claimReceiver":              {"POST", "/api/v1/receiver/claim"},
	"ackReceiver":                {"POST", "/api/v1/receiver/deliveries/{id}/ack"},
	"nackReceiver":               {"POST", "/api/v1/receiver/deliveries/{id}/nack"},
}

var consumerLinkErrors = []int{400, 401, 403, 404, 409, 429, 503}

func loadContract(t *testing.T) *openapi3.T {
	t.Helper()
	swagger, err := generated.GetSpec()
	if err != nil {
		t.Fatalf("embedded swagger: %v", err)
	}
	if err := swagger.Validate(context.Background()); err != nil {
		t.Fatalf("OpenAPI contract is invalid: %v", err)
	}
	return swagger
}

func operation(t *testing.T, swagger *openapi3.T, operationID string) (*openapi3.PathItem, *openapi3.Operation) {
	t.Helper()
	ref, ok := consumerLinkOperations[operationID]
	if !ok {
		t.Fatalf("known operation %s", operationID)
	}
	item := swagger.Paths.Find(ref.path)
	if item == nil {
		t.Fatalf("operation %s: path %s is missing", operationID, ref.path)
	}
	var op *openapi3.Operation
	switch ref.method {
	case "GET":
		op = item.Get
	case "POST":
		op = item.Post
	case "PATCH":
		op = item.Patch
	case "DELETE":
		op = item.Delete
	}
	if op == nil {
		t.Fatalf("operation %s: %s %s is missing", operationID, ref.method, ref.path)
	}
	// oapi-codegen stores operationIds in the embedded spec using the generated Go method name.
	wantID := strings.ToUpper(operationID[:1]) + operationID[1:]
	if op.OperationID != wantID {
		t.Fatalf("%s %s operationId = %q, want %q", ref.method, ref.path, op.OperationID, wantID)
	}
	return item, op
}

func response(t *testing.T, op *openapi3.Operation, status int) *openapi3.Response {
	t.Helper()
	ref := op.Responses.Status(status)
	if ref == nil || ref.Value == nil {
		t.Fatalf("operation %s: response %d is missing", op.OperationID, status)
	}
	return ref.Value
}

func jsonSchema(t *testing.T, op *openapi3.Operation, status int) *openapi3.Schema {
	t.Helper()
	resp := response(t, op, status)
	mt := resp.Content.Get("application/json")
	if mt == nil || mt.Schema == nil || mt.Schema.Value == nil {
		t.Fatalf("operation %s: response %d has no application/json schema", op.OperationID, status)
	}
	return mt.Schema.Value
}

func requestSchema(t *testing.T, op *openapi3.Operation) *openapi3.Schema {
	t.Helper()
	if op.RequestBody == nil || op.RequestBody.Value == nil {
		t.Fatalf("operation %s: requestBody is missing", op.OperationID)
	}
	mt := op.RequestBody.Value.Content.Get("application/json")
	if mt == nil || mt.Schema == nil || mt.Schema.Value == nil {
		t.Fatalf("operation %s: requestBody has no application/json schema", op.OperationID)
	}
	return mt.Schema.Value
}

func refName(t *testing.T, ref *openapi3.SchemaRef) string {
	t.Helper()
	if ref == nil || ref.Value == nil {
		t.Fatalf("missing schema reference")
	}
	if !strings.HasPrefix(ref.Ref, "#/components/schemas/") {
		t.Fatalf("schema ref = %q, want component schema", ref.Ref)
	}
	return strings.TrimPrefix(ref.Ref, "#/components/schemas/")
}

func schemaNames(s *openapi3.Schema) []string {
	names := make([]string, 0, len(s.Properties))
	for name := range s.Properties {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func sortedCopy(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

func assertFields(t *testing.T, label string, s *openapi3.Schema, want ...string) {
	t.Helper()
	sort.Strings(want)
	got := schemaNames(s)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("%s fields = %v, want %v", label, got, want)
	}
}

func assertRequired(t *testing.T, label string, s *openapi3.Schema, want ...string) {
	t.Helper()
	got := sortedCopy(s.Required)
	sort.Strings(want)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("%s required = %v, want %v", label, got, want)
	}
}

func assertEnum(t *testing.T, label string, s *openapi3.Schema, want ...string) {
	t.Helper()
	if len(s.Enum) != len(want) {
		t.Fatalf("%s enum = %v, want %v", label, s.Enum, want)
	}
	for i, value := range want {
		if s.Enum[i] != value {
			t.Fatalf("%s enum = %v, want %v", label, s.Enum, want)
		}
	}
}

func assertStrictRequest(t *testing.T, label string, s *openapi3.Schema) {
	t.Helper()
	if s.AdditionalProperties.Has == nil || *s.AdditionalProperties.Has {
		t.Fatalf("%s must set additionalProperties: false", label)
	}
}

func parameterNames(params openapi3.Parameters, in string) []string {
	var names []string
	for _, p := range params {
		if p.Value != nil && p.Value.In == in {
			names = append(names, p.Value.Name)
		}
	}
	sort.Strings(names)
	return names
}

func TestConsumerLinkContract(t *testing.T) {
	swagger := loadContract(t)

	// Every operation from the consumer link plan is present with the required error envelope.
	for operationID := range consumerLinkOperations {
		_, op := operation(t, swagger, operationID)
		for _, status := range consumerLinkErrors {
			resp := response(t, op, status)
			if resp.Content.Get("application/problem+json") == nil {
				t.Errorf("operation %s response %d must use application/problem+json", operationID, status)
			}
		}
	}
}

func TestConsumerConnectionContract(t *testing.T) {
	swagger := loadContract(t)

	_, create := operation(t, swagger, "createConsumerConnection")
	if create.RequestBody != nil {
		t.Error("createConsumerConnection must not declare a request body")
	}
	created := jsonSchema(t, create, 201)
	assertFields(t, "ConsumerConnectionCreated", created, "id", "consumer_id", "connection_url", "expires_at")
	assertRequired(t, "ConsumerConnectionCreated", created, "id", "consumer_id", "connection_url", "expires_at")
	if format := created.Properties["connection_url"].Value.Format; format != "uri" {
		t.Errorf("connection_url format = %q, want uri", format)
	}
	createResponse := response(t, create, 201)
	if createResponse.Headers["Cache-Control"] == nil {
		t.Error("createConsumerConnection 201 must declare the Cache-Control response header")
	}

	_, list := operation(t, swagger, "listConsumerConnections")
	listSchema := jsonSchema(t, list, 200)
	assertFields(t, "ConsumerConnectionList", listSchema, "items")
	assertRequired(t, "ConsumerConnectionList", listSchema, "items")
	itemSchema := listSchema.Properties["items"].Value.Items
	if got := refName(t, itemSchema); got != "ConsumerConnection" {
		t.Fatalf("ConsumerConnectionList.items ref = %q, want ConsumerConnection", got)
	}
	conn := itemSchema.Value
	assertFields(t, "ConsumerConnection", conn, "id", "consumer_id", "status", "created_at", "expires_at", "paired_at", "revoked_at")
	assertRequired(t, "ConsumerConnection", conn, "id", "consumer_id", "status", "created_at", "expires_at")
	if got := refName(t, conn.Properties["status"]); got != "ConsumerConnectionStatus" {
		t.Fatalf("ConsumerConnection.status ref = %q, want ConsumerConnectionStatus", got)
	}
	assertEnum(t, "ConsumerConnectionStatus", swagger.Components.Schemas["ConsumerConnectionStatus"].Value, "pending", "active", "expired", "revoked")

	_, revoke := operation(t, swagger, "revokeConsumerConnection")
	revokeItem := swagger.Paths.Find("/api/v1/consumers/{id}/connections/{connection_id}")
	if revokeItem == nil {
		t.Fatal("revoke path missing")
	}
	pathParams := parameterNames(append(append(openapi3.Parameters{}, revokeItem.Parameters...), revoke.Parameters...), "path")
	if strings.Join(pathParams, ",") != "connection_id,id" {
		t.Fatalf("revoke path params = %v, want [connection_id id]", pathParams)
	}
	for _, p := range append(append(openapi3.Parameters{}, revokeItem.Parameters...), revoke.Parameters...) {
		if p.Value != nil && p.Value.In == "path" && p.Value.Schema != nil && p.Value.Schema.Value != nil {
			if p.Value.Schema.Value.Format != "uuid" {
				t.Errorf("revoke path param %s format = %q, want uuid", p.Value.Name, p.Value.Schema.Value.Format)
			}
		}
	}
	if len(response(t, revoke, 204).Content) != 0 {
		t.Error("revokeConsumerConnection 204 must not have a body")
	}

	for _, forbidden := range []string{"token", "code", "lease_token"} {
		if _, ok := conn.Properties[forbidden]; ok {
			t.Errorf("ConsumerConnection must not expose %q", forbidden)
		}
		if _, ok := created.Properties[forbidden]; ok {
			t.Errorf("ConsumerConnectionCreated must not expose %q", forbidden)
		}
	}
	if _, ok := conn.Properties["connection_url"]; ok {
		t.Error("ConsumerConnection metadata must not expose connection_url")
	}
}

func TestReceiverAuthAndPairContract(t *testing.T) {
	swagger := loadContract(t)
	scheme := swagger.Components.SecuritySchemes["receiverAuth"]
	if scheme == nil || scheme.Value == nil {
		t.Fatal("components.securitySchemes.receiverAuth is missing")
	}
	if scheme.Value.Type != "http" || scheme.Value.Scheme != "bearer" {
		t.Fatalf("receiverAuth = %s/%s, want http bearer", scheme.Value.Type, scheme.Value.Scheme)
	}
	if swagger.Components.SecuritySchemes["bearerAuth"].Value == scheme.Value {
		t.Fatal("receiverAuth must be a distinct security scheme from admin bearerAuth")
	}

	for operationID, ref := range consumerLinkOperations {
		_, op := operation(t, swagger, operationID)
		if !strings.HasPrefix(ref.path, "/api/v1/receiver") {
			continue
		}
		if operationID == "pairReceiver" {
			if op.Security == nil || len(*op.Security) != 0 {
				t.Errorf("pairReceiver must opt out with security: []")
			}
			continue
		}
		if op.Security == nil || len(*op.Security) != 1 || len((*op.Security)[0]) != 1 {
			t.Fatalf("%s must require exactly receiverAuth, got %v", operationID, op.Security)
		}
		if _, ok := (*op.Security)[0]["receiverAuth"]; !ok {
			t.Errorf("%s must require receiverAuth only, got %v", operationID, *op.Security)
		}
		if _, ok := (*op.Security)[0]["bearerAuth"]; ok {
			t.Errorf("%s must not accept the admin bearerAuth scheme", operationID)
		}
		if _, ok := (*op.Security)[0]["cookieAuth"]; ok {
			t.Errorf("%s must not accept the admin cookieAuth scheme", operationID)
		}
	}

	// Management connection routes keep the inherited admin bearerAuth default.
	for _, operationID := range []string{"createConsumerConnection", "listConsumerConnections", "revokeConsumerConnection"} {
		_, op := operation(t, swagger, operationID)
		if op.Security != nil {
			t.Errorf("%s must inherit the top-level admin security, got %v", operationID, op.Security)
		}
	}
	if len(swagger.Security) != 1 || len(swagger.Security[0]) != 1 || len(swagger.Security[0]["bearerAuth"]) != 0 {
		t.Errorf("top-level security = %v, want bearerAuth", swagger.Security)
	}

	_, pair := operation(t, swagger, "pairReceiver")
	pairReq := requestSchema(t, pair)
	if got := refName(t, pair.RequestBody.Value.Content.Get("application/json").Schema); got != "ReceiverPairRequest" {
		t.Fatalf("pairReceiver request ref = %q, want ReceiverPairRequest", got)
	}
	assertFields(t, "ReceiverPairRequest", pairReq, "code")
	assertRequired(t, "ReceiverPairRequest", pairReq, "code")
	assertStrictRequest(t, "ReceiverPairRequest", pairReq)
	pairResp := jsonSchema(t, pair, 200)
	assertFields(t, "ReceiverPairResponse", pairResp, "connection_id", "consumer_id", "token")
	assertRequired(t, "ReceiverPairResponse", pairResp, "connection_id", "consumer_id", "token")
	if response(t, pair, 200).Headers["Cache-Control"] == nil {
		t.Error("pairReceiver 200 must declare the Cache-Control response header")
	}
}

func TestReceiverReadContract(t *testing.T) {
	swagger := loadContract(t)

	_, get := operation(t, swagger, "getReceiver")
	receiver := jsonSchema(t, get, 200)
	assertFields(t, "Receiver", receiver, "connection_id", "consumer_id", "name", "status")
	assertRequired(t, "Receiver", receiver, "connection_id", "consumer_id", "name", "status")
	if got := refName(t, receiver.Properties["status"]); got != "ReceiverStatus" {
		t.Fatalf("Receiver.status ref = %q, want ReceiverStatus", got)
	}
	assertEnum(t, "ReceiverStatus", swagger.Components.Schemas["ReceiverStatus"].Value, "active", "disabled")

	_, listSubs := operation(t, swagger, "listReceiverSubscriptions")
	if got := refName(t, listSubs.Responses.Status(200).Value.Content.Get("application/json").Schema); got != "SubscriptionList" {
		t.Fatalf("listReceiverSubscriptions 200 ref = %q, want SubscriptionList", got)
	}
	if got := parameterNames(listSubs.Parameters, "query"); strings.Join(got, ",") != "cursor,limit" {
		t.Fatalf("listReceiverSubscriptions query params = %v, want [cursor limit]", got)
	}

	_, getSub := operation(t, swagger, "getReceiverSubscription")
	if got := refName(t, getSub.Responses.Status(200).Value.Content.Get("application/json").Schema); got != "Subscription" {
		t.Fatalf("getReceiverSubscription 200 ref = %q, want Subscription", got)
	}

	_, getSource := operation(t, swagger, "getReceiverSource")
	source := jsonSchema(t, getSource, 200)
	assertFields(t, "ReceiverSourceResponse", source, "source")
	assertRequired(t, "ReceiverSourceResponse", source, "source")
	if got := refName(t, source.Properties["source"]); got != "ReceiverSourceSummary" {
		t.Fatalf("ReceiverSourceResponse.source ref = %q, want ReceiverSourceSummary", got)
	}
	summary := source.Properties["source"].Value
	assertFields(t, "ReceiverSourceSummary", summary, "id", "name", "kind", "provider", "status", "external_id")
	assertRequired(t, "ReceiverSourceSummary", summary, "id", "name", "kind", "provider", "status")
	for _, forbidden := range []string{"metadata", "webhook", "webhook_url", "watcher", "config", "secret", "last_error", "error"} {
		if _, ok := summary.Properties[forbidden]; ok {
			t.Errorf("ReceiverSourceSummary must not expose %q", forbidden)
		}
	}

	_, listDeliveries := operation(t, swagger, "listReceiverDeliveries")
	deliveries := jsonSchema(t, listDeliveries, 200)
	assertFields(t, "ReceiverDeliveryList", deliveries, "items", "next_cursor")
	assertRequired(t, "ReceiverDeliveryList", deliveries, "items")
	if got := refName(t, deliveries.Properties["items"].Value.Items); got != "ReceiverDelivery" {
		t.Fatalf("ReceiverDeliveryList.items ref = %q, want ReceiverDelivery", got)
	}
	delivery := deliveries.Properties["items"].Value.Items.Value
	assertFields(t, "ReceiverDelivery", delivery, "id", "subscription_id", "consumer_id", "event_id", "status", "attempt_count", "max_attempts", "next_attempt_at", "lease_expires_at", "acked_at", "created_at", "updated_at")
	assertRequired(t, "ReceiverDelivery", delivery, "id", "subscription_id", "consumer_id", "event_id", "status", "attempt_count", "max_attempts", "next_attempt_at", "created_at", "updated_at")
	for _, forbidden := range []string{"last_error", "lease_token", "token", "error"} {
		if _, ok := delivery.Properties[forbidden]; ok {
			t.Errorf("ReceiverDelivery must not expose %q", forbidden)
		}
	}
	var subsParam *openapi3.ParameterRef
	var paramNames []string
	for _, p := range listDeliveries.Parameters {
		paramNames = append(paramNames, p.Value.Name)
		if p.Value.Name == "subscription_id" {
			subsParam = p
		}
	}
	sort.Strings(paramNames)
	if strings.Join(paramNames, ",") != "cursor,event_id,limit,status,subscription_id" {
		t.Fatalf("listReceiverDeliveries params = %v", paramNames)
	}
	if subsParam == nil || !subsParam.Value.Required || subsParam.Value.In != "query" {
		t.Fatal("listReceiverDeliveries must require the subscription_id query parameter")
	}

	_, getEvent := operation(t, swagger, "getReceiverEvent")
	event := jsonSchema(t, getEvent, 200)
	assertFields(t, "ReceiverEventSummary", event, "id", "type", "subject", "occurred_at", "received_at")
	assertRequired(t, "ReceiverEventSummary", event, "id", "type", "occurred_at", "received_at")

	_, stream := operation(t, swagger, "streamReceiver")
	streamResp := response(t, stream, 200)
	if streamResp.Content.Get("text/event-stream") == nil {
		t.Fatal("streamReceiver 200 must return text/event-stream")
	}
	for _, header := range []string{"Cache-Control", "X-Accel-Buffering"} {
		if streamResp.Headers[header] == nil {
			t.Errorf("streamReceiver 200 must declare header %s", header)
		}
	}
	if got := parameterNames(stream.Parameters, "query"); len(got) != 0 {
		t.Errorf("streamReceiver must not take query parameters, got %v", got)
	}
}

func TestReceiverWriteContract(t *testing.T) {
	swagger := loadContract(t)

	_, patch := operation(t, swagger, "patchReceiverSubscription")
	patchSchemaRef := patch.RequestBody.Value.Content.Get("application/json").Schema
	if got := refName(t, patchSchemaRef); got != "PatchReceiverSubscriptionRequest" {
		t.Fatalf("patchReceiverSubscription request ref = %q, want PatchReceiverSubscriptionRequest", got)
	}
	patchSchema := patchSchemaRef.Value
	assertFields(t, "PatchReceiverSubscriptionRequest", patchSchema, "enabled", "instructions", "expected_revision")
	assertRequired(t, "PatchReceiverSubscriptionRequest", patchSchema)
	assertStrictRequest(t, "PatchReceiverSubscriptionRequest", patchSchema)
	if patchSchema.Properties["enabled"].Value.Type == nil || !patchSchema.Properties["enabled"].Value.Type.Is("boolean") {
		t.Fatal("PatchReceiverSubscriptionRequest.enabled must be boolean")
	}
	if got := refName(t, patch.Responses.Status(200).Value.Content.Get("application/json").Schema); got != "Subscription" {
		t.Fatalf("patchReceiverSubscription 200 ref = %q, want Subscription", got)
	}

	_, del := operation(t, swagger, "deleteReceiverSubscription")
	if len(response(t, del, 204).Content) != 0 {
		t.Error("deleteReceiverSubscription 204 must not have a body")
	}

	_, claim := operation(t, swagger, "claimReceiver")
	claimSchemaRef := claim.RequestBody.Value.Content.Get("application/json").Schema
	if got := refName(t, claimSchemaRef); got != "ReceiverClaimRequest" {
		t.Fatalf("claimReceiver request ref = %q, want ReceiverClaimRequest", got)
	}
	claimSchema := claimSchemaRef.Value
	assertFields(t, "ReceiverClaimRequest", claimSchema, "limit", "wait_seconds")
	assertRequired(t, "ReceiverClaimRequest", claimSchema)
	assertStrictRequest(t, "ReceiverClaimRequest", claimSchema)
	if _, ok := claimSchema.Properties["consumer_id"]; ok {
		t.Error("ReceiverClaimRequest must not accept consumer_id")
	}
	if got := refName(t, claim.Responses.Status(200).Value.Content.Get("application/json").Schema); got != "ClaimResponse" {
		t.Fatalf("claimReceiver 200 ref = %q, want ClaimResponse", got)
	}

	_, ack := operation(t, swagger, "ackReceiver")
	ackRef := ack.RequestBody.Value.Content.Get("application/json").Schema
	if got := refName(t, ackRef); got != "ReceiverAckRequest" {
		t.Fatalf("ackReceiver request ref = %q, want ReceiverAckRequest", got)
	}
	assertFields(t, "ReceiverAckRequest", ackRef.Value, "lease_token")
	assertRequired(t, "ReceiverAckRequest", ackRef.Value, "lease_token")
	assertStrictRequest(t, "ReceiverAckRequest", ackRef.Value)
	if got := refName(t, ack.Responses.Status(200).Value.Content.Get("application/json").Schema); got != "ReceiverDelivery" {
		t.Fatalf("ackReceiver 200 ref = %q, want ReceiverDelivery", got)
	}

	_, nack := operation(t, swagger, "nackReceiver")
	nackRef := nack.RequestBody.Value.Content.Get("application/json").Schema
	if got := refName(t, nackRef); got != "ReceiverNackRequest" {
		t.Fatalf("nackReceiver request ref = %q, want ReceiverNackRequest", got)
	}
	assertFields(t, "ReceiverNackRequest", nackRef.Value, "lease_token", "error")
	assertRequired(t, "ReceiverNackRequest", nackRef.Value, "lease_token")
	assertStrictRequest(t, "ReceiverNackRequest", nackRef.Value)
	if got := refName(t, nack.Responses.Status(200).Value.Content.Get("application/json").Schema); got != "ReceiverDelivery" {
		t.Fatalf("nackReceiver 200 ref = %q, want ReceiverDelivery", got)
	}

	// Receiver routes must never take consumer_id parameters; the server derives the consumer from the token.
	for operationID, ref := range consumerLinkOperations {
		if !strings.HasPrefix(ref.path, "/api/v1/receiver") {
			continue
		}
		item, op := operation(t, swagger, operationID)
		for _, p := range append(append(openapi3.Parameters{}, item.Parameters...), op.Parameters...) {
			if p.Value != nil && p.Value.Name == "consumer_id" {
				t.Errorf("operation %s must not accept consumer_id", operationID)
			}
		}
	}
}

func TestReceiverSecretsStayInDedicatedSchemas(t *testing.T) {
	swagger := loadContract(t)

	tokenSchemas := map[string]bool{}
	codeSchemas := map[string]bool{}
	urlSchemas := map[string]bool{}
	for name, ref := range swagger.Components.Schemas {
		if ref == nil || ref.Value == nil {
			continue
		}
		if _, ok := ref.Value.Properties["token"]; ok {
			tokenSchemas[name] = true
		}
		if _, ok := ref.Value.Properties["code"]; ok {
			codeSchemas[name] = true
		}
		if _, ok := ref.Value.Properties["connection_url"]; ok {
			urlSchemas[name] = true
		}
	}
	if !tokenSchemas["ReceiverPairResponse"] {
		t.Error("ReceiverPairResponse must expose token")
	}
	if len(tokenSchemas) != 1 {
		t.Errorf("token must only appear in ReceiverPairResponse, found in %v", tokenSchemas)
	}
	// CodeRequest is the pre-existing MFA verification code; the pairing code stays in ReceiverPairRequest.
	delete(codeSchemas, "CodeRequest")
	if len(codeSchemas) != 1 || !codeSchemas["ReceiverPairRequest"] {
		t.Errorf("pairing code must only appear in ReceiverPairRequest, found in %v", codeSchemas)
	}
	if len(urlSchemas) != 1 || !urlSchemas["ConsumerConnectionCreated"] {
		t.Errorf("connection_url must only appear in ConsumerConnectionCreated, found in %v", urlSchemas)
	}
}
