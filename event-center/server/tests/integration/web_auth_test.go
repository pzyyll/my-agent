package integration

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/config"
	"github.com/czllo/event-center/server/internal/httpapi"
	"github.com/czllo/event-center/server/internal/store"
)

func resetAdminAuthTables(t *testing.T) {
	t.Helper()
	_, err := testApp.Pool().Exec(t.Context(), `TRUNCATE TABLE admin_webauthn_challenges, admin_webauthn_credentials, admin_recovery_codes, admin_sessions, admin_users RESTART IDENTITY CASCADE`)
	if err != nil {
		t.Fatalf("truncate admin auth tables: %v", err)
	}
}

func TestAdminSetupOnce(t *testing.T) {
	resetAdminAuthTables(t)

	// Empty admin_users table reports needs_setup: true.
	resp, data := call(t, http.MethodGet, "/api/v1/auth/setup/status", "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("setup status = %d, want 200; body=%s", resp.StatusCode, data)
	}
	if decode(t, data)["needs_setup"] != true {
		t.Fatalf("expected needs_setup=true on empty database, got %s", data)
	}

	// Reject weak password before creating an admin user.
	resp, data = call(t, http.MethodPost, "/api/v1/auth/setup", "", map[string]any{
		"username": "admin",
		"email":    "admin@example.com",
		"password": "short",
	}, map[string]string{"Origin": "https://events.test", "X-Requested-With": "fetch"})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("weak password setup = %d, want 400; body=%s", resp.StatusCode, data)
	}

	// Concurrent first setup: exactly one succeeds (201) and the rest get 409.
	var wg sync.WaitGroup
	statuses := make(chan int, 3)
	var winnerCookies []*http.Cookie
	var mu sync.Mutex
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r, _ := call(t, http.MethodPost, "/api/v1/auth/setup", "", map[string]any{
				"username": "julian",
				"email":    "julian@example.com",
				"password": "Correct-Horse-Battery-Staple-99!",
			}, map[string]string{"Origin": "https://events.test", "X-Requested-With": "fetch"})
			statuses <- r.StatusCode
			if r.StatusCode == http.StatusCreated {
				mu.Lock()
				winnerCookies = r.Cookies()
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	close(statuses)
	created, conflict := 0, 0
	for code := range statuses {
		switch code {
		case http.StatusCreated:
			created++
		case http.StatusConflict:
			conflict++
		default:
			t.Fatalf("unexpected concurrent setup status: %d", code)
		}
	}
	if created != 1 || conflict != 2 {
		t.Fatalf("concurrent setup created=%d conflict=%d, want 1 and 2", created, conflict)
	}

	// Winner receives an HttpOnly session cookie.
	var sessionCookie *http.Cookie
	for _, c := range winnerCookies {
		if c.Name == "ec_admin_session" {
			sessionCookie = c
		}
	}
	if sessionCookie == nil || !sessionCookie.HttpOnly || sessionCookie.Value == "" {
		t.Fatalf("expected HttpOnly ec_admin_session cookie, got %#v", winnerCookies)
	}

	// Subsequent status check reports needs_setup: false.
	resp, data = call(t, http.MethodGet, "/api/v1/auth/setup/status", "", nil, nil)
	if resp.StatusCode != http.StatusOK || decode(t, data)["needs_setup"] != false {
		t.Fatalf("setup status after create = %d %s, want 200 needs_setup=false", resp.StatusCode, data)
	}

	// Calling setup again is permanently closed (409 Problem Details).
	resp, data = call(t, http.MethodPost, "/api/v1/auth/setup", "", map[string]any{
		"username": "attacker",
		"password": "Another-Very-Long-Password-123!",
	}, map[string]string{"Origin": "https://events.test", "X-Requested-With": "fetch"})
	if resp.StatusCode != http.StatusConflict || !strings.Contains(resp.Header.Get("Content-Type"), "application/problem+json") {
		t.Fatalf("second setup = %d %s, want 409 problem+json", resp.StatusCode, data)
	}
}

