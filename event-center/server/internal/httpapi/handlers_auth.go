package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

var turnstileHTTPClient = &http.Client{Timeout: 10 * time.Second}

func (s *Server) verifyLoginTurnstile(ctx context.Context, token *string) *gen.Problem {
	if !s.cfg.TurnstileEnabled() {
		return nil
	}
	tok := ""
	if token != nil {
		tok = *token
	}
	err := auth.VerifyTurnstile(ctx, turnstileHTTPClient, s.cfg.TurnstileVerifyURL, s.cfg.TurnstileSecretKey, tok, requestMetaFrom(ctx).IP)
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, auth.ErrTurnstileRequired):
		p := newProblem(400, "turnstile_required", "Bad Request", "human verification token is required")
		return &p
	case errors.Is(err, auth.ErrTurnstileInvalid):
		s.logger().Warn("turnstile_rejected", zap.Error(err))
		p := newProblem(403, "turnstile_failed", "Forbidden", "human verification failed, please try again")
		return &p
	default:
		s.logger().Warn("turnstile_unavailable", zap.Error(err))
		p := newProblem(503, "turnstile_unavailable", "Service Unavailable", "human verification service is temporarily unavailable")
		return &p
	}
}

const (
	loginMaxFailures = 5
	loginLockWindow  = 15 * time.Minute
)

func (s *Server) sessionTTL() time.Duration {
	if s.cfg.SessionTTL > 0 {
		return s.cfg.SessionTTL
	}
	return 7 * 24 * time.Hour
}

func (s *Server) mfaPendingTTL() time.Duration {
	if s.cfg.MFAPendingTTL > 0 {
		return s.cfg.MFAPendingTTL
	}
	return 5 * time.Minute
}

func (s *Server) adminUserAPI(u store.AdminUserRow, passkeyCount, recoveryRemaining int) gen.AdminUser {
	return gen.AdminUser{
		Id:                     uid(u.ID),
		Username:               u.Username,
		Email:                  u.Email,
		Status:                 gen.AdminUserStatus(u.Status),
		TotpEnabled:            u.TOTPEnabledAt != nil,
		PasskeyCount:           passkeyCount,
		RecoveryCodesRemaining: recoveryRemaining,
		CreatedAt:              u.CreatedAt,
	}
}

func (s *Server) issueSessionCookie(ctx context.Context, userID store.AdminUserRow, kind string, ttl time.Duration, ip, userAgent string) (string, store.AdminSessionRow, error) {
	token, hash, err := auth.GenerateSessionToken()
	if err != nil {
		return "", store.AdminSessionRow{}, err
	}
	expiresAt := time.Now().UTC().Add(ttl)
	ses, err := s.store.CreateAdminSession(ctx, userID.ID, hash, kind, ip, userAgent, expiresAt)
	if err != nil {
		return "", store.AdminSessionRow{}, err
	}
	secure := strings.HasPrefix(strings.ToLower(strings.TrimSpace(s.cfg.PublicBaseURL)), "https://")
	return auth.BuildSessionCookie(token, ttl, secure).String(), ses, nil
}

// GetSetupStatus implements GET /api/v1/auth/setup/status.
func (s *Server) GetSetupStatus(ctx context.Context, _ gen.GetSetupStatusRequestObject) (gen.GetSetupStatusResponseObject, error) {
	needs, err := s.store.NeedsAdminSetup(ctx)
	if err != nil {
		return nil, err
	}
	resp := gen.GetSetupStatus200JSONResponse{
		NeedsSetup:       needs,
		TurnstileEnabled: s.cfg.TurnstileEnabled(),
	}
	if s.cfg.TurnstileEnabled() {
		sk := s.cfg.TurnstileSiteKey
		resp.TurnstileSiteKey = &sk
	}
	return resp, nil
}

// SetupAdmin implements POST /api/v1/auth/setup.
func (s *Server) SetupAdmin(ctx context.Context, req gen.SetupAdminRequestObject) (gen.SetupAdminResponseObject, error) {
	if req.Body == nil {
		p := newProblem(400, "bad_request", "Bad Request", "request body is required")
		return gen.SetupAdmin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	username, err := auth.ValidateUsername(req.Body.Username)
	if err != nil {
		p := newProblem(400, "bad_request", "Bad Request", err.Error())
		return gen.SetupAdmin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if err := auth.ValidatePassword(req.Body.Password); err != nil {
		p := newProblem(400, "bad_request", "Bad Request", err.Error())
		return gen.SetupAdmin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	hash, err := auth.HashPassword(req.Body.Password)
	if err != nil {
		return nil, err
	}
	var email *string
	if req.Body.Email != nil && strings.TrimSpace(*req.Body.Email) != "" {
		e := strings.TrimSpace(*req.Body.Email)
		email = &e
	}
	user, err := s.store.CreateInitialAdminUser(ctx, username, email, hash)
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			p := newProblem(409, "conflict", "Conflict", "admin setup is already completed")
			return gen.SetupAdmin409ApplicationProblemPlusJSONResponse(p), nil
		}
		return nil, err
	}
	meta := requestMetaFrom(ctx)
	cookieHeader, ses, err := s.issueSessionCookie(ctx, user, "full", s.sessionTTL(), meta.IP, meta.UserAgent)
	if err != nil {
		return nil, err
	}
	uAPI := s.adminUserAPI(user, 0, 0)
	_ = s.store.InsertAudit(ctx, store.AuditEntry{
		ActorName:  "admin:" + user.Username,
		Action:     "POST auth/setup",
		Resource:   "auth",
		ResourceID: user.ID.String(),
		RequestID:  requestIDFrom(ctx),
		Status:     201,
		Metadata:   []byte(`{}`),
	})
	return gen.SetupAdmin201JSONResponse{
		Body: gen.AuthSessionResponse{
			Authenticated: true,
			SessionKind:   gen.Full,
			User:          &uAPI,
			ExpiresAt:     &ses.ExpiresAt,
		},
		Headers: gen.SetupAdmin201ResponseHeaders{SetCookie: &cookieHeader},
	}, nil
}

func (s *Server) auditAdmin(ctx context.Context, user *store.AdminUserRow, action, resourceID string, status int) {
	entry := store.AuditEntry{
		ActorName:  "anonymous",
		Action:     action,
		Resource:   "auth",
		ResourceID: resourceID,
		RequestID:  requestIDFrom(ctx),
		Status:     status,
		Metadata:   []byte(`{}`),
	}
	if user != nil {
		id := user.ID
		entry.ActorUserID = &id
		entry.ActorName = "admin:" + user.Username
	}
	_ = s.store.InsertAudit(ctx, entry)
}

func (s *Server) cookieSecure() bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(s.cfg.PublicBaseURL)), "https://")
}

