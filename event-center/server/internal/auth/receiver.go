package auth

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"io"
	"strings"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/store"
)

const (
	// ConnectionCodePrefix marks one-time pairing codes carried in the connection_url fragment.
	ConnectionCodePrefix = "ecl_"
	// ReceiverTokenPrefix marks independent long-lived receiver bearer tokens.
	ReceiverTokenPrefix = "rcv_"
)

// ReceiverPrincipal is the authenticated consumer connection behind a /api/v1/receiver request.
type ReceiverPrincipal struct {
	ConnectionID uuid.UUID
	ConsumerID   uuid.UUID
	ConsumerName string
}

type receiverCtxKey struct{}

// WithReceiver attaches the authenticated receiver binding to a context.
func WithReceiver(ctx context.Context, p ReceiverPrincipal) context.Context {
	return context.WithValue(ctx, receiverCtxKey{}, p)
}

// ReceiverFrom reads the receiver binding attached by the receiver auth middleware.
func ReceiverFrom(ctx context.Context) (ReceiverPrincipal, bool) {
	p, ok := ctx.Value(receiverCtxKey{}).(ReceiverPrincipal)
	return p, ok
}

func randomConnectionValue(prefix string) (string, error) {
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	return prefix + base64.RawURLEncoding.EncodeToString(buf), nil
}

// GenerateConnectionCode returns a fresh one-time pairing code. Only its digest is stored.
func GenerateConnectionCode() (string, error) {
	return randomConnectionValue(ConnectionCodePrefix)
}

// GenerateReceiverToken returns a fresh receiver bearer token and its SHA-256 digest.
func GenerateReceiverToken() (token, hash string, err error) {
	token, err = randomConnectionValue(ReceiverTokenPrefix)
	if err != nil {
		return "", "", err
	}
	return token, HashKey(token), nil
}

// AuthenticateReceiver verifies an independent receiver bearer token against active connections and consumers.
// Management API keys and session cookies are never accepted here.
func AuthenticateReceiver(ctx context.Context, st *store.Store, raw string) (ReceiverPrincipal, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || !strings.HasPrefix(raw, ReceiverTokenPrefix) {
		return ReceiverPrincipal{}, ErrUnauthorized
	}
	id, err := st.AuthenticateReceiverToken(ctx, HashKey(raw))
	if err != nil {
		return ReceiverPrincipal{}, ErrUnauthorized
	}
	return ReceiverPrincipal{ConnectionID: id.ConnectionID, ConsumerID: id.ConsumerID, ConsumerName: id.ConsumerName}, nil
}
