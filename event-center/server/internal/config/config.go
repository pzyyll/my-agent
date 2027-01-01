// Package config loads Event Center settings from the environment (and an optional .env) with defaults from the plan.
package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/spf13/viper"
)

// Config is the runtime configuration. Secrets come only from the environment and are never logged.
type Config struct {
	Env                       string
	HTTPAddr                  string
	DatabaseURL               string
	MasterKey                 []byte
	PublicBaseURL             string
	LeaseTTL                  time.Duration
	MaxAttempts               int
	RetryBase                 time.Duration
	RetryMax                  time.Duration
	ClaimDefaultWait          time.Duration
	ClaimMaxWait              time.Duration
	ClaimDefaultLimit         int
	ClaimMaxLimit             int
	BodyLimitBytes            int64
	ManagementBodyLimitBytes  int64
	AcknowledgedRetention     time.Duration
	GitHubAPIBaseURL          string
	GitHubToken               string
	WatcherPollInterval       time.Duration
	CleanupInterval           time.Duration
	ShutdownTimeout           time.Duration
	LogLevel                  string
	BootstrapAdminName        string
	BootstrapAdminKey         string
	RateLimitEnabled          bool
	RateLimitGlobalPerMinute  int
	RateLimitGlobalBurst      int
	RateLimitAPIPerMinute     int
	RateLimitAPIBurst         int
	RateLimitWebhookPerMinute int
	RateLimitWebhookBurst     int
	RateLimitAuthPerMinute    int
	RateLimitAuthBurst        int
	RequestValidationEnabled  bool
	WebDir                    string
	SessionTTL                time.Duration
	SessionIdleTTL            time.Duration
	MFAPendingTTL             time.Duration
	WebAuthnRPID              string
	WebAuthnRPOrigins         []string
	WebAuthnRPDisplayName     string
	TurnstileSiteKey          string
	TurnstileSecretKey        string
	TurnstileVerifyURL        string
}

// TurnstileEnabled reports whether Cloudflare Turnstile verification is active for admin login.
func (c Config) TurnstileEnabled() bool {
	return c.TurnstileSiteKey != "" && c.TurnstileSecretKey != ""
}