func (s *Server) buildUserSessionResponse(ctx context.Context, user store.AdminUserRow, kind string, expiresAt time.Time) (gen.AuthSessionResponse, error) {
	pkCount, rcCount, err := s.store.CountAdminAuthFactors(ctx, user.ID)
	if err != nil {
		return gen.AuthSessionResponse{}, err
	}
	uAPI := s.adminUserAPI(user, pkCount, rcCount)
	resp := gen.AuthSessionResponse{
		Authenticated: true,
		SessionKind:   gen.AuthSessionResponseSessionKind(kind),
		User:          &uAPI,
		ExpiresAt:     &expiresAt,
	}
	var methods []gen.AuthSessionResponseMfaMethods
	if user.TOTPEnabledAt != nil {
		methods = append(methods, gen.AuthSessionResponseMfaMethods("totp"))
	}
	if pkCount > 0 {
		methods = append(methods, gen.AuthSessionResponseMfaMethods("passkey"))
	}
	if rcCount > 0 {
		methods = append(methods, gen.AuthSessionResponseMfaMethods("recovery_code"))
	}
	if len(methods) > 0 {
		resp.MfaMethods = &methods
	}
	return resp, nil
}

func (s *Server) completeAdminLogin(ctx context.Context, user store.AdminUserRow) (string, gen.AuthSessionResponse, error) {
	_ = s.store.ResetAdminLoginFailures(ctx, user.ID)
	meta := requestMetaFrom(ctx)
	pkCount, rcCount, err := s.store.CountAdminAuthFactors(ctx, user.ID)
	if err != nil {
		return "", gen.AuthSessionResponse{}, err
	}
	kind := "full"
	ttl := s.sessionTTL()
	if user.TOTPEnabledAt != nil || pkCount > 0 {
		kind = "mfa_pending"
		ttl = s.mfaPendingTTL()
	}
	cookieHeader, ses, err := s.issueSessionCookie(ctx, user, kind, ttl, meta.IP, meta.UserAgent)
	if err != nil {
		return "", gen.AuthSessionResponse{}, err
	}
	uAPI := s.adminUserAPI(user, pkCount, rcCount)
	out := gen.AuthSessionResponse{
		Authenticated: true,
		SessionKind:   gen.AuthSessionResponseSessionKind(kind),
		User:          &uAPI,
		ExpiresAt:     &ses.ExpiresAt,
	}
	if kind == "mfa_pending" {
		var methods []gen.AuthSessionResponseMfaMethods
		if user.TOTPEnabledAt != nil {
			methods = append(methods, gen.AuthSessionResponseMfaMethods("totp"))
		}
		if pkCount > 0 {
			methods = append(methods, gen.AuthSessionResponseMfaMethods("passkey"))
		}
		if rcCount > 0 {
			methods = append(methods, gen.AuthSessionResponseMfaMethods("recovery_code"))
		}
		out.MfaMethods = &methods
	}
	return cookieHeader, out, nil
}