func cookieHeader(cookies []*http.Cookie) string {
	var parts []string
	for _, c := range cookies {
		if c.Name == "ec_admin_session" && c.Value != "" {
			parts = append(parts, c.Name+"="+c.Value)
		}
	}
	return strings.Join(parts, "; ")
}

func webHeaders(cookies []*http.Cookie, extra map[string]string) map[string]string {
	h := map[string]string{
		"Origin":           "https://events.test",
		"X-Requested-With": "fetch",
	}
	if ch := cookieHeader(cookies); ch != "" {
		h["Cookie"] = ch
	}
	for k, v := range extra {
		if v == "" {
			delete(h, k)
		} else {
			h[k] = v
		}
	}
	return h
}

func setupAdminForTest(t *testing.T, username, password string) []*http.Cookie {
	t.Helper()
	resetAdminAuthTables(t)
	resp, data := call(t, http.MethodPost, "/api/v1/auth/setup", "", map[string]any{
		"username": username,
		"email":    username + "@example.com",
		"password": password,
	}, map[string]string{"Origin": "https://events.test", "X-Requested-With": "fetch"})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("setup admin: %d %s", resp.StatusCode, data)
	}
	return resp.Cookies()
}

func TestPasswordLoginSessionAndIsolation(t *testing.T) {
	pw := "Correct-Horse-Battery-Staple-99!"
	_ = setupAdminForTest(t, "julian", pw)

	// Wrong username and wrong password both return uniform 401.
	r1, d1 := call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{
		"username": "nonexistent",
		"password": "wrong-password-123",
	}, webHeaders(nil, nil))
	if r1.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unknown user login = %d %s, want 401", r1.StatusCode, d1)
	}
	r2, d2 := call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{
		"username": "julian",
		"password": "wrong-password-123",
	}, webHeaders(nil, nil))
	if r2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong password login = %d %s, want 401", r2.StatusCode, d2)
	}

	// Correct login succeeds and issues an HttpOnly cookie.
	resp, data := call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{
		"username": "julian",
		"password": pw,
	}, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "full" {
		t.Fatalf("login = %d %s, want 200 full", resp.StatusCode, data)
	}
	cookies := resp.Cookies()
	if cookieHeader(cookies) == "" {
		t.Fatalf("missing session cookie on login")
	}

	// Cookie accesses /api/v1/auth/me and management read routes.
	resp, data = call(t, http.MethodGet, "/api/v1/auth/me", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["authenticated"] != true {
		t.Fatalf("me = %d %s, want 200 authenticated", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodGet, "/api/v1/sources", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("sources with cookie = %d %s, want 200", resp.StatusCode, data)
	}

	// Cross-origin CSRF write request is refused (403).
	resp, _ = call(t, http.MethodPost, "/api/v1/consumers", "", map[string]any{"name": "csrf-test"},
		webHeaders(cookies, map[string]string{"Origin": "https://evil.example"}))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin cookie write = %d, want 403", resp.StatusCode)
	}
	// Missing X-Requested-With on cookie write is refused (403).
	resp, _ = call(t, http.MethodPost, "/api/v1/consumers", "", map[string]any{"name": "csrf-hdr"},
		webHeaders(cookies, map[string]string{"X-Requested-With": ""}))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing csrf header = %d, want 403", resp.StatusCode)
	}
	// Valid same-origin cookie write succeeds.
	resp, data = call(t, http.MethodPost, "/api/v1/consumers", "", map[string]any{"name": "web-created-consumer"},
		webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("same-origin cookie write = %d %s, want 201", resp.StatusCode, data)
	}
	webConsumerID := decode(t, data)["id"].(string)

	// Web session MUST NOT access consumer data plane (/deliveries/claim).
	resp, _ = call(t, http.MethodPost, "/api/v1/deliveries/claim", "", map[string]any{"consumer_id": webConsumerID, "limit": 1, "wait_seconds": 0},
		webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("web session claim = %d, want 403", resp.StatusCode)
	}

	// Active sessions list includes current session and allows revoking another session.
	rOther, _ := call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{"username": "julian", "password": pw}, webHeaders(nil, nil))
	otherCookies := rOther.Cookies()
	resp, data = call(t, http.MethodGet, "/api/v1/auth/sessions", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list sessions = %d %s", resp.StatusCode, data)
	}
	items := decode(t, data)["items"].([]any)
	if len(items) < 2 {
		t.Fatalf("expected >= 2 sessions, got %d", len(items))
	}
	var otherID string
	for _, it := range items {
		m := it.(map[string]any)
		if m["current"] == false {
			otherID = m["id"].(string)
			break
		}
	}
	if otherID == "" {
		t.Fatalf("could not find non-current session in %s", data)
	}
	resp, _ = call(t, http.MethodDelete, "/api/v1/auth/sessions/"+otherID, "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke session = %d, want 204", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/sources", "", nil, webHeaders(otherCookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked session still works: %d", resp.StatusCode)
	}

	// Password change invalidates wrong current password and updates on valid current password.
	newPW := "Brand-New-Strong-Passphrase-2026!"
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/password", "", map[string]any{
		"current_password": "wrong",
		"new_password":     newPW,
	}, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad current password = %d, want 401", resp.StatusCode)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/auth/password", "", map[string]any{
		"current_password": pw,
		"new_password":     newPW,
	}, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("change password = %d %s, want 200", resp.StatusCode, data)
	}

	// Logout immediately revokes the current session.
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/logout", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("logout = %d, want 204", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/sources", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("logged-out cookie still accepted: %d", resp.StatusCode)
	}

	// Repeated failed logins lock the account (429).
	var lastCode int
	for i := 0; i < 6; i++ {
		r, _ := call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{
			"username": "julian",
			"password": "bad-attempt-password",
		}, webHeaders(nil, nil))
		lastCode = r.StatusCode
	}
	if lastCode != http.StatusTooManyRequests {
		t.Fatalf("expected lockout 429 after repeated failures, got %d", lastCode)
	}
}

