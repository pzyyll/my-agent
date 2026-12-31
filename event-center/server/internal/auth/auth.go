// Package auth implements API key issuance/verification, scopes, principal context and webhook secret encryption.
package auth

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/store"
)

// AllScopes are the V0.1 API key scopes plus M7 admin read scopes.
var AllScopes = []string{
	"sources:read", "sources:write", "subscriptions:read", "subscriptions:write",
	"consumers:read", "consumers:write", "events:read", "deliveries:consume",
	"deliveries:replay", "keys:manage", "audit:read", "settings:read",
}

// AdminManagementScopes are granted to authenticated Web Admin sessions. deliveries:consume is intentionally excluded.
var AdminManagementScopes = []string{
	"sources:read", "sources:write", "subscriptions:read", "subscriptions:write",
	"consumers:read", "consumers:write", "events:read",
	"deliveries:replay", "keys:manage", "audit:read", "settings:read",
}

// ErrUnauthorized means a missing, unknown or revoked key.
var ErrUnauthorized = errors.New("unauthorized")

// Principal is the authenticated API key or Web Admin user behind a request.
type Principal struct {
	AuthKind    string // "api_key" or "admin_user"
	KeyID       uuid.UUID
	UserID      *uuid.UUID
	SessionID   *uuid.UUID
	SessionKind string // "full" or "mfa_pending" (for admin_user)
	Name        string
	Scopes      map[string]bool
}

// Has reports whether the key carries scope.
func (p Principal) Has(scope string) bool { return p.Scopes[scope] }

type ctxKey struct{}

// WithPrincipal attaches a principal to a context.
func WithPrincipal(ctx context.Context, p Principal) context.Context {
	return context.WithValue(ctx, ctxKey{}, p)
}

// PrincipalFrom reads the principal attached by the auth middleware.
func PrincipalFrom(ctx context.Context) (Principal, bool) {
	p, ok := ctx.Value(ctxKey{}).(Principal)
	return p, ok
}

// GenerateKey makes a new API key (plaintext shown once), its prefix and SHA-256 hash.
func GenerateKey() (key, prefix, hash string, err error) {
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", "", "", err
	}
	key = "ec_" + base64.RawURLEncoding.EncodeToString(buf)
	prefix = key[:11]
	hash = HashKey(key)
	return key, prefix, hash, nil
}

// HashKey is the irreversible verification material of a key.
func HashKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// CreateKey stores a new API key. Authorization is scope-only; keys are not bound to a consumer.
func CreateKey(ctx context.Context, st *store.Store, name string, scopes []string) (apiKey string, created store.APIKey, err error) {
	if name == "" {
		name = "api-key"
	}
	key, prefix, hash, err := GenerateKey()
	if err != nil {
		return "", store.APIKey{}, err
	}
	row, err := st.CreateAPIKey(ctx, name, prefix, hash, scopes)
	if err != nil {
		return "", store.APIKey{}, err
	}
	return key, row, nil
}

// Authenticate verifies a bearer key and returns its principal; revoked keys fail immediately.
func Authenticate(ctx context.Context, st *store.Store, raw string) (Principal, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return Principal{}, ErrUnauthorized
	}
	row, err := st.FindAPIKeyByHash(ctx, HashKey(raw))
	if err != nil || row.RevokedAt != nil {
		return Principal{}, ErrUnauthorized
	}
	_ = st.TouchAPIKey(ctx, row.ID)
	scopes := make(map[string]bool, len(row.Scopes))
	for _, s := range row.Scopes {
		scopes[s] = true
	}
	return Principal{AuthKind: "api_key", KeyID: row.ID, Name: row.Name, Scopes: scopes}, nil
}

// EncryptSecret seals plaintext with AES-256-GCM; the master key never enters the database.
func EncryptSecret(masterKey []byte, plaintext string) (string, error) {
	block, err := aes.NewCipher(masterKey)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	out := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return base64.StdEncoding.EncodeToString(out), nil
}

// DecryptSecret opens a secret sealed by EncryptSecret.
func DecryptSecret(masterKey []byte, ciphertext string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(ciphertext)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(masterKey)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(raw) < gcm.NonceSize() {
		return "", fmt.Errorf("ciphertext too short")
	}
	nonce, data := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	plain, err := gcm.Open(nil, nonce, data, nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

// RandomSecret returns a URL-safe webhook signing secret.
func RandomSecret() (string, error) {
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	return "whsec_" + base64.RawURLEncoding.EncodeToString(buf), nil
}

// RandomPublicID returns a URL-safe webhook endpoint id.
func RandomPublicID() (string, error) {
	buf := make([]byte, 18)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	return "wh_" + base64.RawURLEncoding.EncodeToString(buf), nil
}
