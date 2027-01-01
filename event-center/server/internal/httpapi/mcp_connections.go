package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

// mcpConnectionTools is the P3 connection catalogue: one aggregated tool that issues, lists and revokes
// one-time consumer pairing links through the same management core as the REST handlers. Every action
// requires the full administrator check because a pairing link can indirectly grant consumption.
func (s *Server) mcpConnectionTools() []mcpTool {
	return []mcpTool{
		{
			name: "manage_consumer_connection",
			description: "Create, list or revoke one-time pairing links for one consumer (write). Requires full " +
				"administrator access: the API key must carry every management scope, including consumers:read and " +
				"consumers:write; consumers-only or partial scopes are refused for discovery and direct calls. " +
				"action=create accepts only consumer_id, issues a single-use pairing link valid for 10 minutes and " +
				"returns {id, consumer_id, connection_url, expires_at}; connection_url is <public base URL>/connect#" +
				"<code> where the fragment holds a one-time secret code, so hand it only to the intended target (prefer " +
				"the Web Admin copy action or the target plugin pairing input), never paste it into public " +
				"conversation, logs or tool state, and do not repeat it in summaries. action=list accepts only " +
				"consumer_id and returns {items: [{id, consumer_id, status, created_at, expires_at, paired_at, " +
				"revoked_at}]} newest first with connection metadata only: status is pending, active, expired or " +
				"revoked; expires_at is the exchange deadline only and does not limit an issued receiver token. Listing " +
				"never returns connection_url, one-time codes or receiver tokens, so repeated listing is safe. " +
				"action=revoke requires consumer_id and connection_id, revokes a pending or active connection addressed " +
				"by both ids (idempotent), and returns {revoked: true, connection_id}; it never deletes the consumer, " +
				"subscriptions, events or deliveries. Unknown consumers or connections, and connection ids owned by " +
				"another consumer, return not_found. connection_id is rejected for create and list. The long-lived " +
				"receiver token is returned only once by the receiver pairing endpoint, never by this tool.",
			routes: []string{
				"POST /api/v1/consumers/:id/connections",
				"GET /api/v1/consumers/:id/connections",
				"DELETE /api/v1/consumers/:id/connections/:connection_id",
			},
			admin: true,
			input: mcpObject(map[string]any{
				"action": map[string]any{
					"type":        "string",
					"enum":        []string{"create", "list", "revoke"},
					"description": "Operation to perform.",
				},
				"consumer_id":   mcpResourceIDProperty("Consumer id whose pairing connection is managed; required for every action."),
				"connection_id": mcpResourceIDProperty("Connection id; required for revoke and rejected for create and list."),
			}, "action", "consumer_id"),
			call: s.mcpCallManageConsumerConnection,
		},
	}
}

// mcpConnectionRevoked is the revoke result. It carries no credential material.
type mcpConnectionRevoked struct {
	Revoked      bool               `json:"revoked"`
	ConnectionID openapi_types.UUID `json:"connection_id"`
}

func (s *Server) mcpCallManageConsumerConnection(ctx context.Context, raw json.RawMessage) (any, error) {
	var args struct {
		Action       string  `json:"action"`
		ConsumerID   string  `json:"consumer_id"`
		ConnectionID *string `json:"connection_id"`
	}
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	principal, ok := principalFromCtx(ctx)
	if !ok {
		return nil, mcpError("unauthorized", "authentication required")
	}
	if !isManagementAdmin(principal) {
		return nil, mcpError("forbidden", "administrator access is required")
	}
	consumerID, err := mcpResourceParseID(args.ConsumerID, "consumer_id")
	if err != nil {
		return nil, err
	}
	switch args.Action {
	case "create":
		if args.ConnectionID != nil {
			return nil, mcpError("invalid_request", "connection_id is only allowed with action revoke")
		}
		issued, err := s.issueConsumerConnection(ctx, principal, consumerID)
		if err != nil {
			return nil, mcpConnectionError(err, consumerID, uuid.Nil)
		}
		return gen.ConsumerConnectionCreated{
			Id:            openapi_types.UUID(issued.ID),
			ConsumerId:    openapi_types.UUID(issued.ConsumerID),
			ConnectionUrl: issued.ConnectionURL,
			ExpiresAt:     issued.ExpiresAt,
		}, nil
	case "list":
		if args.ConnectionID != nil {
			return nil, mcpError("invalid_request", "connection_id is only allowed with action revoke")
		}
		rows, err := s.listConsumerConnections(ctx, principal, consumerID)
		if err != nil {
			return nil, mcpConnectionError(err, consumerID, uuid.Nil)
		}
		out := gen.ConsumerConnectionList{Items: make([]gen.ConsumerConnection, 0, len(rows))}
		for _, row := range rows {
			out.Items = append(out.Items, connectionAPI(row))
		}
		return out, nil
	case "revoke":
		if args.ConnectionID == nil {
			return nil, mcpError("invalid_request", "connection_id is required for action revoke")
		}
		connectionID, err := mcpResourceParseID(*args.ConnectionID, "connection_id")
		if err != nil {
			return nil, err
		}
		if err := s.revokeConsumerConnection(ctx, principal, consumerID, connectionID); err != nil {
			return nil, mcpConnectionError(err, consumerID, connectionID)
		}
		return mcpConnectionRevoked{Revoked: true, ConnectionID: openapi_types.UUID(connectionID)}, nil
	default:
		return nil, mcpError("invalid_request", "action must be create, list or revoke")
	}
}

// mcpConnectionError maps shared connection-core errors to fixed public messages. Unexpected errors are
// returned unchanged so the MCP transport hides them as internal_error and never echoes credential material.
func mcpConnectionError(err error, consumerID, connectionID uuid.UUID) error {
	switch {
	case errors.Is(err, errConnectionAdminRequired):
		return mcpError("forbidden", "administrator access is required")
	case errors.Is(err, store.ErrNotFound):
		if connectionID != uuid.Nil {
			return mcpError("not_found", fmt.Sprintf("connection %s was not found for consumer %s", connectionID, consumerID))
		}
		return mcpError("not_found", fmt.Sprintf("consumer %s was not found", consumerID))
	case errors.Is(err, store.ErrInvalid):
		return mcpError("invalid_request", "invalid connection request")
	default:
		return err
	}
}