func TestTOTPAndRecoveryCodeFlow(t *testing.T) {
	pw := "Correct-Horse-Battery-Staple-99!"
	cookies := setupAdminForTest(t, "julian", pw)

	// Begin TOTP enrollment returns secret and otpauth URI.
	resp, data := call(t, http.MethodPost, "/api/v1/auth/mfa/totp/begin", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("totp begin = %d %s, want 200", resp.StatusCode, data)
	}
	beg := decode(t, data)
	secret := beg["secret"].(string)
	uri := beg["otpauth_uri"].(string)
	if secret == "" || !strings.HasPrefix(uri, "otpauth://totp/") {
		t.Fatalf("unexpected totp begin payload: %s", data)
	}

	// Confirm with valid 6-digit code enables TOTP and returns 8 one-time recovery codes.
	code, err := totp.GenerateCode(secret, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/totp/confirm", "", map[string]any{"code": code}, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("totp confirm = %d %s, want 200", resp.StatusCode, data)
	}
	conf := decode(t, data)
	rawCodes := conf["recovery_codes"].([]any)
	if len(rawCodes) != 8 {
		t.Fatalf("expected 8 recovery codes, got %d", len(rawCodes))
	}
	rc1 := rawCodes[0].(string)
	rc2 := rawCodes[1].(string)

	// New password login now issues only an mfa_pending cookie.
	resp, data = call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{"username": "julian", "password": pw}, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "mfa_pending" {
		t.Fatalf("login with 2FA = %d %s, want 200 mfa_pending", resp.StatusCode, data)
	}
	pendingCookies := resp.Cookies()

	// mfa_pending session cannot access management APIs.
	resp, _ = call(t, http.MethodGet, "/api/v1/sources", "", nil, webHeaders(pendingCookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("mfa_pending sources = %d, want 401", resp.StatusCode)
	}

	// Replaying the exact same TOTP code used at confirm time must be rejected.
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/totp/verify", "", map[string]any{"code": code}, webHeaders(pendingCookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed TOTP code = %d %s, want 401", resp.StatusCode, data)
	}

	// Verify with a fresh TOTP code from the next time step upgrades to a full session and rotates cookie.
	nextStepCode, err := totp.GenerateCode(secret, time.Now().UTC().Add(30*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/totp/verify", "", map[string]any{"code": nextStepCode}, webHeaders(pendingCookies, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "full" {
		t.Fatalf("totp verify = %d %s, want 200 full", resp.StatusCode, data)
	}
	fullCookies := resp.Cookies()
	if cookieHeader(fullCookies) == cookieHeader(pendingCookies) {
		t.Fatalf("session cookie was not rotated after 2FA verify")
	}
	// Old mfa_pending cookie is revoked immediately.
	resp, _ = call(t, http.MethodGet, "/api/v1/auth/me", "", nil, webHeaders(pendingCookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old mfa_pending cookie still accepted: %d", resp.StatusCode)
	}
	resp, _ = call(t, http.MethodGet, "/api/v1/sources", "", nil, webHeaders(fullCookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rotated full cookie sources = %d, want 200", resp.StatusCode)
	}

	// Recovery code login works once and fails on reuse.
	rPending2, _ := call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{"username": "julian", "password": pw}, webHeaders(nil, nil))
	pending2 := rPending2.Cookies()
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/recovery/verify", "", map[string]any{"code": rc1}, webHeaders(pending2, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "full" {
		t.Fatalf("recovery verify = %d %s, want 200 full", resp.StatusCode, data)
	}
	rPending3, _ := call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{"username": "julian", "password": pw}, webHeaders(nil, nil))
	pending3 := rPending3.Cookies()
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/mfa/recovery/verify", "", map[string]any{"code": rc1}, webHeaders(pending3, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("reused recovery code = %d, want 401", resp.StatusCode)
	}

	// Regenerating recovery codes requires step-up password and invalidates previous codes.
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/mfa/recovery/regenerate", "", map[string]any{"current_password": "wrong"}, webHeaders(fullCookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("regenerate bad password = %d, want 401", resp.StatusCode)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/recovery/regenerate", "", map[string]any{"current_password": pw}, webHeaders(fullCookies, nil))
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["recovery_codes"].([]any)) != 8 {
		t.Fatalf("regenerate = %d %s, want 200 with 8 codes", resp.StatusCode, data)
	}
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/mfa/recovery/verify", "", map[string]any{"code": rc2}, webHeaders(pending3, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old recovery code after regenerate = %d, want 401", resp.StatusCode)
	}

	// Disable TOTP requires step-up password; afterwards password login issues full session directly.
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/mfa/totp/disable", "", map[string]any{"current_password": "wrong"}, webHeaders(fullCookies, nil))
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("disable bad password = %d, want 401", resp.StatusCode)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/totp/disable", "", map[string]any{"current_password": pw}, webHeaders(fullCookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("disable totp = %d %s, want 200", resp.StatusCode, data)
	}
	resp, data = call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{"username": "julian", "password": pw}, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "full" {
		t.Fatalf("login after disabling 2FA = %d %s, want 200 full", resp.StatusCode, data)
	}
}

