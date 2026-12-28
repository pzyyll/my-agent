package auth

import (
	"fmt"
	"net/url"
	"strings"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/store"
)

// NewWebAuthn builds a go-webauthn instance from runtime config (deriving RP ID/Origins from PublicBaseURL when unset).
func NewWebAuthn(cfg config.Config) (*webauthn.WebAuthn, error) {
	rpID := strings.TrimSpace(cfg.WebAuthnRPID)
	origins := append([]string(nil), cfg.WebAuthnRPOrigins...)
	if u, err := url.Parse(cfg.PublicBaseURL); err == nil && u.Host != "" {
		if rpID == "" {
			rpID = u.Hostname()
		}
		if len(origins) == 0 && u.Scheme != "" {
			origins = []string{u.Scheme + "://" + u.Host}
		}
	}
	if rpID == "" {
		return nil, fmt.Errorf("webauthn RP ID could not be derived from public_base_url")
	}
	if len(origins) == 0 {
		return nil, fmt.Errorf("webauthn RP origins could not be derived from public_base_url")
	}
	displayName := strings.TrimSpace(cfg.WebAuthnRPDisplayName)
	if displayName == "" {
		displayName = "Event Center"
	}
	return webauthn.New(&webauthn.Config{
		RPID:          rpID,
		RPDisplayName: displayName,
		RPOrigins:     origins,
	})
}

// WebAuthnUser adapts AdminUserRow and its stored passkeys to webauthn.User.
type WebAuthnUser struct {
	User        store.AdminUserRow
	Credentials []webauthn.Credential
}

// WebAuthnID implements webauthn.User.
func (u WebAuthnUser) WebAuthnID() []byte {
	id := u.User.ID
	return id[:]
}

// WebAuthnName implements webauthn.User.
func (u WebAuthnUser) WebAuthnName() string { return u.User.Username }

// WebAuthnDisplayName implements webauthn.User.
func (u WebAuthnUser) WebAuthnDisplayName() string { return u.User.Username }

// WebAuthnCredentials implements webauthn.User.
func (u WebAuthnUser) WebAuthnCredentials() []webauthn.Credential { return u.Credentials }

// ParseWebAuthnUserID decodes a 16-byte UUID user handle back to uuid.UUID.
func ParseWebAuthnUserID(raw []byte) (uuid.UUID, error) {
	if len(raw) != 16 {
		return uuid.Nil, fmt.Errorf("invalid user handle length %d", len(raw))
	}
	return uuid.FromBytes(raw)
}

// RowToWebAuthnCredential converts a database passkey row into a webauthn.Credential.
func RowToWebAuthnCredential(r store.PasskeyRow) webauthn.Credential {
	transports := make([]protocol.AuthenticatorTransport, 0, len(r.Transports))
	for _, t := range r.Transports {
		transports = append(transports, protocol.AuthenticatorTransport(t))
	}
	return webauthn.Credential{
		ID:              r.CredentialID,
		PublicKey:       r.PublicKey,
		AttestationType: r.AttestationType,
		Transport:       transports,
		Flags: webauthn.CredentialFlags{
			BackupEligible: r.BackupEligible,
			BackupState:    r.BackupState,
		},
		Authenticator: webauthn.Authenticator{
			AAGUID:    r.AAGUID,
			SignCount: uint32(r.SignCount),
		},
	}
}

// WebAuthnCredentialToRow converts a newly registered webauthn.Credential into a storable PasskeyRow.
func WebAuthnCredentialToRow(userID uuid.UUID, name string, c *webauthn.Credential) store.PasskeyRow {
	transports := make([]string, 0, len(c.Transport))
	for _, t := range c.Transport {
		transports = append(transports, string(t))
	}
	return store.PasskeyRow{
		ID:              uuid.New(),
		UserID:          userID,
		Name:            name,
		CredentialID:    c.ID,
		PublicKey:       c.PublicKey,
		AttestationType: c.AttestationType,
		AAGUID:          c.Authenticator.AAGUID,
		SignCount:       int64(c.Authenticator.SignCount),
		Transports:      transports,
		BackupEligible:  c.Flags.BackupEligible,
		BackupState:     c.Flags.BackupState,
	}
}
