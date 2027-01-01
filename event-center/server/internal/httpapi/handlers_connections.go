package httpapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

const (
	connectionCodeTTL = 10 * time.Minute
	noStoreValue      = "no-store"
)

// errConnectionAdminRequired marks a connection management attempt without full management permissions.
var errConnectionAdminRequired = errors.New("administrator access is required")

// issuedConsumerConnection is the one-time issuance result shared by REST and MCP. ConnectionURL contains the only
// occurrence of the plaintext pairing code.
type issuedConsumerConnection struct {
	ID            uuid.UUID
	ConsumerID    uuid.UUID
	ConnectionURL string
	ExpiresAt     time.Time
}

// consumerConnectionView is connection metadata without credentials.
type consumerConnectionView struct {
	ID         uuid.UUID
	ConsumerID uuid.UUID
	Status     string
	CreatedAt  time.Time
	ExpiresAt  time.Time
	PairedAt   *time.Time
	RevokedAt  *time.Time
}

// receiverFromCtx returns the receiver binding set by the receiver auth middleware.
func receiverFromCtx(ctx context.Context) (auth.ReceiverPrincipal, bool) {
	if g, ok := ctx.(interface{ Get(any) (any, bool) }); ok {
		if v, ok := g.Get("receiver"); ok {
			if p, ok := v.(auth.ReceiverPrincipal); ok {
				return p, true
			}
		}
	}
	return auth.ReceiverFrom(ctx)
}

// issueConsumerConnection is the shared management core for REST and MCP. It requires full management permissions
// because a pairing link can indirectly obtain consume and delete access.
func (s *Server) issueConsumerConnection(ctx context.Context, principal auth.Principal, consumerID uuid.UUID) (issuedConsumerConnection, error) {
	if !isManagementAdmin(principal) {
		return issuedConsumerConnection{}, errConnectionAdminRequired
	}
	code, err := auth.GenerateConnectionCode()
	if err != nil {
		return issuedConsumerConnection{}, err
	}
	expiresAt := time.Now().UTC().Add(connectionCodeTTL)
	row, err := s.store.CreateConnection(ctx, consumerID, auth.HashKey(code), expiresAt)
	if err != nil {
		return issuedConsumerConnection{}, err
	}
	return issuedConsumerConnection{
		ID:            row.ID,
		ConsumerID:    row.ConsumerID,
		ConnectionURL: strings.TrimRight(s.cfg.PublicBaseURL, "/") + "/connect#" + code,
		ExpiresAt:     row.ExpiresAt,
	}, nil
}

// listConsumerConnections is the shared metadata listing core for REST and MCP.
func (s *Server) listConsumerConnections(ctx context.Context, principal auth.Principal, consumerID uuid.UUID) ([]consumerConnectionView, error) {
	if !isManagementAdmin(principal) {
		return nil, errConnectionAdminRequired
	}
	rows, err := s.store.ListConnections(ctx, consumerID)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	out := make([]consumerConnectionView, 0, len(rows))
	for _, r := range rows {
		out = append(out, consumerConnectionView{
			ID:         r.ID,
			ConsumerID: r.ConsumerID,
			Status:     store.ConnectionStatus(r.Status, r.ExpiresAt, now),
			CreatedAt:  r.CreatedAt,
			ExpiresAt:  r.ExpiresAt,
			PairedAt:   r.PairedAt,
			RevokedAt:  r.RevokedAt,
		})
	}
	return out, nil
}

// revokeConsumerConnection is the shared revocation core for REST and MCP.
func (s *Server) revokeConsumerConnection(ctx context.Context, principal auth.Principal, consumerID, connectionID uuid.UUID) error {
	if !isManagementAdmin(principal) {
		return errConnectionAdminRequired
	}
	return s.store.RevokeConnection(ctx, consumerID, connectionID)
}

func connectionAPI(r consumerConnectionView) gen.ConsumerConnection {
	return gen.ConsumerConnection{
		Id:         uid(r.ID),
		ConsumerId: uid(r.ConsumerID),
		Status:     gen.ConsumerConnectionStatus(r.Status),
		CreatedAt:  r.CreatedAt,
		ExpiresAt:  r.ExpiresAt,
		PairedAt:   r.PairedAt,
		RevokedAt:  r.RevokedAt,
	}
}

func createConnectionProblem(status int, detail string) gen.CreateConsumerConnectionResponseObject {
	switch status {
	case http.StatusForbidden:
		return gen.CreateConsumerConnection403ApplicationProblemPlusJSONResponse(newProblem(403, "forbidden", "Forbidden", detail))
	case http.StatusNotFound:
		return gen.CreateConsumerConnection404ApplicationProblemPlusJSONResponse(newProblem(404, "", "Not Found", detail))
	case http.StatusConflict:
		return gen.CreateConsumerConnection409ApplicationProblemPlusJSONResponse(newProblem(409, "", "Conflict", detail))
	default:
		return gen.CreateConsumerConnection400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(newProblem(400, "", "Bad Request", detail))}
	}
}

// CreateConsumerConnection implements POST /api/v1/consumers/{id}/connections.
func (s *Server) CreateConsumerConnection(ctx context.Context, req gen.CreateConsumerConnectionRequestObject) (gen.CreateConsumerConnectionResponseObject, error) {
	principal, _ := principalFromCtx(ctx)
	issued, err := s.issueConsumerConnection(ctx, principal, uuid.UUID(req.Id))
	if err != nil {
		if errors.Is(err, errConnectionAdminRequired) {
			return createConnectionProblem(http.StatusForbidden, "administrator access is required to issue connection links"), nil
		}
		if errors.Is(err, store.ErrNotFound) {
			return createConnectionProblem(http.StatusNotFound, "consumer not found"), nil
		}
		status, p := s.problemFor(err)
		if status == http.StatusInternalServerError {
			return nil, err
		}
		detail := "invalid request"
		if p.Detail != nil {
			detail = *p.Detail
		}
		return createConnectionProblem(status, detail), nil
	}
	cc := noStoreValue
	return gen.CreateConsumerConnection201JSONResponse{
		Body: gen.ConsumerConnectionCreated{
			Id:            uid(issued.ID),
			ConsumerId:    uid(issued.ConsumerID),
			ConnectionUrl: issued.ConnectionURL,
			ExpiresAt:     issued.ExpiresAt,
		},
		Headers: gen.CreateConsumerConnection201ResponseHeaders{CacheControl: &cc},
	}, nil
}

