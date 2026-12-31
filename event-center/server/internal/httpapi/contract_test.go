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
	rulesFlag := health.Value.Properties["subscription_rules"]
	if rulesFlag == nil || rulesFlag.Value == nil || rulesFlag.Value.Type == nil || !rulesFlag.Value.Type.Is("boolean") {
		t.Fatalf("Health.subscription_rules = %v, want optional boolean", rulesFlag)
	}
	format := health.Value.Properties["subscription_rule_format"]
	if format == nil || format.Value == nil || format.Value.Type == nil || !format.Value.Type.Is("string") {
		t.Fatalf("Health.subscription_rule_format = %v, want optional string", format)
	}
	if len(format.Value.Enum) != 1 || format.Value.Enum[0] != "single_type_v1" {
		t.Fatalf("Health.subscription_rule_format enum = %v, want [single_type_v1]", format.Value.Enum)
	}
	for _, req := range health.Value.Required {
		if req == "subscription_rules" || req == "subscription_rule_format" {
			t.Fatalf("Health.%s must stay optional for older servers", req)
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
	if rules.Value.MinItems != 1 || rules.Value.MaxItems == nil || *rules.Value.MaxItems != 64 {
		t.Fatalf("SubscriptionFilter.rules bounds = min %d max %v, want 1..64", rules.Value.MinItems, rules.Value.MaxItems)
	}
	ruleSchema := swagger.Components.Schemas["SubscriptionRule"]
	if ruleSchema == nil || ruleSchema.Value == nil {
		t.Fatal("SubscriptionRule schema is missing")
	}
	if ruleSchema.Value.AdditionalProperties.Has == nil || *ruleSchema.Value.AdditionalProperties.Has {
		t.Fatal("SubscriptionRule must reject additional properties")
	}
	if len(ruleSchema.Value.Required) != 1 || ruleSchema.Value.Required[0] != "type" {
		t.Fatalf("SubscriptionRule.required = %v, want [type]", ruleSchema.Value.Required)
	}
	typeProp := ruleSchema.Value.Properties["type"]
	if typeProp == nil || typeProp.Value == nil || typeProp.Value.Type == nil || !typeProp.Value.Type.Is("string") || typeProp.Value.MinLength != 1 {
		t.Fatalf("SubscriptionRule.type = %v, want non-empty string", typeProp)
	}
	if typesProp, ok := ruleSchema.Value.Properties["types"]; ok {
		t.Fatalf("SubscriptionRule.types must be removed, found %v", typesProp)
	}
	conditions := ruleSchema.Value.Properties["conditions"]
	if conditions == nil || conditions.Value == nil || conditions.Value.Items == nil || conditions.Value.Items.Ref == "" {
		t.Fatal("SubscriptionRule.conditions must reference SubscriptionCondition items")
	}
	if conditions.Value.MaxItems == nil || *conditions.Value.MaxItems != 16 {
		t.Fatalf("SubscriptionRule.conditions maxItems = %v, want 16", conditions.Value.MaxItems)
	}

	previewItem := swagger.Components.Schemas["SubscriptionPreviewItem"]
	if previewItem == nil || previewItem.Value == nil {
		t.Fatal("SubscriptionPreviewItem schema is missing")
	}
	previewReasons := previewItem.Value.Properties["reasons"]
	if previewReasons == nil || previewReasons.Value == nil {
		t.Fatal("SubscriptionPreviewItem.reasons is missing")
	}
	descriptions := map[string]string{
		"Health.subscription_rules":       rulesFlag.Value.Description,
		"Health.subscription_rule_format": format.Value.Description,
		"SubscriptionFilter":              filterSchema.Value.Description,
		"SubscriptionFilter.rules":        rules.Value.Description,
		"SubscriptionRule":                ruleSchema.Value.Description,
		"SubscriptionRule.conditions":     conditions.Value.Description,
		"SubscriptionPreviewItem.reasons": previewReasons.Value.Description,
	}
	for name, description := range descriptions {
		if strings.Contains(strings.ToLower(description), "group") {
			t.Errorf("%s description must describe event rules, not groups: %q", name, description)
		}
	}
}
