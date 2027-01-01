package httpapi

import (
	"strings"
	"testing"
)

func TestMCPSubscriptionTitleSchemaAndDescriptions(t *testing.T) {
	var listDesc, getDesc, manageDesc string
	var manage map[string]any
	for _, tool := range (&Server{}).mcpSubscriptionTools() {
		switch tool.name {
		case "list_subscriptions":
			listDesc = tool.description
		case "get_subscription":
			getDesc = tool.description
		case "manage_subscription":
			manageDesc = tool.description
			manage = tool.input
		}
	}
	if !strings.Contains(listDesc, "title") {
		t.Errorf("list_subscriptions description must mention title: %q", listDesc)
	}
	if !strings.Contains(getDesc, "title") {
		t.Errorf("get_subscription description must mention title: %q", getDesc)
	}
	if !strings.Contains(manageDesc, "title") {
		t.Errorf("manage_subscription description must mention title: %q", manageDesc)
	}
	if manage == nil {
		t.Fatal("manage_subscription tool is missing")
	}
	properties, ok := manage["properties"].(map[string]any)
	if !ok {
		t.Fatalf("manage_subscription properties = %T", manage["properties"])
	}
	title, ok := properties["title"].(map[string]any)
	if !ok {
		t.Fatalf("manage_subscription.title schema is missing: %v", properties)
	}
	if title["type"] != "string" {
		t.Fatalf("title type = %v, want string", title["type"])
	}
	if maxLen, ok := title["maxLength"].(int); !ok || maxLen != 120 {
		t.Fatalf("title maxLength = %v, want 120", title["maxLength"])
	}
	if desc, _ := title["description"].(string); !strings.Contains(desc, "120") || !strings.Contains(desc, "create") || !strings.Contains(desc, "update") {
		t.Fatalf("title description must document create/update and the limit: %q", desc)
	}
}