// ---- Minimal real ECDSA P-256 software WebAuthn authenticator for integration tests ----

type softPasskey struct {
	priv      *ecdsa.PrivateKey
	credID    []byte
	rpID      string
	origin    string
	signCount uint32
}

func newSoftPasskey(t *testing.T, rpID, origin string) *softPasskey {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	credID := make([]byte, 32)
	if _, err := rand.Read(credID); err != nil {
		t.Fatal(err)
	}
	return &softPasskey{priv: priv, credID: credID, rpID: rpID, origin: origin}
}

func cborUint(major byte, n uint64) []byte {
	switch {
	case n < 24:
		return []byte{(major << 5) | byte(n)}
	case n <= 0xff:
		return []byte{(major << 5) | 24, byte(n)}
	default:
		var b [3]byte
		b[0] = (major << 5) | 25
		binary.BigEndian.PutUint16(b[1:], uint16(n))
		return b[:]
	}
}

func cborNegInt(n int64) []byte { return cborUint(1, uint64(-1-n)) }
func cborBytes(b []byte) []byte { return append(cborUint(2, uint64(len(b))), b...) }
func cborText(s string) []byte  { return append(cborUint(3, uint64(len(s))), s...) }

func (pk *softPasskey) cosePublicKey() []byte {
	x := make([]byte, 32)
	y := make([]byte, 32)
	pk.priv.PublicKey.X.FillBytes(x)
	pk.priv.PublicKey.Y.FillBytes(y)
	var out bytes.Buffer
	out.WriteByte(0xa5) // map(5)
	out.Write(cborUint(0, 1))
	out.Write(cborUint(0, 2)) // kty: EC2
	out.Write(cborUint(0, 3))
	out.Write(cborNegInt(-7)) // alg: ES256
	out.Write(cborNegInt(-1))
	out.Write(cborUint(0, 1)) // crv: P-256
	out.Write(cborNegInt(-2))
	out.Write(cborBytes(x))
	out.Write(cborNegInt(-3))
	out.Write(cborBytes(y))
	return out.Bytes()
}

