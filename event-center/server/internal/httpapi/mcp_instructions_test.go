package httpapi

import (
	"strings"
	"testing"
)

// TestMCPSubscriptionInstructionsSchema checks that manage_subscription advertises the
// instruction fields, bounds and pairing rules to MCP clients.
func TestMCPSubscriptionInstructionsSchema(t *testing.T) {
	var manage map[string]any
	for _, tool := range (&Server{}).mcpSubscriptionTools() {
		if tool.name == "manage_subscription" {
			manage = tool.input
			break
		}
	}
	if manage == nil {
		t.Fatal("manage_subscription tool is missing")
	}
	properties, ok := manage["properties"].(map[string]any)
	if !ok {
		t.Fatalf("manage_subscription properties = %T", manage["properties"])
	}
	instructions, ok := properties["instructions"].(map[string]any)
	if !ok {
		t.Fatalf("manage_subscription.instructions schema is missing: %v", properties)
	}
	if instructions["type"] != "string" {
		t.Fatalf("instructions type = %v, want string", instructions["type"])
	}
	if maxLen, ok := instructions["maxLength"].(int); !ok || maxLen != 16000 {
		t.Fatalf("instructions maxLength = %v, want 16000", instructions["maxLength"])
	}
	if desc, _ := instructions["description"].(string); !strings.Contains(desc, "expected_revision") || !strings.Contains(desc, "16000") {
		t.Fatalf("instructions description must document expected_revision and the limit: %q", desc)
	}
	revision, ok := properties["expected_revision"].(map[string]any)
	if !ok {
		t.Fatalf("manage_subscription.expected_revision schema is missing: %v", properties)
	}
	if revision["type"] != "integer" {
		t.Fatalf("expected_revision type = %v, want integer", revision["type"])
	}
	if minimum, ok := revision["minimum"].(int); !ok || minimum != 0 {
		t.Fatalf("expected_revision minimum = %v, want 0", revision["minimum"])
	}
	// The tool description must explain CAS conflict and the create/update distinctions.
	var description string
	for _, tool := range (&Server{}).mcpSubscriptionTools() {
		if tool.name == "manage_subscription" {
			description = tool.description
		}
	}
	for _, want := range []string{"instructions", "expected_revision", "instructions_conflict", "subscription_instructions_mismatch"} {
		if !strings.Contains(description, want) {
			t.Errorf("manage_subscription description must mention %q", want)
		}
	}
}