// LoginAdmin implements POST /api/v1/auth/login.
func (s *Server) LoginAdmin(ctx context.Context, req gen.LoginAdminRequestObject) (gen.LoginAdminResponseObject, error) {
	if req.Body == nil || strings.TrimSpace(req.Body.Username) == "" || req.Body.Password == "" {
		p := newProblem(400, "bad_request", "Bad Request", "username and password are required")
		return gen.LoginAdmin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if tp := s.verifyLoginTurnstile(ctx, req.Body.TurnstileToken); tp != nil {
		s.auditAdmin(ctx, nil, "POST auth/login", "", tp.Status)
		switch tp.Status {
		case http.StatusBadRequest:
			return gen.LoginAdmin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(*tp)}, nil
		case http.StatusForbidden:
			return gen.LoginAdmin403ApplicationProblemPlusJSONResponse(*tp), nil
		default:
			return gen.LoginAdmin503ApplicationProblemPlusJSONResponse(*tp), nil
		}
	}
	user, err := s.store.GetAdminUserByUsername(ctx, strings.TrimSpace(req.Body.Username))
	if err != nil {
		// Burn comparable time with a dummy verify? Return uniform 401 without disclosing user existence.
		s.auditAdmin(ctx, nil, "POST auth/login", "", 401)
		p := newProblem(401, "unauthorized", "Unauthorized", "invalid username or password")
		return gen.LoginAdmin401ApplicationProblemPlusJSONResponse(p), nil
	}
	if user.Status != "active" {
		s.auditAdmin(ctx, &user, "POST auth/login", user.ID.String(), 401)
		p := newProblem(401, "unauthorized", "Unauthorized", "invalid username or password")
		return gen.LoginAdmin401ApplicationProblemPlusJSONResponse(p), nil
	}
	if user.LockedUntil != nil && user.LockedUntil.After(time.Now()) {
		waitSec := int(time.Until(*user.LockedUntil).Seconds()) + 1
		if waitSec < 1 {
			waitSec = 1
		}
		retryAfter := strconv.Itoa(waitSec)
		s.auditAdmin(ctx, &user, "POST auth/login", user.ID.String(), 429)
		return gen.LoginAdmin429ApplicationProblemPlusJSONResponse{
			Body:    newProblem(429, "account_locked", "Too Many Requests", "account temporarily locked due to repeated failed attempts"),
			Headers: gen.LoginAdmin429ResponseHeaders{RetryAfter: &retryAfter},
		}, nil
	}
	if !auth.VerifyPassword(req.Body.Password, user.PasswordHash) {
		_, lockedUntil, _ := s.store.RecordFailedAdminLogin(ctx, user.ID, loginMaxFailures, loginLockWindow)
		if lockedUntil != nil && lockedUntil.After(time.Now()) {
			retryAfter := strconv.Itoa(int(time.Until(*lockedUntil).Seconds()) + 1)
			s.auditAdmin(ctx, &user, "POST auth/login", user.ID.String(), 429)
			return gen.LoginAdmin429ApplicationProblemPlusJSONResponse{
				Body:    newProblem(429, "account_locked", "Too Many Requests", "account temporarily locked due to repeated failed attempts"),
				Headers: gen.LoginAdmin429ResponseHeaders{RetryAfter: &retryAfter},
			}, nil
		}
		s.auditAdmin(ctx, &user, "POST auth/login", user.ID.String(), 401)
		p := newProblem(401, "unauthorized", "Unauthorized", "invalid username or password")
		return gen.LoginAdmin401ApplicationProblemPlusJSONResponse(p), nil
	}
	cookieHeader, body, err := s.completeAdminLogin(ctx, user)
	if err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &user, "POST auth/login", user.ID.String(), 200)
	return gen.LoginAdmin200JSONResponse{
		Body:    body,
		Headers: gen.LoginAdmin200ResponseHeaders{SetCookie: &cookieHeader},
	}, nil
}

