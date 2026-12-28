# Changelog

## [0.6.0](https://github.com/pzyyll/my-agent/compare/event-center-v0.5.0...event-center-v0.6.0) (2026-12-28)


### Features

* **Web Admin 管理后台:** Event Center 现在由服务端同源托管浏览器管理后台（`EVENT_CENTER_WEB_DIR`，官方镜像已内置 `/usr/share/event-center/web`；直接运行二进制时需将其指向 `web/dist` 构建产物）。后台覆盖 Dashboard 概览、Sources（暂停/恢复、归档、校验 Webhook、轮换签名密钥、编辑 Watcher 规则并手动检查）、Consumers 与 Consumer Key 签发、Subscriptions、Events（CloudEvent、Payload 与关联 Deliveries）、Deliveries、Dead Letters（单条与批量重放）、API Keys、Audit Logs 以及只读的系统设置；Webhook 签名密钥、新建 API Key 等敏感值仅展示一次。界面提供 Light（bumblebee）与 Dark（sunset）两套主题，默认跟随系统，可在 Settings 固定为 System/Light/Dark 或用顶栏按钮快速切换；Depth 立体质感默认关闭（扁平风格），可在 Settings 中开启；侧边栏可收起为图标栏并带悬停提示，按钮带统一按压动效。用 `event-center/deploy/compose.yaml` 构建镜像时，构建上下文已改为 `event-center` 目录。(6c82fb6, 08b0deb, a27d53c, d19f195, 7244299, ed953b0, dc7dfc6, 07bde60, 316ea81)
* **管理员账号与 2FA / Passkey 登录:** 新增独立于 API Key 的管理员账号：空库时在浏览器打开 `/setup` 创建首个管理员（创建后该页永久关闭，再次提交返回 409），也可用 `event-center admin create-user --username <u> --password-stdin` 通过 CLI 创建。在 `/login` 用用户名或邮箱加密码登录（密码 12–128 个字符），连续 5 次失败锁定 15 分钟；未登录的登录类接口按客户端 IP 单独限流（默认 30 次/分钟、突发 15，可用 `EVENT_CENTER_RATE_LIMIT_AUTH_PER_MINUTE` 与 `EVENT_CENTER_RATE_LIMIT_AUTH_BURST` 调整）。会话使用 HttpOnly Cookie 并做同源 CSRF 校验，可在 系统设置 → 安全与 2FA 中查看和吊销；修改密码会注销其他所有会话。可绑定 TOTP Authenticator（密钥由 `EVENT_CENTER_MASTER_KEY` 加密存储）并获得 8 个一次性恢复码，也可注册多个 Passkey（WebAuthn）作为第二因素或用于登录页免密直登；启用 TOTP 或注册 Passkey 后，密码登录只获得待验证会话，需再用 Authenticator 验证码、Passkey 或恢复码完成验证。Passkey 在生产环境需要 HTTPS，且 `EVENT_CENTER_PUBLIC_BASE_URL` 要与浏览器访问的源一致（可用 `EVENT_CENTER_WEBAUTHN_RP_ID` 与 `EVENT_CENTER_WEBAUTHN_RP_ORIGINS` 覆盖）。丢失 2FA 时用 `event-center admin reset-2fa --username <u>` 重置 TOTP、恢复码与 Passkey。(73b0a9c, 713f286)
* **登录可选启用 Cloudflare Turnstile 人机验证:** 同时设置 `EVENT_CENTER_TURNSTILE_SITE_KEY` 与 `EVENT_CENTER_TURNSTILE_SECRET_KEY` 后，密码登录和 Passkey 免密登录的起始请求必须通过 Turnstile 校验；只设置其中一项会导致启动失败，两项都留空则保持关闭。缺少 token 返回 400 `turnstile_required`，校验失败返回 403 `turnstile_failed`，验证服务不可用返回 503 `turnstile_unavailable`；可用 `EVENT_CENTER_TURNSTILE_VERIFY_URL` 覆盖默认的 siteverify 地址。(caf576d)
* **管理面 API 与 TypeScript SDK:** REST API 与生成的 TypeScript SDK 新增：列出和创建 API Key（`GET /api/v1/keys`、`POST /api/v1/keys`，密钥明文仅在创建时返回一次）、按 `resource` 与 `status_min` 过滤并支持游标分页的审计日志（`GET /api/v1/audit-logs`）、Dashboard 聚合数据（`GET /api/v1/overview`）、只读运行参数（`GET /api/v1/settings`，不含密钥），以及按事件过滤投递记录（`GET /api/v1/deliveries?event_id=`）。同时新增 `audit:read` 与 `settings:read` 两个 scope。(07c1b71)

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
