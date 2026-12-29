# Changelog

## [0.7.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.6.1...event-center-v0.7.0) (2026-12-29)


### Features

* **event-center:** expose isolated plugin consumers through a Pi Roam server contract ([31f56d8](https://github.com/pzyyll/my-agent/commit/31f56d81856f24afd30b2d050d0f297056ad7fd5))
* **event-center:** package Pi Roam provider contract for GitHub Packages ([f2291f3](https://github.com/pzyyll/my-agent/commit/f2291f398629584fe80407a51702c342bb6430ea))

## [0.6.1](https://github.com/pzyyll/my-agent/compare/event-center-v0.6.0...event-center-v0.6.1) (2026-12-28)


### Bug Fixes

* **event-center:** span header and main full width for left-right alignment ([123365b](https://github.com/pzyyll/my-agent/commit/123365baaffe0c8fb44ae50d0e2b67137f368721))

## [0.6.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.5.0...event-center-v0.6.0) (2026-12-28)


### Features

* **Web Admin console:** Event Center now serves a browser-based admin console from the same origin for managing sources, consumers, subscriptions, events, deliveries, dead letters, API keys, audit logs, and system settings. It is bundled in the server Docker image; set `EVENT_CENTER_WEB_DIR` to `web/dist` when running the binary directly, and note that the compose build context is now the `event-center` directory. (6c82fb6, 08b0deb, a27d53c, d19f195, 7244299, ed953b0, dc7dfc6, 07bde60, 316ea81)
* **Administrator accounts with 2FA and passkeys:** Create the first administrator at `/setup` or with `event-center admin create-user`, then sign in at `/login`; accounts lock for 15 minutes after five failed attempts, and sessions can be reviewed or revoked. Add a TOTP authenticator with single-use recovery codes, or register passkeys for 2FA and passwordless sign-in. Passkeys require HTTPS and `EVENT_CENTER_PUBLIC_BASE_URL` set to the browser origin; `event-center admin reset-2fa` recovers a lost second factor. (73b0a9c, 713f286)
* **Optional Cloudflare Turnstile on sign-in:** Set both `EVENT_CENTER_TURNSTILE_SITE_KEY` and `EVENT_CENTER_TURNSTILE_SECRET_KEY` to require Turnstile verification for password and passkey sign-in; setting only one fails startup, and leaving both empty keeps it off. (caf576d)
* **Admin management API and TypeScript SDK:** New endpoints and SDK types list and create API keys, read audit logs, the dashboard overview and runtime settings, and filter deliveries by event. (07c1b71)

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
