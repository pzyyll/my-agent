// Package mcp contains the protocol-level Event Center MCP server: catalog compilation,
// input schema validation, result envelopes and the Streamable HTTP transport.
package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/jsonschema-go/jsonschema"
)

// Tool is one MCP tool registered on the protocol server. Call receives schema-validated JSON
// arguments (an object, normalized to {} when omitted) and must return a JSON-marshalable object.
// Return *PublicError (or wrap it) for errors whose code and message are safe to show to callers.
type Tool struct {
	Name        string
	Description string
	InputSchema map[string]any
	ReadOnly    bool
	Call        func(context.Context, json.RawMessage) (any, error)
}

// PublicError is a business error whose code and message are safe to expose to MCP clients.
// Any other error returned by a tool is hidden behind a generic internal_error result.
type PublicError struct {
	Code    string
	Message string
}

func (e *PublicError) Error() string {
	if e == nil {
		return ""
	}
	return e.Code + ": " + e.Message
}

type compiledTool struct {
	tool   Tool
	schema *jsonschema.Resolved
}

// Catalog is a validated, compiled set of MCP tools.
type Catalog struct {
	order  []*compiledTool
	byName map[string]*compiledTool
}

// CompileCatalog validates tool definitions and compiles their input JSON Schemas.
func CompileCatalog(tools []Tool) (*Catalog, error) {
	c := &Catalog{byName: make(map[string]*compiledTool, len(tools))}
	for i, tool := range tools {
		if err := validateToolDefinition(tool); err != nil {
			return nil, fmt.Errorf("tool %d (%q): %w", i, tool.Name, err)
		}
		if _, dup := c.byName[tool.Name]; dup {
			return nil, fmt.Errorf("duplicate MCP tool name %q", tool.Name)
		}
		raw, err := json.Marshal(tool.InputSchema)
		if err != nil {
			return nil, fmt.Errorf("tool %q: encode input schema: %w", tool.Name, err)
		}
		var schema jsonschema.Schema
		if err := json.Unmarshal(raw, &schema); err != nil {
			return nil, fmt.Errorf("tool %q: decode input schema: %w", tool.Name, err)
		}
		resolved, err := schema.Resolve(nil)
		if err != nil {
			return nil, fmt.Errorf("tool %q: resolve input schema: %w", tool.Name, err)
		}
		ct := &compiledTool{tool: tool, schema: resolved}
		c.order = append(c.order, ct)
		c.byName[tool.Name] = ct
	}
	return c, nil
}

func validateToolDefinition(tool Tool) error {
	if tool.Name == "" {
		return fmt.Errorf("name is required")
	}
	if tool.Description == "" {
		return fmt.Errorf("description is required")
	}
	if tool.Call == nil {
		return fmt.Errorf("call handler is required")
	}
	if tool.InputSchema == nil {
		return fmt.Errorf("input schema is required")
	}
	if typ, _ := tool.InputSchema["type"].(string); typ != "object" {
		return fmt.Errorf(`input schema type must be "object"`)
	}
	ap, ok := tool.InputSchema["additionalProperties"].(bool)
	if !ok || ap {
		return fmt.Errorf("input schema must set additionalProperties to false")
	}
	if _, ok := tool.InputSchema["properties"].(map[string]any); !ok {
		return fmt.Errorf("input schema must have a properties object")
	}
	return nil
}

func (ct *compiledTool) validate(raw json.RawMessage) (json.RawMessage, error) {
	args := bytes.TrimSpace(raw)
	if len(args) == 0 || bytes.Equal(args, []byte("null")) {
		args = []byte("{}")
	}
	var value any
	if err := json.Unmarshal(args, &value); err != nil {
		return nil, fmt.Errorf("arguments must be valid JSON: %v", err)
	}
	if err := ct.schema.Validate(value); err != nil {
		return nil, err
	}
	return append(json.RawMessage(nil), args...), nil
}
