package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// AdminUserRow is a stored Web Admin user account.
type AdminUserRow struct {
	ID                   uuid.UUID
	Username             string
	Email                *string
	PasswordHash         string
	Status               string
	TOTPSecretCiphertext *string
	TOTPEnabledAt        *time.Time
	TOTPLastUsedStep     *int64
	FailedLoginCount     int
	LockedUntil          *time.Time
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// AdminSessionRow is a stored Web Admin browser session (full or mfa_pending).
type AdminSessionRow struct {
	ID         uuid.UUID
	UserID     uuid.UUID
	TokenHash  string
	Kind       string
	IP         string
	UserAgent  string
	ExpiresAt  time.Time
	RevokedAt  *time.Time
	CreatedAt  time.Time
	LastSeenAt time.Time
}

func adminUserFromGen(u generated.AdminUser) AdminUserRow {
	var step *int64
	if u.TotpLastUsedStep.Valid {
		v := u.TotpLastUsedStep.Int64
		step = &v
	}
	return AdminUserRow{
		ID:                   u.ID,
		Username:             u.Username,
		Email:                u.Email,
		PasswordHash:         u.PasswordHash,
		Status:               u.Status,
		TOTPSecretCiphertext: u.TotpSecretCiphertext,
		TOTPEnabledAt:        u.TotpEnabledAt,
		TOTPLastUsedStep:     step,
		FailedLoginCount:     int(u.FailedLoginCount),
		LockedUntil:          u.LockedUntil,
		CreatedAt:            u.CreatedAt,
		UpdatedAt:            u.UpdatedAt,
	}
}

func adminSessionFromGen(s generated.AdminSession) AdminSessionRow {
	return AdminSessionRow{
		ID:         s.ID,
		UserID:     s.UserID,
		TokenHash:  s.TokenHash,
		Kind:       s.Kind,
		IP:         s.Ip,
		UserAgent:  s.UserAgent,
		ExpiresAt:  s.ExpiresAt,
		RevokedAt:  s.RevokedAt,
		CreatedAt:  s.CreatedAt,
		LastSeenAt: s.LastSeenAt,
	}
}

// NeedsAdminSetup reports whether zero admin users exist yet.
func (s *Store) NeedsAdminSetup(ctx context.Context) (bool, error) {
	n, err := s.queries.CountAdminUsers(ctx)
	if err != nil {
		return false, err
	}
	return n == 0, nil
}

// CreateInitialAdminUser atomically creates the first admin user and returns ErrConflict if any user already exists.
func (s *Store) CreateInitialAdminUser(ctx context.Context, username string, email *string, passwordHash string) (AdminUserRow, error) {
	var out AdminUserRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.LockAdminSetup(ctx); err != nil {
			return err
		}
		count, err := q.CountAdminUsers(ctx)
		if err != nil {
			return err
		}
		if count > 0 {
			return fmt.Errorf("%w: admin setup is already completed", ErrConflict)
		}
		row, err := q.InsertAdminUser(ctx, generated.InsertAdminUserParams{
			ID:           uuid.New(),
			Username:     username,
			Email:        email,
			PasswordHash: passwordHash,
		})
		if err != nil {
			return mapPgConflict(err, "admin user already exists")
		}
		out = adminUserFromGen(row)
		return nil
	})
	return out, err
}

// CreateAdminUser creates an admin user via CLI regardless of whether initial setup already ran.
func (s *Store) CreateAdminUser(ctx context.Context, username string, email *string, passwordHash string) (AdminUserRow, error) {
	row, err := s.queries.InsertAdminUser(ctx, generated.InsertAdminUserParams{
		ID:           uuid.New(),
		Username:     username,
		Email:        email,
		PasswordHash: passwordHash,
	})
	if err != nil {
		return AdminUserRow{}, mapPgConflict(err, "username already exists")
	}
	return adminUserFromGen(row), nil
}

