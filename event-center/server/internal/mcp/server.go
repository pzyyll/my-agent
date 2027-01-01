package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// Options configures the protocol-level MCP handler.
type Options struct {
	Version      string
	Instructions string
	MaxBodyBytes int64
	// Visible filters tools/list for the caller in ctx. Calls are still authorized by the
	// caller-provided Tool.Call wrapper, never only by hiding a tool from the list.
	Visible func(context.Context, string) bool
	// LogError receives sanitized unexpected tool errors (never shown to MCP clients).
	LogError func(ctx context.Context, tool string, err error)
	// ProxyHosts lists exact Host header values (normally the Host of EVENT_CENTER_PUBLIC_BASE_URL)
	// allowed on a loopback listener behind a reverse proxy. Every other non-loopback Host keeps
	// the SDK DNS-rebinding protection.
	ProxyHosts []string
}

// Handler serves the stateless Streamable HTTP MCP endpoint for one compiled catalog.
type Handler struct {
	catalog    *Catalog
	logError   func(context.Context, string, error)
	http       http.Handler
	proxyHosts map[string]bool
}

// NewHandler builds the MCP protocol server. All tools are registered; Visible only hides
// tools from discovery and the authorization wrapper on each Tool.Call rejects direct calls.
func NewHandler(catalog *Catalog, opts Options) *Handler {
	if catalog == nil {
		panic("mcp: nil catalog")
	}
	h := &Handler{catalog: catalog, logError: opts.LogError, proxyHosts: make(map[string]bool, len(opts.ProxyHosts))}
	for _, host := range opts.ProxyHosts {
		if normalized := normalizeHost(host); normalized != "" {
			h.proxyHosts[normalized] = true
		}
	}
	version := strings.TrimSpace(opts.Version)
	if version == "" {
		version = "dev"
	}
	server := sdk.NewServer(
		&sdk.Implementation{Name: "event-center", Title: "Event Center", Version: version},
		&sdk.ServerOptions{
			Instructions: opts.Instructions,
			PageSize:     100,
			Capabilities: &sdk.ServerCapabilities{Tools: &sdk.ToolCapabilities{}},
		},
	)
	openWorld := false
	for _, ct := range catalog.order {
		ct := ct
		server.AddTool(&sdk.Tool{
			Name:        ct.tool.Name,
			Description: ct.tool.Description,
			InputSchema: ct.tool.InputSchema,
			Annotations: &sdk.ToolAnnotations{
				ReadOnlyHint:  ct.tool.ReadOnly,
				OpenWorldHint: &openWorld,
			},
		}, func(ctx context.Context, req *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
			return h.callTool(ctx, ct, req)
		})
	}
	if opts.Visible != nil {
		server.AddReceivingMiddleware(func(next sdk.MethodHandler) sdk.MethodHandler {
			return func(ctx context.Context, method string, req sdk.Request) (sdk.Result, error) {
				res, err := next(ctx, method, req)
				if err != nil || method != "tools/list" {
					return res, err
				}
				list, ok := res.(*sdk.ListToolsResult)
				if !ok || list == nil {
					return res, nil
				}
				filtered := make([]*sdk.Tool, 0, len(list.Tools))
				for _, tool := range list.Tools {
					if tool != nil && opts.Visible(ctx, tool.Name) {
						filtered = append(filtered, tool)
					}
				}
				cloned := *list
				cloned.Tools = filtered
				return &cloned, nil
			}
		})
	}
	maxBody := opts.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = 1 << 20
	}
	h.http = sdk.NewStreamableHTTPHandler(
		func(*http.Request) *sdk.Server { return server },
		&sdk.StreamableHTTPOptions{
			Stateless:                    true,
			JSONResponse:                 true,
			PropagateRequestCancellation: true,
			MaxRequestBodyBytes:          maxBody,
		},
	)
	return h
}

// ServeHTTP implements http.Handler. Only an exact configured public Host bypasses the SDK's
// loopback-listener Host check by presenting a loopback Host to the SDK; untrusted forwarding
// headers are never consulted.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if host := normalizeHost(r.Host); host != "" && h.proxyHosts[host] {
		clone := r.Clone(r.Context())
		clone.Host = "localhost"
		h.http.ServeHTTP(w, clone)
		return
	}
	h.http.ServeHTTP(w, r)
}

func normalizeHost(host string) string {
	return strings.ToLower(strings.TrimSpace(host))
}

func (h *Handler) callTool(ctx context.Context, ct *compiledTool, req *sdk.CallToolRequest) (result *sdk.CallToolResult, retErr error) {
	defer func() {
		if r := recover(); r != nil {
			h.log(ctx, ct.tool.Name, fmt.Errorf("tool panic (%T)", r))
			result = toolError("internal_error", "internal error")
			retErr = nil
		}
	}()
	var raw json.RawMessage
	if req != nil && req.Params != nil {
		raw = req.Params.Arguments
	}
	args, err := ct.validate(raw)
	if err != nil {
		// Do not echo schema validation details or caller values back to the client or logs.
		return toolError("invalid_request", "invalid arguments"), nil
	}
	out, err := ct.tool.Call(ctx, args)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var pub *PublicError
		if errors.As(err, &pub) && pub != nil {
			code := strings.TrimSpace(pub.Code)
			if code == "" {
				code = "error"
			}
			return toolError(code, pub.Message), nil
		}
		h.log(ctx, ct.tool.Name, fmt.Errorf("tool error (%T)", err))
		return toolError("internal_error", "internal error"), nil
	}
	encoded, err := json.Marshal(out)
	if err != nil {
		h.log(ctx, ct.tool.Name, fmt.Errorf("result encode error (%T)", err))
		return toolError("internal_error", "internal error"), nil
	}
	if len(encoded) == 0 || encoded[0] != '{' {
		h.log(ctx, ct.tool.Name, errors.New("tool result is not a JSON object"))
		return toolError("internal_error", "internal error"), nil
	}
	return &sdk.CallToolResult{
		Content:           []sdk.Content{&sdk.TextContent{Text: string(encoded)}},
		StructuredContent: json.RawMessage(encoded),
	}, nil
}

func (h *Handler) log(ctx context.Context, tool string, err error) {
	if h != nil && h.logError != nil {
		h.logError(ctx, tool, err)
	}
}

func toolError(code, message string) *sdk.CallToolResult {
	raw, _ := json.Marshal(map[string]string{"code": code, "message": message})
	return &sdk.CallToolResult{
		Content:           []sdk.Content{&sdk.TextContent{Text: string(raw)}},
		StructuredContent: json.RawMessage(raw),
		IsError:           true,
	}
}
