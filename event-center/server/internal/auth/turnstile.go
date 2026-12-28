package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

const DefaultTurnstileVerifyURL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"

var (
	// ErrTurnstileRequired indicates a missing or blank Turnstile response token.
	ErrTurnstileRequired = errors.New("turnstile verification token is required")
	// ErrTurnstileInvalid indicates Cloudflare rejected the Turnstile response token.
	ErrTurnstileInvalid = errors.New("turnstile verification failed")
	// ErrTurnstileUnavailable indicates the Turnstile siteverify service could not be reached or returned an error.
	ErrTurnstileUnavailable = errors.New("turnstile verification service unavailable")
)

type turnstileRequest struct {
	Secret   string `json:"secret"`
	Response string `json:"response"`
	RemoteIP string `json:"remoteip,omitempty"`
}

type turnstileResponse struct {
	Success    bool     `json:"success"`
	ErrorCodes []string `json:"error-codes"`
}

// VerifyTurnstile validates a single-use Cloudflare Turnstile token via the siteverify JSON API.
// Neither the secret nor the token is included in returned error messages.
func VerifyTurnstile(ctx context.Context, client *http.Client, verifyURL, secret, token, remoteIP string) error {
	tok := strings.TrimSpace(token)
	if tok == "" {
		return ErrTurnstileRequired
	}
	if strings.TrimSpace(verifyURL) == "" {
		verifyURL = DefaultTurnstileVerifyURL
	}
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	payload, err := json.Marshal(turnstileRequest{
		Secret:   secret,
		Response: tok,
		RemoteIP: strings.TrimSpace(remoteIP),
	})
	if err != nil {
		return fmt.Errorf("%w: encode request", ErrTurnstileUnavailable)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, verifyURL, bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("%w: build request", ErrTurnstileUnavailable)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("%w: request failed", ErrTurnstileUnavailable)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: HTTP %d", ErrTurnstileUnavailable, resp.StatusCode)
	}
	var outcome turnstileResponse
	if err := json.NewDecoder(resp.Body).Decode(&outcome); err != nil {
		return fmt.Errorf("%w: decode response", ErrTurnstileUnavailable)
	}
	if !outcome.Success {
		if len(outcome.ErrorCodes) > 0 {
			return fmt.Errorf("%w: %s", ErrTurnstileInvalid, strings.Join(outcome.ErrorCodes, ","))
		}
		return ErrTurnstileInvalid
	}
	return nil
}