// GetAdminUserByUsername looks up an admin user by username or email.
func (s *Store) GetAdminUserByUsername(ctx context.Context, username string) (AdminUserRow, error) {
	row, err := s.queries.GetAdminUserByUsername(ctx, username)
	if errors.Is(err, pgx.ErrNoRows) {
		return AdminUserRow{}, fmt.Errorf("%w: admin user", ErrNotFound)
	}
	if err != nil {
		return AdminUserRow{}, err
	}
	return adminUserFromGen(row), nil
}

// CreateAdminSession stores a new session row for an admin user.
func (s *Store) CreateAdminSession(ctx context.Context, userID uuid.UUID, tokenHash, kind, ip, userAgent string, expiresAt time.Time) (AdminSessionRow, error) {
	row, err := s.queries.InsertAdminSession(ctx, generated.InsertAdminSessionParams{
		ID:        uuid.New(),
		UserID:    userID,
		TokenHash: tokenHash,
		Kind:      kind,
		Ip:        ip,
		UserAgent: userAgent,
		ExpiresAt: expiresAt,
	})
	if err != nil {
		return AdminSessionRow{}, err
	}
	return adminSessionFromGen(row), nil
}

// ResetAdmin2FA clears TOTP, recovery codes, passkeys, and active sessions for username (host CLI escape hatch).
func (s *Store) ResetAdmin2FA(ctx context.Context, username string) (AdminUserRow, error) {
	var user AdminUserRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		u, err := q.GetAdminUserByUsername(ctx, username)
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%w: admin user", ErrNotFound)
		}
		if err != nil {
			return err
		}
		if err := q.ClearAdminTOTP(ctx, u.ID); err != nil {
			return err
		}
		if err := q.DeleteAllRecoveryCodes(ctx, u.ID); err != nil {
			return err
		}
		if err := q.DeleteAllPasskeys(ctx, u.ID); err != nil {
			return err
		}
		if err := q.RevokeAllAdminSessions(ctx, u.ID); err != nil {
			return err
		}
		user = adminUserFromGen(u)
		return nil
	})
	return user, err
}

// GetAdminUserByID fetches one admin user by primary key.
func (s *Store) GetAdminUserByID(ctx context.Context, id uuid.UUID) (AdminUserRow, error) {
	row, err := s.queries.GetAdminUserByID(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return AdminUserRow{}, fmt.Errorf("%w: admin user", ErrNotFound)
	}
	if err != nil {
		return AdminUserRow{}, err
	}
	return adminUserFromGen(row), nil
}

// FindActiveAdminSession returns the session and its user when tokenHash matches a non-revoked, unexpired, active-user
// session within idleTTL.
func (s *Store) FindActiveAdminSession(ctx context.Context, tokenHash string, idleTTL time.Duration) (AdminSessionRow, AdminUserRow, error) {
	sesRow, err := s.queries.GetActiveAdminSessionByHash(ctx, tokenHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return AdminSessionRow{}, AdminUserRow{}, fmt.Errorf("%w: session", ErrNotFound)
	}
	if err != nil {
		return AdminSessionRow{}, AdminUserRow{}, err
	}
	ses := adminSessionFromGen(sesRow)
	if idleTTL > 0 && ses.Kind == "full" && time.Since(ses.LastSeenAt) > idleTTL {
		return AdminSessionRow{}, AdminUserRow{}, fmt.Errorf("%w: session idle", ErrNotFound)
	}
	userRow, err := s.queries.GetAdminUserByID(ctx, ses.UserID)
	if err != nil || userRow.Status != "active" {
		return AdminSessionRow{}, AdminUserRow{}, fmt.Errorf("%w: admin user", ErrNotFound)
	}
	_ = s.queries.TouchAdminSession(ctx, ses.ID)
	return ses, adminUserFromGen(userRow), nil
}

// ListAdminSessions returns active full sessions for userID.
func (s *Store) ListAdminSessions(ctx context.Context, userID uuid.UUID) ([]AdminSessionRow, error) {
	rows, err := s.queries.ListAdminSessionsByUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	out := make([]AdminSessionRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, adminSessionFromGen(r))
	}
	return out, nil
}