// ListConsumerConnections implements GET /api/v1/consumers/{id}/connections.
func (s *Server) ListConsumerConnections(ctx context.Context, req gen.ListConsumerConnectionsRequestObject) (gen.ListConsumerConnectionsResponseObject, error) {
	principal, _ := principalFromCtx(ctx)
	rows, err := s.listConsumerConnections(ctx, principal, uuid.UUID(req.Id))
	if err != nil {
		if errors.Is(err, errConnectionAdminRequired) {
			return gen.ListConsumerConnections403ApplicationProblemPlusJSONResponse(newProblem(403, "forbidden", "Forbidden", "administrator access is required to list connections")), nil
		}
		if errors.Is(err, store.ErrNotFound) {
			return gen.ListConsumerConnections404ApplicationProblemPlusJSONResponse(newProblem(404, "", "Not Found", "consumer not found")), nil
		}
		status, p := s.problemFor(err)
		if status == http.StatusInternalServerError {
			return nil, err
		}
		return gen.ListConsumerConnections400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	out := gen.ConsumerConnectionList{Items: make([]gen.ConsumerConnection, 0, len(rows))}
	for _, r := range rows {
		out.Items = append(out.Items, connectionAPI(r))
	}
	return gen.ListConsumerConnections200JSONResponse(out), nil
}

// RevokeConsumerConnection implements DELETE /api/v1/consumers/{id}/connections/{connection_id}.
func (s *Server) RevokeConsumerConnection(ctx context.Context, req gen.RevokeConsumerConnectionRequestObject) (gen.RevokeConsumerConnectionResponseObject, error) {
	principal, _ := principalFromCtx(ctx)
	err := s.revokeConsumerConnection(ctx, principal, uuid.UUID(req.Id), uuid.UUID(req.ConnectionId))
	if err != nil {
		if errors.Is(err, errConnectionAdminRequired) {
			return gen.RevokeConsumerConnection403ApplicationProblemPlusJSONResponse(newProblem(403, "forbidden", "Forbidden", "administrator access is required to revoke connections")), nil
		}
		if errors.Is(err, store.ErrNotFound) {
			return gen.RevokeConsumerConnection404ApplicationProblemPlusJSONResponse(newProblem(404, "", "Not Found", "connection not found")), nil
		}
		status, p := s.problemFor(err)
		if status == http.StatusInternalServerError {
			return nil, err
		}
		return gen.RevokeConsumerConnection400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	return gen.RevokeConsumerConnection204Response{}, nil
}

// PairReceiver implements POST /api/v1/receiver/pair. It is the only endpoint that returns the long-lived receiver
// token, and every rejection uses a fixed detail so codes and tokens never enter errors or logs.
func (s *Server) PairReceiver(ctx context.Context, req gen.PairReceiverRequestObject) (gen.PairReceiverResponseObject, error) {
	if req.Body == nil || strings.TrimSpace(req.Body.Code) == "" {
		return pairReceiverInvalid(), nil
	}
	token, tokenHash, err := auth.GenerateReceiverToken()
	if err != nil {
		return nil, err
	}
	row, err := s.store.RedeemConnection(ctx, auth.HashKey(strings.TrimSpace(req.Body.Code)), tokenHash)
	if err != nil {
		if errors.Is(err, store.ErrConnectionInvalid) {
			return pairReceiverInvalid(), nil
		}
		if errors.Is(err, store.ErrConsumerDisabled) {
			return gen.PairReceiver403ApplicationProblemPlusJSONResponse(newProblem(403, "forbidden", "Forbidden", "consumer is disabled")), nil
		}
		return nil, err
	}
	cc := noStoreValue
	return gen.PairReceiver200JSONResponse{
		Body: gen.ReceiverPairResponse{
			ConnectionId: uid(row.ID),
			ConsumerId:   uid(row.ConsumerID),
			Token:        token,
		},
		Headers: gen.PairReceiver200ResponseHeaders{CacheControl: &cc},
	}, nil
}

func pairReceiverInvalid() gen.PairReceiverResponseObject {
	return gen.PairReceiver400ApplicationProblemPlusJSONResponse{
		ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(newProblem(400, "invalid_code", "Bad Request", "pairing code is invalid or unavailable")),
	}
}

// connectionBodyGuardMiddleware rejects request bodies on POST /api/v1/consumers/{id}/connections, which has no body.
func connectionBodyGuardMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		p := c.Request.URL.Path
		if c.Request.Method != http.MethodPost || !strings.HasPrefix(p, "/api/v1/consumers/") || !strings.HasSuffix(p, "/connections") {
			c.Next()
			return
		}
		hasBody := c.Request.ContentLength > 0
		if c.Request.ContentLength < 0 && c.Request.Body != nil {
			raw, err := io.ReadAll(io.LimitReader(c.Request.Body, 1))
			hasBody = err == nil && len(raw) > 0
		}
		if hasBody {
			writeProblem(c, http.StatusBadRequest, "invalid_request", "Invalid Request", "request body is not allowed")
			c.Abort()
			return
		}
		c.Next()
	}
}