// GetAuthMe implements GET /api/v1/auth/me.
func (s *Server) GetAuthMe(ctx context.Context, _ gen.GetAuthMeRequestObject) (gen.GetAuthMeResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil {
		pr := newProblem(401, "unauthorized", "Unauthorized", "admin session required")
		return gen.GetAuthMe401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil {
		pr := newProblem(401, "unauthorized", "Unauthorized", "admin session required")
		return gen.GetAuthMe401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	exp := time.Now().UTC().Add(s.sessionTTL())
	if sessions, err := s.store.ListAdminSessions(ctx, user.ID); err == nil {
		for _, ses := range sessions {
			if ses.ID == *p.SessionID {
				exp = ses.ExpiresAt
				break
			}
		}
	}
	body, err := s.buildUserSessionResponse(ctx, user, p.SessionKind, exp)
	if err != nil {
		return nil, err
	}
	return gen.GetAuthMe200JSONResponse(body), nil
}

// LogoutAdmin implements POST /api/v1/auth/logout.
func (s *Server) LogoutAdmin(ctx context.Context, _ gen.LogoutAdminRequestObject) (gen.LogoutAdminResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil {
		pr := newProblem(401, "unauthorized", "Unauthorized", "admin session required")
		return gen.LogoutAdmin401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	_ = s.store.RevokeAdminSession(ctx, *p.UserID, *p.SessionID)
	if u, err := s.store.GetAdminUserByID(ctx, *p.UserID); err == nil {
		s.auditAdmin(ctx, &u, "POST auth/logout", p.SessionID.String(), 204)
	}
	clear := auth.ClearSessionCookie(s.cookieSecure()).String()
	return gen.LogoutAdmin204Response{Headers: gen.LogoutAdmin204ResponseHeaders{SetCookie: &clear}}, nil
}

// ListAdminSessions implements GET /api/v1/auth/sessions.
func (s *Server) ListAdminSessions(ctx context.Context, _ gen.ListAdminSessionsRequestObject) (gen.ListAdminSessionsResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil {
		pr := newProblem(401, "unauthorized", "Unauthorized", "admin session required")
		return gen.ListAdminSessions401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	rows, err := s.store.ListAdminSessions(ctx, *p.UserID)
	if err != nil {
		return nil, err
	}
	items := make([]gen.AdminSession, 0, len(rows))
	for _, r := range rows {
		items = append(items, gen.AdminSession{
			Id:         uid(r.ID),
			Ip:         r.IP,
			UserAgent:  r.UserAgent,
			Current:    r.ID == *p.SessionID,
			CreatedAt:  r.CreatedAt,
			LastSeenAt: r.LastSeenAt,
			ExpiresAt:  r.ExpiresAt,
		})
	}
	return gen.ListAdminSessions200JSONResponse{Items: items}, nil
}

// RevokeOtherAdminSessions implements POST /api/v1/auth/sessions/revoke-others.
func (s *Server) RevokeOtherAdminSessions(ctx context.Context, _ gen.RevokeOtherAdminSessionsRequestObject) (gen.RevokeOtherAdminSessionsResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil {
		pr := newProblem(401, "unauthorized", "Unauthorized", "admin session required")
		return gen.RevokeOtherAdminSessions401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	_, err := s.store.RevokeOtherAdminSessions(ctx, *p.UserID, *p.SessionID)
	if err != nil {
		return nil, err
	}
	if u, err := s.store.GetAdminUserByID(ctx, *p.UserID); err == nil {
		s.auditAdmin(ctx, &u, "POST auth/sessions/revoke-others", u.ID.String(), 204)
	}
	return gen.RevokeOtherAdminSessions204Response{}, nil
}

// RevokeAdminSession implements DELETE /api/v1/auth/sessions/{id}.
func (s *Server) RevokeAdminSession(ctx context.Context, req gen.RevokeAdminSessionRequestObject) (gen.RevokeAdminSessionResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil {
		pr := newProblem(404, "not_found", "Not Found", "session not found")
		return gen.RevokeAdminSession404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	id, err := pathID(req.Id)
	if err != nil {
		pr := newProblem(404, "not_found", "Not Found", "session not found")
		return gen.RevokeAdminSession404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	if err := s.store.RevokeAdminSession(ctx, *p.UserID, id); err != nil {
		if isNotFound(err) {
			pr := newProblem(404, "not_found", "Not Found", "session not found")
			return gen.RevokeAdminSession404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
		}
		return nil, err
	}
	if u, err := s.store.GetAdminUserByID(ctx, *p.UserID); err == nil {
		s.auditAdmin(ctx, &u, "DELETE auth/sessions", id.String(), 204)
	}
	return gen.RevokeAdminSession204Response{}, nil
}

// ChangeAdminPassword implements POST /api/v1/auth/password.
func (s *Server) ChangeAdminPassword(ctx context.Context, req gen.ChangeAdminPasswordRequestObject) (gen.ChangeAdminPasswordResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil || req.Body == nil {
		pr := newProblem(401, "unauthorized", "Unauthorized", "admin session required")
		return gen.ChangeAdminPassword401ApplicationProblemPlusJSONResponse(pr), nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil {
		pr := newProblem(401, "unauthorized", "Unauthorized", "admin user not found")
		return gen.ChangeAdminPassword401ApplicationProblemPlusJSONResponse(pr), nil
	}
	if !auth.VerifyPassword(req.Body.CurrentPassword, user.PasswordHash) {
		s.auditAdmin(ctx, &user, "POST auth/password", user.ID.String(), 401)
		pr := newProblem(401, "unauthorized", "Unauthorized", "current password is incorrect")
		return gen.ChangeAdminPassword401ApplicationProblemPlusJSONResponse(pr), nil
	}
	if err := auth.ValidatePassword(req.Body.NewPassword); err != nil {
		pr := newProblem(400, "bad_request", "Bad Request", err.Error())
		return gen.ChangeAdminPassword400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(pr)}, nil
	}
	hash, err := auth.HashPassword(req.Body.NewPassword)
	if err != nil {
		return nil, err
	}
	if err := s.store.UpdateAdminPassword(ctx, user.ID, *p.SessionID, hash); err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &user, "POST auth/password", user.ID.String(), 200)
	body, err := s.buildUserSessionResponse(ctx, user, "full", time.Now().UTC().Add(s.sessionTTL()))
	if err != nil {
		return nil, err
	}
	return gen.ChangeAdminPassword200JSONResponse(body), nil
}

func (s *Server) rotatePendingToFull(ctx context.Context, p auth.Principal, user store.AdminUserRow) (string, gen.AuthSessionResponse, error) {
	token, hash, err := auth.GenerateSessionToken()
	if err != nil {
		return "", gen.AuthSessionResponse{}, err
	}
	meta := requestMetaFrom(ctx)
	expiresAt := time.Now().UTC().Add(s.sessionTTL())
	ses, err := s.store.PromoteSession(ctx, user.ID, *p.SessionID, hash, meta.IP, meta.UserAgent, expiresAt)
	if err != nil {
		return "", gen.AuthSessionResponse{}, err
	}
	body, err := s.buildUserSessionResponse(ctx, user, "full", ses.ExpiresAt)
	if err != nil {
		return "", gen.AuthSessionResponse{}, err
	}
	return auth.BuildSessionCookie(token, s.sessionTTL(), s.cookieSecure()).String(), body, nil
}

func prob(status int, typ, title, detail string) gen.ProblemApplicationProblemPlusJSONResponse {
	return gen.ProblemApplicationProblemPlusJSONResponse(newProblem(status, typ, title, detail))
}

// BeginTotpEnrollment implements POST /api/v1/auth/mfa/totp/begin.
func (s *Server) BeginTotpEnrollment(ctx context.Context, _ gen.BeginTotpEnrollmentRequestObject) (gen.BeginTotpEnrollmentResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" {
		return gen.BeginTotpEnrollment401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(newProblem(401, "unauthorized", "Unauthorized", "admin session required"))}, nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil {
		return gen.BeginTotpEnrollment401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(newProblem(401, "unauthorized", "Unauthorized", "admin user not found"))}, nil
	}
	secret, uri, err := auth.GenerateTOTPSecret(s.cfg.WebAuthnRPDisplayName, user.Username)
	if err != nil {
		return nil, err
	}
	ct, err := auth.EncryptSecret(s.cfg.MasterKey, secret)
	if err != nil {
		return nil, err
	}
	if err := s.store.SavePendingTOTPSecret(ctx, user.ID, ct); err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &user, "POST auth/mfa/totp/begin", user.ID.String(), 200)
	return gen.BeginTotpEnrollment200JSONResponse{Secret: secret, OtpauthUri: uri}, nil
}

// ConfirmTotpEnrollment implements POST /api/v1/auth/mfa/totp/confirm.
func (s *Server) ConfirmTotpEnrollment(ctx context.Context, req gen.ConfirmTotpEnrollmentRequestObject) (gen.ConfirmTotpEnrollmentResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" || req.Body == nil {
		return gen.ConfirmTotpEnrollment401ApplicationProblemPlusJSONResponse(newProblem(401, "unauthorized", "Unauthorized", "admin session required")), nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil || user.TOTPSecretCiphertext == nil {
		return gen.ConfirmTotpEnrollment400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "TOTP enrollment has not been started")}, nil
	}
	secret, err := auth.DecryptSecret(s.cfg.MasterKey, *user.TOTPSecretCiphertext)
	if err != nil {
		return nil, err
	}
	step, valid := auth.ValidateTOTPStep(secret, req.Body.Code, time.Now().UTC())
	if !valid {
		return gen.ConfirmTotpEnrollment401ApplicationProblemPlusJSONResponse(newProblem(401, "invalid_totp", "Unauthorized", "invalid authenticator code")), nil
	}
	plain, hashes, err := auth.GenerateRecoveryCodes(auth.RecoveryCodeCount)
	if err != nil {
		return nil, err
	}
	if err := s.store.EnableAdminTOTP(ctx, user.ID, step, hashes); err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &user, "POST auth/mfa/totp/confirm", user.ID.String(), 200)
	return gen.ConfirmTotpEnrollment200JSONResponse{RecoveryCodes: plain}, nil
}