// RevokeAdminSession revokes a single session owned by userID.
func (s *Store) RevokeAdminSession(ctx context.Context, userID, sessionID uuid.UUID) error {
	n, err := s.queries.RevokeAdminSessionByID(ctx, generated.RevokeAdminSessionByIDParams{ID: sessionID, UserID: userID})
	if err != nil {
		return err
	}
	if n == 0 {
		return fmt.Errorf("%w: session", ErrNotFound)
	}
	return nil
}

// RevokeOtherAdminSessions revokes all active sessions for userID except keepSessionID.
func (s *Store) RevokeOtherAdminSessions(ctx context.Context, userID, keepSessionID uuid.UUID) (int64, error) {
	return s.queries.RevokeOtherAdminSessions(ctx, generated.RevokeOtherAdminSessionsParams{UserID: userID, KeepSessionID: keepSessionID})
}

// RecordFailedAdminLogin increments failure count and sets locked_until once maxAttempts is reached.
func (s *Store) RecordFailedAdminLogin(ctx context.Context, userID uuid.UUID, maxAttempts int, lockDuration time.Duration) (int, *time.Time, error) {
	lockAt := time.Now().UTC().Add(lockDuration)
	row, err := s.queries.RecordFailedAdminLogin(ctx, generated.RecordFailedAdminLoginParams{
		ID:          userID,
		MaxAttempts: int32(maxAttempts),
		LockedUntil: lockAt,
	})
	if err != nil {
		return 0, nil, err
	}
	return int(row.FailedLoginCount), row.LockedUntil, nil
}

// ResetAdminLoginFailures clears failure count and lock after a successful login.
func (s *Store) ResetAdminLoginFailures(ctx context.Context, userID uuid.UUID) error {
	return s.queries.ResetAdminLoginFailures(ctx, userID)
}

// UpdateAdminPassword replaces passwordHash and revokes all other sessions.
func (s *Store) UpdateAdminPassword(ctx context.Context, userID, keepSessionID uuid.UUID, passwordHash string) error {
	return s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.UpdateAdminPassword(ctx, generated.UpdateAdminPasswordParams{ID: userID, PasswordHash: passwordHash}); err != nil {
			return err
		}
		_, err := q.RevokeOtherAdminSessions(ctx, generated.RevokeOtherAdminSessionsParams{UserID: userID, KeepSessionID: keepSessionID})
		return err
	})
}

// CountAdminAuthFactors returns passkey count and unused recovery code count for userID.
func (s *Store) CountAdminAuthFactors(ctx context.Context, userID uuid.UUID) (passkeys, recovery int, err error) {
	pk, err := s.queries.CountAdminPasskeys(ctx, userID)
	if err != nil {
		return 0, 0, err
	}
	rc, err := s.queries.CountUnusedRecoveryCodes(ctx, userID)
	if err != nil {
		return 0, 0, err
	}
	return int(pk), int(rc), nil
}

// CleanupExpiredAuthState deletes expired sessions and consumed/expired WebAuthn challenges.
func (s *Store) CleanupExpiredAuthState(ctx context.Context) error {
	if _, err := s.queries.DeleteExpiredAdminSessions(ctx); err != nil {
		return err
	}
	_, err := s.queries.DeleteExpiredWebAuthnChallenges(ctx)
	return err
}

// SavePendingTOTPSecret stores an encrypted TOTP secret prior to verification.
func (s *Store) SavePendingTOTPSecret(ctx context.Context, userID uuid.UUID, ciphertext string) error {
	return s.queries.SavePendingTOTPSecret(ctx, generated.SavePendingTOTPSecretParams{
		ID:         userID,
		Ciphertext: &ciphertext,
	})
}

// EnableAdminTOTP activates TOTP, records the verified step, and replaces recovery codes atomically.
func (s *Store) EnableAdminTOTP(ctx context.Context, userID uuid.UUID, step int64, codeHashes []string) error {
	return s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.EnableAdminTOTP(ctx, generated.EnableAdminTOTPParams{ID: userID, Step: step}); err != nil {
			return err
		}
		if err := q.DeleteAllRecoveryCodes(ctx, userID); err != nil {
			return err
		}
		for _, h := range codeHashes {
			if err := q.InsertRecoveryCode(ctx, generated.InsertRecoveryCodeParams{ID: uuid.New(), UserID: userID, CodeHash: h}); err != nil {
				return err
			}
		}
		return nil
	})
}