func (pk *softPasskey) attest(challengeB64 string) map[string]any {
	rpHash := sha256.Sum256([]byte(pk.rpID))
	var authData bytes.Buffer
	authData.Write(rpHash[:])
	authData.WriteByte(0x01 | 0x04 | 0x40) // UP | UV | AT
	var sc [4]byte
	binary.BigEndian.PutUint32(sc[:], pk.signCount)
	authData.Write(sc[:])
	authData.Write(make([]byte, 16)) // AAGUID
	var idLen [2]byte
	binary.BigEndian.PutUint16(idLen[:], uint16(len(pk.credID)))
	authData.Write(idLen[:])
	authData.Write(pk.credID)
	authData.Write(pk.cosePublicKey())

	var attObj bytes.Buffer
	attObj.WriteByte(0xa3) // map(3)
	attObj.Write(cborText("fmt"))
	attObj.Write(cborText("none"))
	attObj.Write(cborText("attStmt"))
	attObj.WriteByte(0xa0)
	attObj.Write(cborText("authData"))
	attObj.Write(cborBytes(authData.Bytes()))

	clientData, _ := json.Marshal(map[string]any{
		"type":      "webauthn.create",
		"challenge": challengeB64,
		"origin":    pk.origin,
	})
	cidB64 := base64.RawURLEncoding.EncodeToString(pk.credID)
	return map[string]any{
		"id":    cidB64,
		"rawId": cidB64,
		"type":  "public-key",
		"response": map[string]any{
			"attestationObject": base64.RawURLEncoding.EncodeToString(attObj.Bytes()),
			"clientDataJSON":    base64.RawURLEncoding.EncodeToString(clientData),
			"transports":        []string{"internal"},
		},
	}
}

