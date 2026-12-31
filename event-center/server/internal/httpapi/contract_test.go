package httpapi

import (
	"context"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"

	"github.com/czllo/event-center/server/internal/httpapi/generated"
)

func TestOpenAPIContractValid(t *testing.T) {
	swagger, err := generated.GetSwagger()
	if err != nil {
		t.Fatalf("embedded swagger: %v", err)
	}
	if err := swagger.Validate(context.Background()); err != nil {
		t.Fatalf("OpenAPI contract is invalid: %v", err)
	}
	paths := 0
	for _, item := range swagger.Paths.Map() {
		for range item.Operations() {
			paths++
		}
	}
	if paths < 20 {
		t.Fatalf("expected the full V0.1 contract, found %d operations", paths)
	}
	var _ *openapi3.T = swagger
}

func TestSubscriptionScopeContract(t *testing.T) {
	swagger, err := generated.GetSwagger()
	if err != nil {
		t.Fatalf("embedded swagger: %v", err)
	}
	sub := swagger.Components.Schemas["Subscription"]
	if sub == nil || sub.Value == nil {
		t.Fatal("Subscription schema is missing")
	}
	scope, ok := sub.Value.Properties["scope_mode"]
	if !ok || scope == nil || scope.Value == nil {
		t.Fatal("Subscription.scope_mode is missing from the contract")
	}
	if scope.Value.Type == nil || !scope.Value.Type.Is("string") {
		t.Fatalf("Subscription.scope_mode type = %v, want string", scope.Value.Type)
	}
	wantModes := map[string]bool{"legacy_v1": false, "legacy_v2": false, "current": false}
	for _, mode := range scope.Value.Enum {
		if s, ok := mode.(string); ok {
			if _, tracked := wantModes[s]; tracked {
				wantModes[s] = true
			}
		}
	}
	for mode, seen := range wantModes {
		if !seen {
			t.Errorf("Subscription.scope_mode enum misses %q", mode)
		}
	}
	required := false
	for _, name := range sub.Value.Required {
		if name == "scope_mode" {
			required = true
		}
	}
	if !required {
		t.Error("Subscription.scope_mode must be required on every response")
	}
	description := scope.Value.Description
	for _, token := range []string{
		"legacy_v1", "legacy_v2", "current",
		"github.issue.opened", "github.pull_request.opened", "github.pull_request.ready_for_review",
		"github.pull_request.review_requested", "github.pull_request.edited", "github.pull_request.synchronize",
		"github.release.published", "draft",
	} {
		if !strings.Contains(description, token) {
			t.Errorf("Subscription.scope_mode description must document %q", token)
		}
	}
	patch := swagger.Components.Schemas["PatchSubscriptionRequest"]
	if patch == nil || patch.Value == nil {
		t.Fatal("PatchSubscriptionRequest schema is missing")
	}
	upgrade, ok := patch.Value.Properties["upgrade_scope"]
	if !ok || upgrade == nil || upgrade.Value == nil {
		t.Fatal("PatchSubscriptionRequest.upgrade_scope is missing from the contract")
	}
	if upgrade.Value.Type == nil || !upgrade.Value.Type.Is("boolean") {
		t.Fatalf("PatchSubscriptionRequest.upgrade_scope type = %v, want boolean", upgrade.Value.Type)
	}
}

func TestSubscriptionRulesAndHealthContract(t *testing.T) {
	swagger, err := generated.GetSwagger()
	if err != nil {
		t.Fatalf("embedded swagger: %v", err)
	}
	health := swagger.Components.Schemas["Health"]
	if health == nil || health.Value == nil {
		t.Fatal("Health schema is missing")
	}
	props := health.Value.Properties["subscription_rules"]
	if props == nil || props.Value == nil || props.Value.Type == nil || !props.Value.Type.Is("boolean") {
		t.Fatalf("Health.subscription_rules = %v, want optional boolean", props)
	}
	for _, req := range health.Value.Required {
		if req == "subscription_rules" {
			t.Fatal("Health.subscription_rules must stay optional for older servers")
		}
	}

	filterSchema := swagger.Components.Schemas["SubscriptionFilter"]
	if filterSchema == nil || filterSchema.Value == nil {
		t.Fatal("SubscriptionFilter schema is missing")
	}
	rules := filterSchema.Value.Properties["rules"]
	if rules == nil || rules.Value == nil || rules.Value.Items == nil || rules.Value.Items.Ref == "" {
		t.Fatal("SubscriptionFilter.rules must reference SubscriptionRule items")
	}
	ruleSchema := swagger.Components.Schemas["SubscriptionRule"]
	if ruleSchema == nil || ruleSchema.Value == nil {
		t.Fatal("SubscriptionRule schema is missing")
	}
	if ruleSchema.Value.AdditionalProperties.Has == nil || *ruleSchema.Value.AdditionalProperties.Has {
		t.Fatal("SubscriptionRule must reject additional properties")
	}
	requiredTypes := false
	for _, req := range ruleSchema.Value.Required {
		if req == "types" {
			requiredTypes = true
		}
	}
	if !requiredTypes {
		t.Fatal("SubscriptionRule.types must be required")
	}
}