// ConsumeTOTPStep atomically advances totp_last_used_step if step is strictly newer (prevents replay).
func (s *Store) ConsumeTOTPStep(ctx context.Context, userID uuid.UUID, step int64) (bool, error) {
	n, err := s.queries.AdvanceTOTPStep(ctx, generated.AdvanceTOTPStepParams{ID: userID, Step: step})
	if err != nil {
		return false, err
	}
	return n == 1, nil
}

// ReplaceRecoveryCodes replaces all recovery codes for userID atomically.
func (s *Store) ReplaceRecoveryCodes(ctx context.Context, userID uuid.UUID, codeHashes []string) error {
	return s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.DeleteAllRecoveryCodes(ctx, userID); err != nil {
			return err
		}
		for _, h := range codeHashes {
			if err := q.InsertRecoveryCode(ctx, generated.InsertRecoveryCodeParams{ID: uuid.New(), UserID: userID, CodeHash: h}); err != nil {
				return err
			}
		}
		return nil
	})
}

// ConsumeRecoveryCode marks a matching unused recovery code as used atomically.
func (s *Store) ConsumeRecoveryCode(ctx context.Context, userID uuid.UUID, codeHash string) (bool, error) {
	n, err := s.queries.ConsumeRecoveryCode(ctx, generated.ConsumeRecoveryCodeParams{UserID: userID, CodeHash: codeHash})
	if err != nil {
		return false, err
	}
	return n == 1, nil
}

// DisableAdminTOTP disables TOTP and deletes recovery codes for userID.
func (s *Store) DisableAdminTOTP(ctx context.Context, userID uuid.UUID) error {
	return s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.ClearAdminTOTP(ctx, userID); err != nil {
			return err
		}
		return q.DeleteAllRecoveryCodes(ctx, userID)
	})
}

// PromoteSession rotates an mfa_pending session into a fresh full session atomically (prevents session fixation).
func (s *Store) PromoteSession(ctx context.Context, userID, oldSessionID uuid.UUID, newTokenHash, ip, userAgent string, expiresAt time.Time) (AdminSessionRow, error) {
	var out AdminSessionRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		n, err := q.RevokeAdminSessionByID(ctx, generated.RevokeAdminSessionByIDParams{ID: oldSessionID, UserID: userID})
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("%w: pending session", ErrNotFound)
		}
		row, err := q.InsertAdminSession(ctx, generated.InsertAdminSessionParams{
			ID:        uuid.New(),
			UserID:    userID,
			TokenHash: newTokenHash,
			Kind:      "full",
			Ip:        ip,
			UserAgent: userAgent,
			ExpiresAt: expiresAt,
		})
		if err != nil {
			return err
		}
		out = adminSessionFromGen(row)
		return nil
	})
	return out, err
}

// PasskeyRow is a stored WebAuthn credential.
type PasskeyRow struct {
	ID              uuid.UUID
	UserID          uuid.UUID
	Name            string
	CredentialID    []byte
	PublicKey       []byte
	AttestationType string
	AAGUID          []byte
	SignCount       int64
	Transports      []string
	BackupEligible  bool
	BackupState     bool
	CreatedAt       time.Time
	LastUsedAt      *time.Time
}

// WebAuthnChallengeRow is a single-use persisted WebAuthn ceremony state.
type WebAuthnChallengeRow struct {
	ID          uuid.UUID
	UserID      *uuid.UUID
	Purpose     string
	SessionData []byte
	ExpiresAt   time.Time
}

func passkeyFromGen(p generated.AdminWebauthnCredential) PasskeyRow {
	return PasskeyRow{
		ID:              p.ID,
		UserID:          p.UserID,
		Name:            p.Name,
		CredentialID:    p.CredentialID,
		PublicKey:       p.PublicKey,
		AttestationType: p.AttestationType,
		AAGUID:          p.Aaguid,
		SignCount:       p.SignCount,
		Transports:      p.Transports,
		BackupEligible:  p.BackupEligible,
		BackupState:     p.BackupState,
		CreatedAt:       p.CreatedAt,
		LastUsedAt:      p.LastUsedAt,
	}
}