func (pk *softPasskey) assert(t *testing.T, challengeB64 string, userHandle []byte) map[string]any {
	t.Helper()
	pk.signCount++
	rpHash := sha256.Sum256([]byte(pk.rpID))
	var authData bytes.Buffer
	authData.Write(rpHash[:])
	authData.WriteByte(0x01 | 0x04) // UP | UV
	var sc [4]byte
	binary.BigEndian.PutUint32(sc[:], pk.signCount)
	authData.Write(sc[:])

	clientData, _ := json.Marshal(map[string]any{
		"type":      "webauthn.get",
		"challenge": challengeB64,
		"origin":    pk.origin,
	})
	cdHash := sha256.Sum256(clientData)
	signed := append(append([]byte(nil), authData.Bytes()...), cdHash[:]...)
	digest := sha256.Sum256(signed)
	sig, err := ecdsa.SignASN1(rand.Reader, pk.priv, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	cidB64 := base64.RawURLEncoding.EncodeToString(pk.credID)
	respObj := map[string]any{
		"authenticatorData": base64.RawURLEncoding.EncodeToString(authData.Bytes()),
		"clientDataJSON":    base64.RawURLEncoding.EncodeToString(clientData),
		"signature":         base64.RawURLEncoding.EncodeToString(sig),
	}
	if len(userHandle) > 0 {
		respObj["userHandle"] = base64.RawURLEncoding.EncodeToString(userHandle)
	}
	return map[string]any{
		"id":       cidB64,
		"rawId":    cidB64,
		"type":     "public-key",
		"response": respObj,
	}
}

func TestPasskeyRegisterMFAAndPasswordlessLogin(t *testing.T) {
	pw := "Correct-Horse-Battery-Staple-99!"
	cookies := setupAdminForTest(t, "julian", pw)

	// Begin passkey registration.
	resp, data := call(t, http.MethodPost, "/api/v1/auth/passkeys/register/begin", "", map[string]any{"name": "Soft YubiKey"}, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("passkey register begin = %d %s, want 200", resp.StatusCode, data)
	}
	beg := decode(t, data)
	challengeID := beg["challenge_id"].(string)
	pubKey := beg["options"].(map[string]any)["publicKey"].(map[string]any)
	challenge := pubKey["challenge"].(string)
	userHandleB64 := pubKey["user"].(map[string]any)["id"].(string)
	userHandle, err := base64.RawURLEncoding.DecodeString(userHandleB64)
	if err != nil {
		t.Fatal(err)
	}

	// Finish passkey registration with a real P-256 attestation.
	pk := newSoftPasskey(t, "events.test", "https://events.test")
	resp, data = call(t, http.MethodPost, "/api/v1/auth/passkeys/register/finish", "", map[string]any{
		"challenge_id": challengeID,
		"name":         "Soft YubiKey",
		"credential":   pk.attest(challenge),
	}, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("passkey register finish = %d %s, want 201", resp.StatusCode, data)
	}
	createdPK := decode(t, data)
	passkeyID := createdPK["id"].(string)

	// Replaying the consumed registration challenge must fail.
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/passkeys/register/finish", "", map[string]any{
		"challenge_id": challengeID,
		"name":         "Replay",
		"credential":   pk.attest(challenge),
	}, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("replayed register challenge = %d, want 400/401", resp.StatusCode)
	}

	// List passkeys shows our registered credential.
	resp, data = call(t, http.MethodGet, "/api/v1/auth/passkeys", "", nil, webHeaders(cookies, nil))
	if resp.StatusCode != http.StatusOK || len(decode(t, data)["items"].([]any)) != 1 {
		t.Fatalf("list passkeys = %d %s, want 1", resp.StatusCode, data)
	}

	// Password login now requires 2FA and lists "passkey".
	resp, data = call(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{"username": "julian", "password": pw}, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "mfa_pending" {
		t.Fatalf("login with passkey = %d %s, want 200 mfa_pending", resp.StatusCode, data)
	}
	pending := resp.Cookies()

	// Complete 2FA using Passkey assertion (sign_count becomes 1).
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/passkey/begin", "", nil, webHeaders(pending, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("mfa passkey begin = %d %s", resp.StatusCode, data)
	}
	mfaBeg := decode(t, data)
	mfaChalID := mfaBeg["challenge_id"].(string)
	mfaChal := mfaBeg["options"].(map[string]any)["publicKey"].(map[string]any)["challenge"].(string)
	resp, data = call(t, http.MethodPost, "/api/v1/auth/mfa/passkey/finish", "", map[string]any{
		"challenge_id": mfaChalID,
		"credential":   pk.assert(t, mfaChal, userHandle),
	}, webHeaders(pending, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "full" {
		t.Fatalf("mfa passkey finish = %d %s, want 200 full", resp.StatusCode, data)
	}

	// Passwordless discoverable Passkey login (sign_count becomes 2).
	resp, data = call(t, http.MethodPost, "/api/v1/auth/passkey/login/begin", "", nil, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("passkey login begin = %d %s", resp.StatusCode, data)
	}
	loginBeg := decode(t, data)
	loginChalID := loginBeg["challenge_id"].(string)
	loginChal := loginBeg["options"].(map[string]any)["publicKey"].(map[string]any)["challenge"].(string)
	assertion := pk.assert(t, loginChal, userHandle)
	resp, data = call(t, http.MethodPost, "/api/v1/auth/passkey/login/finish", "", map[string]any{
		"challenge_id": loginChalID,
		"credential":   assertion,
	}, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusOK || decode(t, data)["session_kind"] != "full" {
		t.Fatalf("passkey passwordless login = %d %s, want 200 full", resp.StatusCode, data)
	}
	pLoginCookies := resp.Cookies()
	resp, _ = call(t, http.MethodGet, "/api/v1/sources", "", nil, webHeaders(pLoginCookies, nil))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("sources with passkey login cookie = %d, want 200", resp.StatusCode)
	}

	// Replaying the consumed login assertion/challenge fails.
	resp, _ = call(t, http.MethodPost, "/api/v1/auth/passkey/login/finish", "", map[string]any{
		"challenge_id": loginChalID,
		"credential":   assertion,
	}, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("replayed login challenge = %d, want 400/401", resp.StatusCode)
	}

	// Verify sign_count was persisted and advanced to 2.
	var storedSignCount int64
	if err := testApp.Pool().QueryRow(t.Context(), `SELECT sign_count FROM admin_webauthn_credentials WHERE id = $1`, passkeyID).Scan(&storedSignCount); err != nil {
		t.Fatal(err)
	}
	if storedSignCount != 2 {
		t.Fatalf("stored sign_count = %d, want 2", storedSignCount)
	}

	// Deleting the passkey works and returns 204.
	resp, _ = call(t, http.MethodDelete, "/api/v1/auth/passkeys/"+passkeyID, "", nil, webHeaders(pLoginCookies, nil))
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete passkey = %d, want 204", resp.StatusCode)
	}
}