// VerifyTotpMfa implements POST /api/v1/auth/mfa/totp/verify.
func (s *Server) VerifyTotpMfa(ctx context.Context, req gen.VerifyTotpMfaRequestObject) (gen.VerifyTotpMfaResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil || p.SessionKind != "mfa_pending" || req.Body == nil {
		return gen.VerifyTotpMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "pending MFA session required")}, nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil || user.TOTPEnabledAt == nil || user.TOTPSecretCiphertext == nil {
		return gen.VerifyTotpMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "TOTP is not enabled")}, nil
	}
	secret, err := auth.DecryptSecret(s.cfg.MasterKey, *user.TOTPSecretCiphertext)
	if err != nil {
		return nil, err
	}
	step, valid := auth.ValidateTOTPStep(secret, req.Body.Code, time.Now().UTC())
	if !valid {
		s.auditAdmin(ctx, &user, "POST auth/mfa/totp/verify", user.ID.String(), 401)
		return gen.VerifyTotpMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "invalid_totp", "Unauthorized", "invalid authenticator code")}, nil
	}
	fresh, err := s.store.ConsumeTOTPStep(ctx, user.ID, step)
	if err != nil {
		return nil, err
	}
	if !fresh {
		s.auditAdmin(ctx, &user, "POST auth/mfa/totp/verify", user.ID.String(), 401)
		return gen.VerifyTotpMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "replayed_totp", "Unauthorized", "authenticator code was already used")}, nil
	}
	cookieHeader, body, err := s.rotatePendingToFull(ctx, p, user)
	if err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &user, "POST auth/mfa/totp/verify", user.ID.String(), 200)
	return gen.VerifyTotpMfa200JSONResponse{Body: body, Headers: gen.VerifyTotpMfa200ResponseHeaders{SetCookie: &cookieHeader}}, nil
}

// DisableTotpMfa implements POST /api/v1/auth/mfa/totp/disable.
func (s *Server) DisableTotpMfa(ctx context.Context, req gen.DisableTotpMfaRequestObject) (gen.DisableTotpMfaResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" || req.Body == nil {
		return gen.DisableTotpMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "admin session required")}, nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil || !auth.VerifyPassword(req.Body.CurrentPassword, user.PasswordHash) {
		return gen.DisableTotpMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "current password is incorrect")}, nil
	}
	if err := s.store.DisableAdminTOTP(ctx, user.ID); err != nil {
		return nil, err
	}
	user.TOTPEnabledAt = nil
	user.TOTPSecretCiphertext = nil
	s.auditAdmin(ctx, &user, "POST auth/mfa/totp/disable", user.ID.String(), 200)
	body, err := s.buildUserSessionResponse(ctx, user, "full", time.Now().UTC().Add(s.sessionTTL()))
	if err != nil {
		return nil, err
	}
	return gen.DisableTotpMfa200JSONResponse(body), nil
}

// VerifyRecoveryCodeMfa implements POST /api/v1/auth/mfa/recovery/verify.
func (s *Server) VerifyRecoveryCodeMfa(ctx context.Context, req gen.VerifyRecoveryCodeMfaRequestObject) (gen.VerifyRecoveryCodeMfaResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil || p.SessionKind != "mfa_pending" || req.Body == nil {
		return gen.VerifyRecoveryCodeMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "pending MFA session required")}, nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil {
		return gen.VerifyRecoveryCodeMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "admin user not found")}, nil
	}
	used, err := s.store.ConsumeRecoveryCode(ctx, user.ID, auth.NormalizeAndHashRecoveryCode(req.Body.Code))
	if err != nil {
		return nil, err
	}
	if !used {
		s.auditAdmin(ctx, &user, "POST auth/mfa/recovery/verify", user.ID.String(), 401)
		return gen.VerifyRecoveryCodeMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "invalid_recovery_code", "Unauthorized", "invalid or already used recovery code")}, nil
	}
	cookieHeader, body, err := s.rotatePendingToFull(ctx, p, user)
	if err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &user, "POST auth/mfa/recovery/verify", user.ID.String(), 200)
	return gen.VerifyRecoveryCodeMfa200JSONResponse{Body: body, Headers: gen.VerifyRecoveryCodeMfa200ResponseHeaders{SetCookie: &cookieHeader}}, nil
}

