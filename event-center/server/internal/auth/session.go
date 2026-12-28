package auth

import (
	"crypto/rand"
	"encoding/base64"
	"io"
	"net/http"
	"strings"
	"time"
)

// SessionCookieName is the HttpOnly cookie carrying the Web Admin session token.
const SessionCookieName = "ec_admin_session"

// GenerateSessionToken returns a high-entropy random session token and its SHA-256 hash.
func GenerateSessionToken() (token, hash string, err error) {
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", "", err
	}
	token = "ecs_" + base64.RawURLEncoding.EncodeToString(buf)
	return token, HashKey(token), nil
}

// BuildSessionCookie formats the HttpOnly session cookie with SameSite=Lax and Secure when HTTPS is configured.
func BuildSessionCookie(token string, ttl time.Duration, secure bool) *http.Cookie {
	maxAge := int(ttl.Seconds())
	if maxAge < 0 {
		maxAge = 0
	}
	return &http.Cookie{
		Name:     SessionCookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   maxAge,
		Expires:  time.Now().UTC().Add(ttl),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	}
}

// ClearSessionCookie expires the session cookie immediately.
func ClearSessionCookie(secure bool) *http.Cookie {
	return &http.Cookie{
		Name:     SessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		Expires:  time.Unix(0, 0).UTC(),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	}
}

// ShouldUseSecureCookie reports whether session cookies must carry the Secure flag.
func ShouldUseSecureCookie(publicBaseURL string, r *http.Request) bool {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(publicBaseURL)), "https://") {
		return true
	}
	if r != nil {
		if r.TLS != nil {
			return true
		}
		if strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
			return true
		}
	}
	return false
}