func TestLoginTurnstileProtection(t *testing.T) {
	resetAdminAuthTables(t)

	// Setup an admin user on the default (Turnstile-disabled) server first.
	const pw = "Correct-Horse-Battery-Staple-99!"
	resp, data := call(t, http.MethodPost, "/api/v1/auth/setup", "", map[string]any{
		"username": "turnstile-admin",
		"password": pw,
	}, webHeaders(nil, nil))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("setup = %d %s", resp.StatusCode, data)
	}

	// Default server reports Turnstile disabled and omits site key.
	resp, data = call(t, http.MethodGet, "/api/v1/auth/setup/status", "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("setup status (disabled) = %d %s", resp.StatusCode, data)
	}
	stDisabled := decode(t, data)
	if stDisabled["turnstile_enabled"] != false {
		t.Fatalf("expected turnstile_enabled=false, got %s", data)
	}
	if _, exists := stDisabled["turnstile_site_key"]; exists {
		t.Fatalf("expected no turnstile_site_key when disabled, got %s", data)
	}

	// Stand up a fake Cloudflare siteverify endpoint.
	const siteKey = "0x4AAAAAAA_test_site_key"
	const secretKey = "0x4BBBBBBB_test_secret_key"
	var upstreamStatus int = http.StatusOK
	verifySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if upstreamStatus != http.StatusOK {
			w.WriteHeader(upstreamStatus)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["secret"] != secretKey {
			t.Errorf("siteverify secret mismatch: got %v", body["secret"])
		}
		w.Header().Set("Content-Type", "application/json")
		if body["response"] == "valid-token" {
			_, _ = w.Write([]byte(`{"success":true}`))
			return
		}
		_, _ = w.Write([]byte(`{"success":false,"error-codes":["invalid-input-response"]}`))
	}))
	defer verifySrv.Close()

	cfg := config.Config{
		Env:                      "test",
		PublicBaseURL:            "https://events.test",
		BodyLimitBytes:           4096,
		RequestValidationEnabled: true,
		SessionTTL:               time.Hour,
		MFAPendingTTL:            5 * time.Minute,
		TurnstileSiteKey:         siteKey,
		TurnstileSecretKey:       secretKey,
		TurnstileVerifyURL:       verifySrv.URL,
	}
	srv := httpapi.NewServer(cfg, zap.NewNop(), store.New(testApp.Pool()), nil, nil, testApp.Pool())
	router := httpapi.NewRouter(httpapi.Dependencies{Logger: zap.NewNop(), Server: srv, Ready: testApp.Pool().Ping})
	tsHTTP := httptest.NewServer(router)
	defer tsHTTP.Close()

	callTS := func(method, path string, body any) (*http.Response, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			rdr = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, tsHTTP.URL+path, rdr)
		if err != nil {
			t.Fatal(err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", "https://events.test")
		req.Header.Set("X-Requested-With", "fetch")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		b, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		return r, b
	}

	// Status exposes public site key and never leaks secret key.
	resp, data = callTS(http.MethodGet, "/api/v1/auth/setup/status", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("setup status (enabled) = %d %s", resp.StatusCode, data)
	}
	stEnabled := decode(t, data)
	if stEnabled["turnstile_enabled"] != true || stEnabled["turnstile_site_key"] != siteKey {
		t.Fatalf("unexpected enabled setup status: %s", data)
	}
	if strings.Contains(string(data), secretKey) {
		t.Fatalf("secret key leaked in setup status response!")
	}

	// Missing token -> 400.
	resp, data = callTS(http.MethodPost, "/api/v1/auth/login", map[string]any{
		"username": "turnstile-admin",
		"password": pw,
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("login missing token = %d %s, want 400", resp.StatusCode, data)
	}

	// Invalid token -> 403 and must NOT increment failed_login_count.
	resp, data = callTS(http.MethodPost, "/api/v1/auth/login", map[string]any{
		"username":        "turnstile-admin",
		"password":        "wrong-password",
		"turnstile_token": "bad-token",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("login invalid token = %d %s, want 403", resp.StatusCode, data)
	}
	var failCount int
	if err := testApp.Pool().QueryRow(t.Context(), `SELECT failed_login_count FROM admin_users WHERE username = 'turnstile-admin'`).Scan(&failCount); err != nil {
		t.Fatal(err)
	}
	if failCount != 0 {
		t.Fatalf("failed_login_count = %d after failed turnstile, want 0", failCount)
	}

	// Upstream siteverify 500 -> 503 (fail closed).
	upstreamStatus = http.StatusInternalServerError
	resp, data = callTS(http.MethodPost, "/api/v1/auth/login", map[string]any{
		"username":        "turnstile-admin",
		"password":        pw,
		"turnstile_token": "valid-token",
	})
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("login upstream failure = %d %s, want 503", resp.StatusCode, data)
	}
	upstreamStatus = http.StatusOK

	// Valid token + valid password -> 200.
	resp, data = callTS(http.MethodPost, "/api/v1/auth/login", map[string]any{
		"username":        "turnstile-admin",
		"password":        pw,
		"turnstile_token": "valid-token",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("login valid token = %d %s, want 200", resp.StatusCode, data)
	}

	// Passkey login begin also requires a valid Turnstile token when enabled.
	resp, data = callTS(http.MethodPost, "/api/v1/auth/passkey/login/begin", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("passkey begin missing token = %d %s, want 400", resp.StatusCode, data)
	}
	resp, data = callTS(http.MethodPost, "/api/v1/auth/passkey/login/begin", map[string]any{
		"turnstile_token": "bad-token",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("passkey begin invalid token = %d %s, want 403", resp.StatusCode, data)
	}
	resp, data = callTS(http.MethodPost, "/api/v1/auth/passkey/login/begin", map[string]any{
		"turnstile_token": "valid-token",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("passkey begin valid token = %d %s, want 200", resp.StatusCode, data)
	}
}