// RegenerateRecoveryCodes implements POST /api/v1/auth/mfa/recovery/regenerate.
func (s *Server) RegenerateRecoveryCodes(ctx context.Context, req gen.RegenerateRecoveryCodesRequestObject) (gen.RegenerateRecoveryCodesResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" || req.Body == nil {
		return gen.RegenerateRecoveryCodes401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "admin session required")}, nil
	}
	user, err := s.store.GetAdminUserByID(ctx, *p.UserID)
	if err != nil || !auth.VerifyPassword(req.Body.CurrentPassword, user.PasswordHash) {
		return gen.RegenerateRecoveryCodes401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "current password is incorrect")}, nil
	}
	plain, hashes, err := auth.GenerateRecoveryCodes(auth.RecoveryCodeCount)
	if err != nil {
		return nil, err
	}
	if err := s.store.ReplaceRecoveryCodes(ctx, user.ID, hashes); err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &user, "POST auth/mfa/recovery/regenerate", user.ID.String(), 200)
	return gen.RegenerateRecoveryCodes200JSONResponse{RecoveryCodes: plain}, nil
}

// ---- Passkey (WebAuthn) ----

func passkeyAPI(r store.PasskeyRow) gen.Passkey {
	be, bs := r.BackupEligible, r.BackupState
	return gen.Passkey{
		Id:             uid(r.ID),
		Name:           r.Name,
		Transports:     append([]string(nil), r.Transports...),
		SignCount:      int(r.SignCount),
		BackupEligible: &be,
		BackupState:    &bs,
		CreatedAt:      r.CreatedAt,
		LastUsedAt:     r.LastUsedAt,
	}
}

func (s *Server) loadWebAuthnUser(ctx context.Context, userID uuid.UUID) (auth.WebAuthnUser, error) {
	u, err := s.store.GetAdminUserByID(ctx, userID)
	if err != nil {
		return auth.WebAuthnUser{}, err
	}
	rows, err := s.store.ListPasskeysByUser(ctx, userID)
	if err != nil {
		return auth.WebAuthnUser{}, err
	}
	creds := make([]webauthn.Credential, 0, len(rows))
	for _, r := range rows {
		creds = append(creds, auth.RowToWebAuthnCredential(r))
	}
	return auth.WebAuthnUser{User: u, Credentials: creds}, nil
}

func toJSONObject(v any) (gen.JsonObject, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var out gen.JsonObject
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListPasskeys implements GET /api/v1/auth/passkeys.
func (s *Server) ListPasskeys(ctx context.Context, _ gen.ListPasskeysRequestObject) (gen.ListPasskeysResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" {
		return gen.ListPasskeys401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "admin session required")}, nil
	}
	rows, err := s.store.ListPasskeysByUser(ctx, *p.UserID)
	if err != nil {
		return nil, err
	}
	items := make([]gen.Passkey, 0, len(rows))
	for _, r := range rows {
		items = append(items, passkeyAPI(r))
	}
	return gen.ListPasskeys200JSONResponse{Items: items}, nil
}

// DeletePasskey implements DELETE /api/v1/auth/passkeys/{id}.
func (s *Server) DeletePasskey(ctx context.Context, req gen.DeletePasskeyRequestObject) (gen.DeletePasskeyResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" {
		return gen.DeletePasskey404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(404, "not_found", "Not Found", "passkey not found")}, nil
	}
	id, err := pathID(req.Id)
	if err != nil {
		return gen.DeletePasskey404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(404, "not_found", "Not Found", "passkey not found")}, nil
	}
	if err := s.store.DeletePasskey(ctx, *p.UserID, id); err != nil {
		if isNotFound(err) {
			return gen.DeletePasskey404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(404, "not_found", "Not Found", "passkey not found")}, nil
		}
		return nil, err
	}
	if u, err := s.store.GetAdminUserByID(ctx, *p.UserID); err == nil {
		s.auditAdmin(ctx, &u, "DELETE auth/passkeys", id.String(), 204)
	}
	return gen.DeletePasskey204Response{}, nil
}

// BeginPasskeyRegistration implements POST /api/v1/auth/passkeys/register/begin.
func (s *Server) BeginPasskeyRegistration(ctx context.Context, _ gen.BeginPasskeyRegistrationRequestObject) (gen.BeginPasskeyRegistrationResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" {
		return gen.BeginPasskeyRegistration401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "admin session required")}, nil
	}
	wa, err := auth.NewWebAuthn(s.cfg)
	if err != nil {
		return nil, err
	}
	wu, err := s.loadWebAuthnUser(ctx, *p.UserID)
	if err != nil {
		return nil, err
	}
	excludes := make([]protocol.CredentialDescriptor, 0, len(wu.Credentials))
	for _, c := range wu.Credentials {
		excludes = append(excludes, c.Descriptor())
	}
	opts, sessionData, err := wa.BeginRegistration(wu,
		webauthn.WithExclusions(excludes),
		webauthn.WithResidentKeyRequirement(protocol.ResidentKeyRequirementPreferred),
	)
	if err != nil {
		return nil, err
	}
	sdBytes, err := json.Marshal(sessionData)
	if err != nil {
		return nil, err
	}
	uidVal := *p.UserID
	chalID, err := s.store.SaveWebAuthnChallenge(ctx, &uidVal, "register", sdBytes, s.mfaPendingTTL())
	if err != nil {
		return nil, err
	}
	obj, err := toJSONObject(opts)
	if err != nil {
		return nil, err
	}
	return gen.BeginPasskeyRegistration200JSONResponse{ChallengeId: uid(chalID), Options: obj}, nil
}