// Load reads configuration from environment variables prefixed EVENT_CENTER_ (plus an optional .env file).
func Load() (Config, error) {
	v := viper.New()
	v.SetEnvPrefix("EVENT_CENTER")
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()
	v.SetConfigName(".env")
	v.SetConfigType("dotenv")
	v.AddConfigPath(".")
	v.AddConfigPath("..")
	_ = v.ReadInConfig()

	v.SetDefault("env", "development")
	v.SetDefault("http_addr", ":8080")
	v.SetDefault("database_url", "")
	v.SetDefault("master_key", "")
	v.SetDefault("public_base_url", "http://localhost:8080")
	v.SetDefault("lease_ttl_seconds", 120)
	v.SetDefault("max_attempts", 8)
	v.SetDefault("retry_base_seconds", 5)
	v.SetDefault("retry_max_seconds", 1800)
	v.SetDefault("claim_default_wait_seconds", 30)
	v.SetDefault("claim_max_wait_seconds", 60)
	v.SetDefault("claim_default_limit", 10)
	v.SetDefault("claim_max_limit", 100)
	v.SetDefault("body_limit_bytes", 1<<20)
	v.SetDefault("management_body_limit_bytes", 1<<20)
	v.SetDefault("acknowledged_retention_days", 30)
	v.SetDefault("github_api_base_url", "https://api.github.com")
	v.SetDefault("github_token", "")
	v.SetDefault("watcher_poll_interval_seconds", 30)
	v.SetDefault("cleanup_interval_seconds", 3600)
	v.SetDefault("shutdown_timeout_seconds", 10)
	v.SetDefault("log_level", "info")
	v.SetDefault("bootstrap_admin_name", "")
	v.SetDefault("bootstrap_admin_key", "")
	v.SetDefault("rate_limit_enabled", true)
	v.SetDefault("rate_limit_global_per_minute", 1200)
	v.SetDefault("rate_limit_global_burst", 300)
	v.SetDefault("rate_limit_api_per_minute", 240)
	v.SetDefault("rate_limit_api_burst", 60)
	v.SetDefault("rate_limit_webhook_per_minute", 300)
	v.SetDefault("rate_limit_webhook_burst", 100)
	v.SetDefault("rate_limit_auth_per_minute", 30)
	v.SetDefault("rate_limit_auth_burst", 15)
	v.SetDefault("request_validation_enabled", true)
	v.SetDefault("web_dir", "")
	v.SetDefault("session_ttl_hours", 168)
	v.SetDefault("session_idle_hours", 24)
	v.SetDefault("mfa_pending_ttl_seconds", 300)
	v.SetDefault("webauthn_rp_id", "")
	v.SetDefault("webauthn_rp_origins", "")
	v.SetDefault("webauthn_rp_display_name", "Event Center")
	v.SetDefault("turnstile_site_key", "")
	v.SetDefault("turnstile_secret_key", "")
	v.SetDefault("turnstile_verify_url", "https://challenges.cloudflare.com/turnstile/v0/siteverify")

	cfg := Config{
		Env:                       v.GetString("env"),
		HTTPAddr:                  v.GetString("http_addr"),
		DatabaseURL:               v.GetString("database_url"),
		PublicBaseURL:             strings.TrimRight(v.GetString("public_base_url"), "/"),
		LeaseTTL:                  time.Duration(v.GetInt("lease_ttl_seconds")) * time.Second,
		MaxAttempts:               v.GetInt("max_attempts"),
		RetryBase:                 time.Duration(v.GetInt("retry_base_seconds")) * time.Second,
		RetryMax:                  time.Duration(v.GetInt("retry_max_seconds")) * time.Second,
		ClaimDefaultWait:          time.Duration(v.GetInt("claim_default_wait_seconds")) * time.Second,
		ClaimMaxWait:              time.Duration(v.GetInt("claim_max_wait_seconds")) * time.Second,
		ClaimDefaultLimit:         v.GetInt("claim_default_limit"),
		ClaimMaxLimit:             v.GetInt("claim_max_limit"),
		BodyLimitBytes:            int64(v.GetInt("body_limit_bytes")),
		ManagementBodyLimitBytes:  int64(v.GetInt("management_body_limit_bytes")),
		AcknowledgedRetention:     time.Duration(v.GetInt("acknowledged_retention_days")) * 24 * time.Hour,
		GitHubAPIBaseURL:          strings.TrimRight(v.GetString("github_api_base_url"), "/"),
		GitHubToken:               v.GetString("github_token"),
		WatcherPollInterval:       time.Duration(v.GetInt("watcher_poll_interval_seconds")) * time.Second,
		CleanupInterval:           time.Duration(v.GetInt("cleanup_interval_seconds")) * time.Second,
		ShutdownTimeout:           time.Duration(v.GetInt("shutdown_timeout_seconds")) * time.Second,
		LogLevel:                  v.GetString("log_level"),
		BootstrapAdminName:        v.GetString("bootstrap_admin_name"),
		BootstrapAdminKey:         v.GetString("bootstrap_admin_key"),
		RateLimitEnabled:          v.GetBool("rate_limit_enabled"),
		RateLimitGlobalPerMinute:  v.GetInt("rate_limit_global_per_minute"),
		RateLimitGlobalBurst:      v.GetInt("rate_limit_global_burst"),
		RateLimitAPIPerMinute:     v.GetInt("rate_limit_api_per_minute"),
		RateLimitAPIBurst:         v.GetInt("rate_limit_api_burst"),
		RateLimitWebhookPerMinute: v.GetInt("rate_limit_webhook_per_minute"),
		RateLimitWebhookBurst:     v.GetInt("rate_limit_webhook_burst"),
		RateLimitAuthPerMinute:    v.GetInt("rate_limit_auth_per_minute"),
		RateLimitAuthBurst:        v.GetInt("rate_limit_auth_burst"),
		RequestValidationEnabled:  v.GetBool("request_validation_enabled"),
		WebDir:                    strings.TrimSpace(v.GetString("web_dir")),
		SessionTTL:                time.Duration(v.GetInt("session_ttl_hours")) * time.Hour,
		SessionIdleTTL:            time.Duration(v.GetInt("session_idle_hours")) * time.Hour,
		MFAPendingTTL:             time.Duration(v.GetInt("mfa_pending_ttl_seconds")) * time.Second,
		WebAuthnRPID:              strings.TrimSpace(v.GetString("webauthn_rp_id")),
		WebAuthnRPOrigins:         splitCSV(v.GetString("webauthn_rp_origins")),
		WebAuthnRPDisplayName:     strings.TrimSpace(v.GetString("webauthn_rp_display_name")),
		TurnstileSiteKey:          strings.TrimSpace(v.GetString("turnstile_site_key")),
		TurnstileSecretKey:        strings.TrimSpace(v.GetString("turnstile_secret_key")),
		TurnstileVerifyURL:        strings.TrimRight(strings.TrimSpace(v.GetString("turnstile_verify_url")), "/"),
	}
	rawKey := v.GetString("master_key")
	if rawKey == "" {
		return Config{}, errors.New("EVENT_CENTER_MASTER_KEY is required (base64-encoded 32-byte key)")
	}
	key, err := base64.StdEncoding.DecodeString(rawKey)
	if err != nil || len(key) != 32 {
		return Config{}, fmt.Errorf("EVENT_CENTER_MASTER_KEY must be base64 of exactly 32 bytes")
	}
	cfg.MasterKey = key
	if cfg.DatabaseURL == "" {
		return Config{}, errors.New("EVENT_CENTER_DATABASE_URL is required")
	}
	if cfg.LeaseTTL <= 0 || cfg.MaxAttempts <= 0 || cfg.RetryBase <= 0 || cfg.RetryMax < cfg.RetryBase {
		return Config{}, errors.New("invalid lease/retry settings")
	}
	if cfg.RateLimitEnabled && (cfg.RateLimitGlobalPerMinute <= 0 || cfg.RateLimitGlobalBurst <= 0 || cfg.RateLimitAPIPerMinute <= 0 || cfg.RateLimitAPIBurst <= 0 || cfg.RateLimitWebhookPerMinute <= 0 || cfg.RateLimitWebhookBurst <= 0) {
		return Config{}, errors.New("rate limit settings must be positive when enabled")
	}
	if (cfg.TurnstileSiteKey == "") != (cfg.TurnstileSecretKey == "") {
		return Config{}, errors.New("both EVENT_CENTER_TURNSTILE_SITE_KEY and EVENT_CENTER_TURNSTILE_SECRET_KEY must be set when Turnstile is enabled")
	}
	if cfg.TurnstileVerifyURL == "" {
		cfg.TurnstileVerifyURL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
	}
	return cfg, nil
}

func splitCSV(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if s := strings.TrimSpace(part); s != "" {
			out = append(out, s)
		}
	}
	return out
}