// SaveWebAuthnChallenge persists a WebAuthn challenge for single-use verification.
func (s *Store) SaveWebAuthnChallenge(ctx context.Context, userID *uuid.UUID, purpose string, sessionData []byte, ttl time.Duration) (uuid.UUID, error) {
	id := uuid.New()
	err := s.queries.InsertWebAuthnChallenge(ctx, generated.InsertWebAuthnChallengeParams{
		ID:          id,
		UserID:      userID,
		Purpose:     purpose,
		SessionData: sessionData,
		ExpiresAt:   time.Now().UTC().Add(ttl),
	})
	if err != nil {
		return uuid.Nil, err
	}
	return id, nil
}

// ConsumeWebAuthnChallenge marks and returns an unconsumed, unexpired challenge atomically.
func (s *Store) ConsumeWebAuthnChallenge(ctx context.Context, id uuid.UUID, purpose string) (WebAuthnChallengeRow, error) {
	row, err := s.queries.ConsumeWebAuthnChallenge(ctx, generated.ConsumeWebAuthnChallengeParams{ID: id, Purpose: purpose})
	if errors.Is(err, pgx.ErrNoRows) {
		return WebAuthnChallengeRow{}, fmt.Errorf("%w: webauthn challenge", ErrNotFound)
	}
	if err != nil {
		return WebAuthnChallengeRow{}, err
	}
	return WebAuthnChallengeRow{
		ID:          row.ID,
		UserID:      row.UserID,
		Purpose:     row.Purpose,
		SessionData: row.SessionData,
		ExpiresAt:   row.ExpiresAt,
	}, nil
}

// CreatePasskey persists a newly registered passkey credential.
func (s *Store) CreatePasskey(ctx context.Context, p PasskeyRow) (PasskeyRow, error) {
	row, err := s.queries.InsertPasskey(ctx, generated.InsertPasskeyParams{
		ID:              p.ID,
		UserID:          p.UserID,
		Name:            p.Name,
		CredentialID:    p.CredentialID,
		PublicKey:       p.PublicKey,
		AttestationType: p.AttestationType,
		Aaguid:          p.AAGUID,
		SignCount:       p.SignCount,
		Transports:      p.Transports,
		BackupEligible:  p.BackupEligible,
		BackupState:     p.BackupState,
	})
	if err != nil {
		return PasskeyRow{}, mapPgConflict(err, "passkey already registered")
	}
	return passkeyFromGen(row), nil
}

// ListPasskeysByUser returns all passkeys registered to userID.
func (s *Store) ListPasskeysByUser(ctx context.Context, userID uuid.UUID) ([]PasskeyRow, error) {
	rows, err := s.queries.ListPasskeysByUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	out := make([]PasskeyRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, passkeyFromGen(r))
	}
	return out, nil
}

// UpdatePasskeyUsage records an authenticator's updated signature counter and backup state.
func (s *Store) UpdatePasskeyUsage(ctx context.Context, credentialID []byte, signCount int64, backupState bool) error {
	return s.queries.UpdatePasskeyUsage(ctx, generated.UpdatePasskeyUsageParams{
		CredentialID: credentialID,
		SignCount:    signCount,
		BackupState:  backupState,
	})
}

// DeletePasskey removes a passkey owned by userID.
func (s *Store) DeletePasskey(ctx context.Context, userID, passkeyID uuid.UUID) error {
	n, err := s.queries.DeletePasskeyByID(ctx, generated.DeletePasskeyByIDParams{ID: passkeyID, UserID: userID})
	if err != nil {
		return err
	}
	if n == 0 {
		return fmt.Errorf("%w: passkey", ErrNotFound)
	}
	return nil
}

func mapPgConflict(err error, msg string) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return fmt.Errorf("%w: %s", ErrConflict, msg)
	}
	return err
}
