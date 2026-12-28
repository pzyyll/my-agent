# Changelog

## [0.6.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.5.0...event-center-v0.6.0) (2026-12-28)


### Features

* **event-center:** add admin management APIs, SDK regen and SPA hosting ([07c1b71](https://github.com/pzyyll/my-agent/commit/07c1b7173257a810fa5cb440f5b878b7699ee6d1))
* **event-center:** add collapsible icon sidebar with Base UI tooltips ([a27d53c](https://github.com/pzyyll/my-agent/commit/a27d53c795667763e35b7305857086d21d42c36f))
* **event-center:** add optional Cloudflare Turnstile verification on login ([caf576d](https://github.com/pzyyll/my-agent/commit/caf576d1700e87944735af726cb34927855b91b1))
* **event-center:** add unified press animation to all buttons ([ed953b0](https://github.com/pzyyll/my-agent/commit/ed953b0ce2d094ee67b21e94f21f6d5ba0834b29))
* **event-center:** add web admin auth with TOTP, recovery codes and Passkey ([73b0a9c](https://github.com/pzyyll/my-agent/commit/73b0a9c2fd8f900e21784d32a5f0b684580bf338))
* **event-center:** build M7 Web Admin UI with bumblebee/sunset themes ([6c82fb6](https://github.com/pzyyll/my-agent/commit/6c82fb6be4d5c8d78337a28c136e50e6b41a69a9))


### Bug Fixes

* **event-center:** align shell chrome, fix active nav and audit request_id ([08b0deb](https://github.com/pzyyll/my-agent/commit/08b0debfcf860170256cd7ee618dbc9619235fc1))
* **event-center:** default Web Admin UI to flat style (--depth: 0) ([d19f195](https://github.com/pzyyll/my-agent/commit/d19f19598bdf44be8248bec4d99be79fa5085493))
* **event-center:** track web src/lib files ignored by root .gitignore ([07bde60](https://github.com/pzyyll/my-agent/commit/07bde603a421827b0aac3b7ea9f22b6aae041345))
* **event-center:** use opacity hover feedback for solid buttons and active nav ([7244299](https://github.com/pzyyll/my-agent/commit/7244299000c98973f54a3a464f1b017389baecba))
* **event-center:** vertically center badge and button labels ([dc7dfc6](https://github.com/pzyyll/my-agent/commit/dc7dfc64a3307d084e8f511a683737b41c5dd3ca))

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