// FinishPasskeyRegistration implements POST /api/v1/auth/passkeys/register/finish.
func (s *Server) FinishPasskeyRegistration(ctx context.Context, req gen.FinishPasskeyRegistrationRequestObject) (gen.FinishPasskeyRegistrationResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "full" || req.Body == nil {
		return gen.FinishPasskeyRegistration401ApplicationProblemPlusJSONResponse(newProblem(401, "unauthorized", "Unauthorized", "admin session required")), nil
	}
	chal, err := s.store.ConsumeWebAuthnChallenge(ctx, uuid.UUID(req.Body.ChallengeId), "register")
	if err != nil || chal.UserID == nil || *chal.UserID != *p.UserID {
		return gen.FinishPasskeyRegistration401ApplicationProblemPlusJSONResponse(newProblem(401, "invalid_challenge", "Unauthorized", "challenge is invalid, expired, or already used")), nil
	}
	var sessionData webauthn.SessionData
	if err := json.Unmarshal(chal.SessionData, &sessionData); err != nil {
		return gen.FinishPasskeyRegistration400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "corrupt challenge state")}, nil
	}
	credRaw, err := json.Marshal(req.Body.Credential)
	if err != nil {
		return gen.FinishPasskeyRegistration400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "invalid credential payload")}, nil
	}
	parsed, err := protocol.ParseCredentialCreationResponseBytes(credRaw)
	if err != nil {
		return gen.FinishPasskeyRegistration400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", err.Error())}, nil
	}
	wa, err := auth.NewWebAuthn(s.cfg)
	if err != nil {
		return nil, err
	}
	wu, err := s.loadWebAuthnUser(ctx, *p.UserID)
	if err != nil {
		return nil, err
	}
	cred, err := wa.CreateCredential(wu, sessionData, parsed)
	if err != nil {
		return gen.FinishPasskeyRegistration400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "webauthn_failed", "Bad Request", err.Error())}, nil
	}
	name := "Passkey"
	if req.Body.Name != nil && strings.TrimSpace(*req.Body.Name) != "" {
		name = strings.TrimSpace(*req.Body.Name)
	}
	row, err := s.store.CreatePasskey(ctx, auth.WebAuthnCredentialToRow(*p.UserID, name, cred))
	if err != nil {
		return gen.FinishPasskeyRegistration400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "conflict", "Bad Request", err.Error())}, nil
	}
	s.auditAdmin(ctx, &wu.User, "POST auth/passkeys/register", row.ID.String(), 201)
	return gen.FinishPasskeyRegistration201JSONResponse(passkeyAPI(row)), nil
}

// BeginPasskeyMfa implements POST /api/v1/auth/mfa/passkey/begin.
func (s *Server) BeginPasskeyMfa(ctx context.Context, _ gen.BeginPasskeyMfaRequestObject) (gen.BeginPasskeyMfaResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionKind != "mfa_pending" {
		return gen.BeginPasskeyMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "pending MFA session required")}, nil
	}
	wa, err := auth.NewWebAuthn(s.cfg)
	if err != nil {
		return nil, err
	}
	wu, err := s.loadWebAuthnUser(ctx, *p.UserID)
	if err != nil || len(wu.Credentials) == 0 {
		return gen.BeginPasskeyMfa401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(401, "unauthorized", "Unauthorized", "no passkeys registered")}, nil
	}
	opts, sessionData, err := wa.BeginLogin(wu)
	if err != nil {
		return nil, err
	}
	sdBytes, err := json.Marshal(sessionData)
	if err != nil {
		return nil, err
	}
	uidVal := *p.UserID
	chalID, err := s.store.SaveWebAuthnChallenge(ctx, &uidVal, "mfa", sdBytes, s.mfaPendingTTL())
	if err != nil {
		return nil, err
	}
	obj, err := toJSONObject(opts)
	if err != nil {
		return nil, err
	}
	return gen.BeginPasskeyMfa200JSONResponse{ChallengeId: uid(chalID), Options: obj}, nil
}

// FinishPasskeyMfa implements POST /api/v1/auth/mfa/passkey/finish.
func (s *Server) FinishPasskeyMfa(ctx context.Context, req gen.FinishPasskeyMfaRequestObject) (gen.FinishPasskeyMfaResponseObject, error) {
	p, ok := principalFromCtx(ctx)
	if !ok || p.AuthKind != "admin_user" || p.UserID == nil || p.SessionID == nil || p.SessionKind != "mfa_pending" || req.Body == nil {
		return gen.FinishPasskeyMfa401ApplicationProblemPlusJSONResponse(newProblem(401, "unauthorized", "Unauthorized", "pending MFA session required")), nil
	}
	chal, err := s.store.ConsumeWebAuthnChallenge(ctx, uuid.UUID(req.Body.ChallengeId), "mfa")
	if err != nil || chal.UserID == nil || *chal.UserID != *p.UserID {
		return gen.FinishPasskeyMfa401ApplicationProblemPlusJSONResponse(newProblem(401, "invalid_challenge", "Unauthorized", "challenge is invalid, expired, or already used")), nil
	}
	var sessionData webauthn.SessionData
	if err := json.Unmarshal(chal.SessionData, &sessionData); err != nil {
		return gen.FinishPasskeyMfa400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "corrupt challenge state")}, nil
	}
	credRaw, err := json.Marshal(req.Body.Credential)
	if err != nil {
		return gen.FinishPasskeyMfa400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "invalid credential payload")}, nil
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(credRaw)
	if err != nil {
		return gen.FinishPasskeyMfa400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", err.Error())}, nil
	}
	wa, err := auth.NewWebAuthn(s.cfg)
	if err != nil {
		return nil, err
	}
	wu, err := s.loadWebAuthnUser(ctx, *p.UserID)
	if err != nil {
		return nil, err
	}
	cred, err := wa.ValidateLogin(wu, sessionData, parsed)
	if err != nil {
		s.auditAdmin(ctx, &wu.User, "POST auth/mfa/passkey/finish", wu.User.ID.String(), 401)
		return gen.FinishPasskeyMfa401ApplicationProblemPlusJSONResponse(newProblem(401, "webauthn_failed", "Unauthorized", err.Error())), nil
	}
	_ = s.store.UpdatePasskeyUsage(ctx, cred.ID, int64(cred.Authenticator.SignCount), cred.Flags.BackupState)
	cookieHeader, body, err := s.rotatePendingToFull(ctx, p, wu.User)
	if err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &wu.User, "POST auth/mfa/passkey/finish", wu.User.ID.String(), 200)
	return gen.FinishPasskeyMfa200JSONResponse{Body: body, Headers: gen.FinishPasskeyMfa200ResponseHeaders{SetCookie: &cookieHeader}}, nil
}

