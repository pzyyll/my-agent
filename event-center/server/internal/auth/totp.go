package auth

import (
	"crypto/rand"
	"encoding/base32"
	"io"
	"strings"
	"time"

	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

const (
	// RecoveryCodeCount is the number of one-time recovery codes issued per enrollment/regeneration.
	RecoveryCodeCount = 8
	totpPeriodSeconds = 30
)

// GenerateTOTPSecret creates a fresh RFC 6238 TOTP secret and otpauth:// URI for an admin account.
func GenerateTOTPSecret(issuer, username string) (secret, otpauthURI string, err error) {
	if issuer == "" {
		issuer = "Event Center"
	}
	key, err := totp.Generate(totp.GenerateOpts{
		Issuer:      issuer,
		AccountName: username,
		Period:      totpPeriodSeconds,
		Digits:      otp.DigitsSix,
		Algorithm:   otp.AlgorithmSHA1,
	})
	if err != nil {
		return "", "", err
	}
	return key.Secret(), key.URL(), nil
}

// ValidateTOTPStep verifies code against secret allowing +/- 1 time step skew and returns the matched 30s time step.
func ValidateTOTPStep(secret, code string, now time.Time) (step int64, ok bool) {
	code = strings.ReplaceAll(strings.TrimSpace(code), " ", "")
	if len(code) != 6 {
		return 0, false
	}
	baseStep := now.UTC().Unix() / totpPeriodSeconds
	// Check -1, 0, +1 and return the earliest matching step strictly valid for replay checks.
	for _, delta := range []int64{0, -1, 1} {
		candidateStep := baseStep + delta
		t := time.Unix(candidateStep*totpPeriodSeconds, 0).UTC()
		valid, err := totp.ValidateCustom(code, secret, t, totp.ValidateOpts{
			Period:    totpPeriodSeconds,
			Skew:      0,
			Digits:    otp.DigitsSix,
			Algorithm: otp.AlgorithmSHA1,
		})
		if err == nil && valid {
			return candidateStep, true
		}
	}
	return 0, false
}

// GenerateRecoveryCodes returns count plaintext recovery codes formatted EC-XXXX-XXXX plus their SHA-256 hashes.
func GenerateRecoveryCodes(count int) (plain, hashes []string, err error) {
	if count <= 0 {
		count = RecoveryCodeCount
	}
	enc := base32.StdEncoding.WithPadding(base32.NoPadding)
	plain = make([]string, 0, count)
	hashes = make([]string, 0, count)
	for i := 0; i < count; i++ {
		buf := make([]byte, 5) // 40 bits -> 8 base32 chars
		if _, err := io.ReadFull(rand.Reader, buf); err != nil {
			return nil, nil, err
		}
		raw := enc.EncodeToString(buf)
		code := "EC-" + raw[:4] + "-" + raw[4:8]
		plain = append(plain, code)
		hashes = append(hashes, NormalizeAndHashRecoveryCode(code))
	}
	return plain, hashes, nil
}

// NormalizeAndHashRecoveryCode strips separators/case and hashes a recovery code with SHA-256.
func NormalizeAndHashRecoveryCode(code string) string {
	norm := strings.ToUpper(strings.ReplaceAll(strings.ReplaceAll(strings.TrimSpace(code), "-", ""), " ", ""))
	return HashKey("recovery:" + norm)
}
