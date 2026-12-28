package config

import (
	"encoding/base64"
	"strings"
	"testing"
)

func baseEnv(t *testing.T) {
	t.Helper()
	t.Setenv("EVENT_CENTER_MASTER_KEY", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32))))
	t.Setenv("EVENT_CENTER_DATABASE_URL", "postgres://example.invalid/eventcenter")
}

func TestRateLimitDefaults(t *testing.T) {
	baseEnv(t)
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.RequestValidationEnabled {
		t.Fatal("OpenAPI request validation should be enabled by default")
	}
	if !cfg.RateLimitEnabled || cfg.RateLimitGlobalPerMinute != 1200 || cfg.RateLimitGlobalBurst != 300 || cfg.RateLimitAPIPerMinute != 240 || cfg.RateLimitAPIBurst != 60 || cfg.RateLimitWebhookPerMinute != 300 || cfg.RateLimitWebhookBurst != 100 {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
}

func TestRateLimitCanBeDisabledOrReadFromEnvironment(t *testing.T) {
	baseEnv(t)
	t.Setenv("EVENT_CENTER_RATE_LIMIT_ENABLED", "false")
	t.Setenv("EVENT_CENTER_RATE_LIMIT_API_PER_MINUTE", "0")
	cfg, err := Load()
	if err != nil || cfg.RateLimitEnabled {
		t.Fatalf("disabled limiter should load: %v %+v", err, cfg)
	}
	t.Setenv("EVENT_CENTER_RATE_LIMIT_ENABLED", "true")
	t.Setenv("EVENT_CENTER_RATE_LIMIT_API_PER_MINUTE", "75")
	t.Setenv("EVENT_CENTER_RATE_LIMIT_API_BURST", "10")
	cfg, err = Load()
	if err != nil || cfg.RateLimitAPIPerMinute != 75 || cfg.RateLimitAPIBurst != 10 {
		t.Fatalf("environment values not loaded: %v %+v", err, cfg)
	}
}

func TestRateLimitRejectsInvalidEnabledSettings(t *testing.T) {
	baseEnv(t)
	t.Setenv("EVENT_CENTER_RATE_LIMIT_ENABLED", "true")
	t.Setenv("EVENT_CENTER_RATE_LIMIT_WEBHOOK_BURST", "0")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "rate limit settings") {
		t.Fatalf("want validation error, got %v", err)
	}
}

func TestTurnstileOptionalAndPairedConfig(t *testing.T) {
	baseEnv(t)
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TurnstileEnabled() || cfg.TurnstileSiteKey != "" || cfg.TurnstileSecretKey != "" {
		t.Fatalf("turnstile should be disabled by default: %+v", cfg)
	}

	t.Setenv("EVENT_CENTER_TURNSTILE_SITE_KEY", "site-key-only")
	t.Setenv("EVENT_CENTER_TURNSTILE_SECRET_KEY", "")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "TURNSTILE") {
		t.Fatalf("want error when only site key is set, got %v", err)
	}

	t.Setenv("EVENT_CENTER_TURNSTILE_SITE_KEY", "")
	t.Setenv("EVENT_CENTER_TURNSTILE_SECRET_KEY", "secret-only")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "TURNSTILE") {
		t.Fatalf("want error when only secret key is set, got %v", err)
	}

	t.Setenv("EVENT_CENTER_TURNSTILE_SITE_KEY", "0x4AAAAAAA")
	t.Setenv("EVENT_CENTER_TURNSTILE_SECRET_KEY", "0x4BBBBBBB")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.TurnstileEnabled() {
		t.Fatal("expected TurnstileEnabled() == true")
	}
	if cfg.TurnstileVerifyURL != "https://challenges.cloudflare.com/turnstile/v0/siteverify" {
		t.Fatalf("unexpected default verify url: %q", cfg.TurnstileVerifyURL)
	}

	t.Setenv("EVENT_CENTER_TURNSTILE_VERIFY_URL", "https://challenges-cn.com/turnstile/v0/siteverify/")
	cfg, err = Load()
	if err != nil || cfg.TurnstileVerifyURL != "https://challenges-cn.com/turnstile/v0/siteverify" {
		t.Fatalf("expected trimmed custom verify url, got err=%v url=%q", err, cfg.TurnstileVerifyURL)
	}
}
