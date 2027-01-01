package httpapi

import (
	"context"
	"encoding/json"

	protocol "github.com/czllo/event-center/server/internal/mcp"
)

// mcpTool describes one tool exposed over /mcp. Business adapters live in mcp_*.go and call
// Server methods directly. routes lists the exact keys of scopeByRoute in router.go; every
// listed route's scope is required to discover or call the tool. admin additionally requires
// isManagementAdmin (a full Web administrator session or an API key carrying every
// AdminManagementScopes entry).
//
// call receives schema-validated JSON arguments (an object; {} when omitted) and returns a
// JSON object for structuredContent. Return mcpError(code, message) for business errors that
// are safe to show; all other errors are hidden as internal_error.
type mcpTool struct {
	name        string
	description string
	routes      []string
	input       map[string]any
	call        func(context.Context, json.RawMessage) (any, error)
	admin       bool
}

// mcpObject builds a strict object input schema for MCP tools.
func mcpObject(properties map[string]any, required ...string) map[string]any {
	if properties == nil {
		properties = map[string]any{}
	}
	schema := map[string]any{
		"type":                 "object",
		"properties":           properties,
		"additionalProperties": false,
	}
	if len(required) > 0 {
		schema["required"] = append([]string(nil), required...)
	}
	return schema
}

// mcpError returns a business error whose code and message are exposed to MCP callers.
func mcpError(code, message string) error {
	return &protocol.PublicError{Code: code, Message: message}
}
