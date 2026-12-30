package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

// GetEventRaw implements GET /api/v1/events/{id}/raw. It returns the exact stored GitHub body while it is unexpired,
// requires administrator access, and audits the access without ever logging the body.
func (s *Server) GetEventRaw(ctx context.Context, req gen.GetEventRawRequestObject) (gen.GetEventRawResponseObject, error) {
	principal, ok := principalFromCtx(ctx)
	if !ok || !isManagementAdmin(principal) {
		s.metrics.RecordRawAccessDenied()
		p := newProblem(403, "forbidden", "Forbidden", "administrator access is required to read raw event bodies")
		return gen.GetEventRaw403ApplicationProblemPlusJSONResponse(p), nil
	}
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "raw event body not found or expired")
		return gen.GetEventRaw404ApplicationProblemPlusJSONResponse(p), nil
	}
	body, err := s.store.GetGitHubRawEvent(ctx, id)
	if err != nil {
		if isNotFound(err) {
			s.metrics.RecordRawAccessNotFound()
			s.auditRawAccess(ctx, principal, id, http.StatusNotFound, "not_found")
			p := newProblem(404, "", "Not Found", "raw event body not found or expired")
			return gen.GetEventRaw404ApplicationProblemPlusJSONResponse(p), nil
		}
		return nil, err
	}
	s.metrics.RecordRawAccess()
	s.auditRawAccess(ctx, principal, id, http.StatusOK, "ok")
	cacheControl := "no-store"
	disposition := fmt.Sprintf("attachment; filename=\"event-%s.json\"", id.String())
	return rawDownloadResponse{GetEventRaw200ApplicationoctetStreamResponse: gen.GetEventRaw200ApplicationoctetStreamResponse{
		Body:          bytes.NewReader(body),
		Headers:       gen.GetEventRaw200ResponseHeaders{CacheControl: &cacheControl, ContentDisposition: &disposition},
		ContentLength: int64(len(body)),
	}}, nil
}

// rawDownloadResponse adds nosniff while reusing the generated binary response writer.
type rawDownloadResponse struct {
	gen.GetEventRaw200ApplicationoctetStreamResponse
}

func (r rawDownloadResponse) VisitGetEventRawResponse(w http.ResponseWriter) error {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	return r.GetEventRaw200ApplicationoctetStreamResponse.VisitGetEventRawResponse(w)
}

// isManagementAdmin allows only full administrator sessions or non-consumer management keys that carry every
// AdminManagementScopes entry. A consumer key (even with extra scopes) and a partial read-only key are denied.
func isManagementAdmin(p auth.Principal) bool {
	if p.ConsumerID != nil {
		return false
	}
	if p.AuthKind == "admin_user" {
		return p.SessionKind == "full" && p.UserID != nil
	}
	if p.AuthKind != "api_key" {
		return false
	}
	for _, scope := range auth.AdminManagementScopes {
		if !p.Has(scope) {
			return false
		}
	}
	return true
}

func (s *Server) auditRawAccess(ctx context.Context, principal auth.Principal, eventID uuid.UUID, status int, outcome string) {
	meta, _ := json.Marshal(map[string]string{"event_id": eventID.String(), "outcome": outcome})
	entry := store.AuditEntry{
		ActorKeyID:  principal.KeyID,
		ActorUserID: principal.UserID,
		ActorName:   principal.Name,
		Action:      "GET events/raw",
		Resource:    "events",
		ResourceID:  eventID.String(),
		RequestID:   requestIDFrom(ctx),
		Status:      status,
		Metadata:    meta,
	}
	if err := s.store.InsertAudit(ctx, entry); err != nil {
		s.logger().Warn("audit_raw_access_failed", zap.Error(err))
	}
}