// BeginPasskeyLogin implements POST /api/v1/auth/passkey/login/begin.
func (s *Server) BeginPasskeyLogin(ctx context.Context, req gen.BeginPasskeyLoginRequestObject) (gen.BeginPasskeyLoginResponseObject, error) {
	var tok *string
	if req.Body != nil {
		tok = req.Body.TurnstileToken
	}
	if tp := s.verifyLoginTurnstile(ctx, tok); tp != nil {
		s.auditAdmin(ctx, nil, "POST auth/passkey/login/begin", "", tp.Status)
		switch tp.Status {
		case http.StatusBadRequest:
			return gen.BeginPasskeyLogin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(*tp)}, nil
		case http.StatusForbidden:
			return gen.BeginPasskeyLogin403ApplicationProblemPlusJSONResponse(*tp), nil
		default:
			return gen.BeginPasskeyLogin503ApplicationProblemPlusJSONResponse(*tp), nil
		}
	}
	wa, err := auth.NewWebAuthn(s.cfg)
	if err != nil {
		return gen.BeginPasskeyLogin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "webauthn_config", "Bad Request", err.Error())}, nil
	}
	opts, sessionData, err := wa.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationPreferred))
	if err != nil {
		return nil, err
	}
	sdBytes, err := json.Marshal(sessionData)
	if err != nil {
		return nil, err
	}
	chalID, err := s.store.SaveWebAuthnChallenge(ctx, nil, "login", sdBytes, s.mfaPendingTTL())
	if err != nil {
		return nil, err
	}
	obj, err := toJSONObject(opts)
	if err != nil {
		return nil, err
	}
	return gen.BeginPasskeyLogin200JSONResponse{ChallengeId: uid(chalID), Options: obj}, nil
}

// FinishPasskeyLogin implements POST /api/v1/auth/passkey/login/finish.
func (s *Server) FinishPasskeyLogin(ctx context.Context, req gen.FinishPasskeyLoginRequestObject) (gen.FinishPasskeyLoginResponseObject, error) {
	if req.Body == nil {
		return gen.FinishPasskeyLogin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "request body is required")}, nil
	}
	chal, err := s.store.ConsumeWebAuthnChallenge(ctx, uuid.UUID(req.Body.ChallengeId), "login")
	if err != nil {
		return gen.FinishPasskeyLogin401ApplicationProblemPlusJSONResponse(newProblem(401, "invalid_challenge", "Unauthorized", "challenge is invalid, expired, or already used")), nil
	}
	var sessionData webauthn.SessionData
	if err := json.Unmarshal(chal.SessionData, &sessionData); err != nil {
		return gen.FinishPasskeyLogin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "corrupt challenge state")}, nil
	}
	credRaw, err := json.Marshal(req.Body.Credential)
	if err != nil {
		return gen.FinishPasskeyLogin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "invalid credential payload")}, nil
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(credRaw)
	if err != nil {
		return gen.FinishPasskeyLogin400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", err.Error())}, nil
	}
	wa, err := auth.NewWebAuthn(s.cfg)
	if err != nil {
		return nil, err
	}
	var matchedUser store.AdminUserRow
	handler := func(rawID, userHandle []byte) (webauthn.User, error) {
		uidVal, err := auth.ParseWebAuthnUserID(userHandle)
		if err != nil {
			return nil, err
		}
		wu, err := s.loadWebAuthnUser(ctx, uidVal)
		if err != nil || wu.User.Status != "active" {
			return nil, errors.New("user not found")
		}
		matchedUser = wu.User
		return wu, nil
	}
	cred, err := wa.ValidateDiscoverableLogin(handler, sessionData, parsed)
	if err != nil {
		s.auditAdmin(ctx, nil, "POST auth/passkey/login", "", 401)
		return gen.FinishPasskeyLogin401ApplicationProblemPlusJSONResponse(newProblem(401, "webauthn_failed", "Unauthorized", err.Error())), nil
	}
	_ = s.store.UpdatePasskeyUsage(ctx, cred.ID, int64(cred.Authenticator.SignCount), cred.Flags.BackupState)
	_ = s.store.ResetAdminLoginFailures(ctx, matchedUser.ID)
	meta := requestMetaFrom(ctx)
	cookieHeader, ses, err := s.issueSessionCookie(ctx, matchedUser, "full", s.sessionTTL(), meta.IP, meta.UserAgent)
	if err != nil {
		return nil, err
	}
	body, err := s.buildUserSessionResponse(ctx, matchedUser, "full", ses.ExpiresAt)
	if err != nil {
		return nil, err
	}
	s.auditAdmin(ctx, &matchedUser, "POST auth/passkey/login", matchedUser.ID.String(), 200)
	return gen.FinishPasskeyLogin200JSONResponse{Body: body, Headers: gen.FinishPasskeyLogin200ResponseHeaders{SetCookie: &cookieHeader}}, nil
}
