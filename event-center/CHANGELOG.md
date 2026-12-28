# Changelog

## [0.6.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.5.0...event-center-v0.6.0) (2026-12-28)


### Features

* **Web Admin console:** Event Center now serves a browser-based admin console from the same origin (`EVENT_CENTER_WEB_DIR`; the Docker image bundles it at `/usr/share/event-center/web`, and a binary run directly must point it to the `web/dist` build output). It covers the dashboard overview, sources (pause/resume, archive, webhook verification, secret rotation, watcher rule editing, and manual checks), consumers and consumer keys, subscriptions, events (CloudEvent, payload, and related deliveries), deliveries, dead letters (single and batch replay), API keys, audit logs, and read-only system settings; sensitive values such as webhook signing secrets and newly created API keys are shown only once. The UI provides Light (bumblebee) and Dark (sunset) themes that follow the system by default, with a System/Light/Dark choice in Settings and a quick toggle in the header; the Depth effect is off by default (flat style) and can be enabled in Settings; the sidebar collapses to an icon rail with tooltips, and buttons share a press animation. When you build the image with `event-center/deploy/compose.yaml`, note that the build context is now the `event-center` directory. (6c82fb6, 08b0deb, a27d53c, d19f195, 7244299, ed953b0, dc7dfc6, 07bde60, 316ea81)
* **Administrator accounts with 2FA and passkeys:** Event Center now has administrator accounts that are separate from API keys. On an empty database, open `/setup` in a browser to create the first administrator (the page then closes permanently and later submissions return 409), or create one from the CLI with `event-center admin create-user --username <u> --password-stdin`. Sign in at `/login` with your username or email and a password of 12–128 characters; five consecutive failures lock the account for 15 minutes, and unauthenticated sign-in endpoints are rate-limited per client IP (default 30 requests per minute, burst 15; adjust with `EVENT_CENTER_RATE_LIMIT_AUTH_PER_MINUTE` and `EVENT_CENTER_RATE_LIMIT_AUTH_BURST`). Sessions use HttpOnly cookies with same-origin CSRF checks and can be viewed and revoked under Settings → Security & 2FA; a password change revokes all other sessions. You can enroll a TOTP authenticator (the secret is encrypted with `EVENT_CENTER_MASTER_KEY`) and get eight single-use recovery codes, and register multiple passkeys (WebAuthn) to use as a second factor or for passwordless sign-in from the login page; after you enable TOTP or register a passkey, a password sign-in yields only a pending session until you complete it with an authenticator code, a passkey, or a recovery code. Passkeys require HTTPS in production and an `EVENT_CENTER_PUBLIC_BASE_URL` that matches the browser origin (override with `EVENT_CENTER_WEBAUTHN_RP_ID` and `EVENT_CENTER_WEBAUTHN_RP_ORIGINS`). If 2FA is lost, run `event-center admin reset-2fa --username <u>` to reset TOTP, recovery codes, and passkeys. (73b0a9c, 713f286)
* **Optional Cloudflare Turnstile on sign-in:** When both `EVENT_CENTER_TURNSTILE_SITE_KEY` and `EVENT_CENTER_TURNSTILE_SECRET_KEY` are set, password sign-in and the start of passkey sign-in require a valid Turnstile check; setting only one of the pair fails startup, and leaving both empty keeps it off. A missing token returns 400 `turnstile_required`, a failed check returns 403 `turnstile_failed`, and an unavailable verification service returns 503 `turnstile_unavailable`; `EVENT_CENTER_TURNSTILE_VERIFY_URL` overrides the default siteverify address. (caf576d)
* **Admin management API and TypeScript SDK:** The REST API and the generated TypeScript SDK now include listing and creating API keys (`GET /api/v1/keys`, `POST /api/v1/keys`; the plaintext key is returned only once at creation), audit logs filtered by `resource` and `status_min` with cursor pagination (`GET /api/v1/audit-logs`), dashboard aggregates (`GET /api/v1/overview`), read-only runtime settings without secrets (`GET /api/v1/settings`), and delivery filtering by event (`GET /api/v1/deliveries?event_id=`). Two scopes are added: `audit:read` and `settings:read`. (07c1b71)

## [0.5.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.4.0...event-center-v0.5.0) (2026-12-28)


### Features

* **event-center:** adopt sqlc-generated PostgreSQL queries with explicit transaction and lease boundaries
* **event-center:** generate TypeScript SDK and types from OpenAPI with Hey API
* **event-center:** validate API requests at runtime against the OpenAPI contract with kin-openapi

## [0.4.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.3.0...event-center-v0.4.0) (2026-12-28)


### Features

* **event-center:** add bounded application rate limiting ([e544f3a](https://github.com/pzyyll/my-agent/commit/e544f3a7ed7cc87cb89505cfed656a6f9db2fc81))

## [0.3.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.2.0...event-center-v0.3.0) (2026-12-28)


### Features

* **event-center:** auto-provision per-session monitoring and GitHub access ([1eb6031](https://github.com/pzyyll/my-agent/commit/1eb6031b3606bdd789426c6c385ef1528bd4ca08))


### Bug Fixes

* **event-center:** use built-in GitHub token then gh fallback only ([389a666](https://github.com/pzyyll/my-agent/commit/389a66604a1142e15cec55b636e444bbf41e0225))

## [0.2.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.1.0...event-center-v0.2.0) (2026-12-28)


### Features

* **event-center:** store Pi Roam connection in global Vault settings ([4a57a47](https://github.com/pzyyll/my-agent/commit/4a57a472dc9aae28dfbac7f3b351247b981b721c))


### Bug Fixes

* **event-center:** bundle Pi Roam SDK for installed plugins ([1535114](https://github.com/pzyyll/my-agent/commit/1535114f17d6af83adc4f14b1fc5f4ae0391dc9f))
