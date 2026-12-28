# Implementation Plan — Event Center M7 Web Admin

**Goal:** 为 Event Center 构建带标准账号密码 + 2FA（Authenticator TOTP / Passkey WebAuthn / Recovery Codes）认证的 Web 管理后台，补齐所需管理面 API，并以单容器镜像同源部署。

**Inputs:**
- [2026-12-28-event-center-plan.md](./2026-12-28-event-center-plan.md)（第 2.2 节、第 10 节、第 12 节、第 15 节）
- [2026-12-29-event-center-m7-web-admin-prototype.html](./2026-12-29-event-center-m7-web-admin-prototype.html)（已制作的可交互 UI 原型，含全部 13 个管理视图及 `/setup`、`/login`、`/login/mfa` 认证流程预览）
- 已确认决策：`1-B`（空库一次性 `/setup` + `event-center admin create-user` CLI）、`2-B`（Passkey 同时支持 2FA 与免密直登）、`3-A`（单 Docker 镜像内打包 `web/dist`，由 Go Gin 同源托管）
- 当前服务端契约与实现：[openapi.yaml](../../event-center/api/openapi.yaml)、[router.go](../../event-center/server/internal/httpapi/router.go)、[auth.go](../../event-center/server/internal/auth/auth.go)、[Dockerfile](../../event-center/server/Dockerfile)

**Assumptions:**
- Web Admin 面向单人/小团队自托管场景，只提供管理员角色，不做多租户或细粒度 RBAC，且不开放公开注册。
- 实施前会核实并锁定前端依赖（尤其 TypeScript 6 vs 7 与 Rsbuild / TanStack Router / Hey API 的稳定兼容性）以及 `github.com/pquerna/otp`、`github.com/go-webauthn/webauthn`、`@simplewebauthn/browser` 的当前稳定版本。
- 单镜像通过配置项 `EVENT_CENTER_WEB_DIR` 挂载静态构建产物（Docker 镜像内置 `/usr/share/event-center/web`），从而保持本地 `go test ./...` 不强依赖预先构建前端。
- M6 遗留的 DSH Adapter 不在本次 M7 范围内。
- UI 视觉与主题基线以 [2026-12-29-event-center-m7-web-admin-prototype.html](./2026-12-29-event-center-m7-web-admin-prototype.html) 为准（Light 采用 `bumblebee`，Dark 采用 `sunset`）。

**Architecture:** 服务端保持模块化单体，新增 `admin_users` / `admin_sessions` / `admin_recovery_codes` / `admin_webauthn_credentials` / `admin_webauthn_challenges` 表，与现有程序级 `Bearer API Key` 形成双轨鉴权：Web 端使用 `HttpOnly` Cookie Session（`mfa_pending` 与 `full` 两阶段隔离）加同源 CSRF 校验，并拒绝访问消费者数据面接口（`/deliveries/{claim,ack,nack}`）。所有新增接口先更新 OpenAPI 契约，生成 Go Strict Server、sqlc 与 Hey API TypeScript SDK，再由 `event-center/web` 的 React + TanStack Router + TanStack Query + Base UI 应用消费，最终经多阶段 Dockerfile 打入单镜像。

**Tech Stack:**
- **Backend:** Go 1.27, Gin, oapi-codegen Strict Server, kin-openapi, pgx/v5, sqlc, Goose, River, `golang.org/x/crypto/argon2`, `github.com/pquerna/otp`, `github.com/go-webauthn/webauthn`
- **Frontend:** Bun 1.5, React, TypeScript（实施前确认稳定版）, Rsbuild, Base UI, TanStack Router, TanStack Query, TanStack Table, TanStack Form, Zod, Tailwind CSS, `@event-center/sdk`（Hey API）, `@simplewebauthn/browser`, `qrcode`

---

## File Map

### Backend & Contract
- Modify: `event-center/api/openapi.yaml` — 新增 Auth/2FA/Passkey、API Keys 列表与创建、Audit Logs、Overview、System Settings、`deliveries?event_id=` 契约及 `cookieAuth` 定义
- Create: `event-center/server/migrations/00004_web_auth.sql` — 新增 `admin_users`、`admin_sessions`、`admin_recovery_codes`、`admin_webauthn_credentials`、`admin_webauthn_challenges` 表；扩展 `audit_logs` 记录 `actor_user_id`
- Create: `event-center/server/queries/web_auth.sql` — 管理员账号、会话、恢复码、WebAuthn 凭据与 challenge 的 sqlc 查询
- Create: `event-center/server/queries/admin_views.sql` — API Keys 列表、Audit Logs 分页筛选、Overview 统计、Deliveries 按 `event_id` 筛选的 sqlc 查询
- Create: `event-center/server/internal/store/web_auth.go` — 封装认证与 2FA 持久化方法（含事务性首用户初始化、失败计数锁定、恢复码原子消费、过期会话/challenge 清理）
- Create: `event-center/server/internal/store/admin_views.go` — 封装 Overview、Keys 列表、Audit Logs 查询方法
- Create: `event-center/server/internal/auth/password.go` — Argon2id 哈希与恒定时间校验、密码强度规则
- Create: `event-center/server/internal/auth/totp.go` — TOTP 密钥生成、AES-256-GCM 加解密复用、防重放校验、一次性恢复码生成与校验
- Create: `event-center/server/internal/auth/webauthn.go` — `go-webauthn/webauthn` 适配层（RP 配置推导、注册/2FA/免密登录编排）
- Create: `event-center/server/internal/auth/session.go` — 高熵 Session Token 生成、Cookie 签发/清除与属性控制
- Modify: `event-center/server/internal/auth/auth.go` — 扩展 `Principal` 区分 `api_key` 与 `admin_user`（含 `UserID`、`SessionID`）
- Modify: `event-center/server/internal/config/config.go` — 新增 `WebDir`、`SessionTTL`、`SessionIdleTTL`、`WebAuthnRPID`、`WebAuthnRPOrigins`、`WebAuthnRPDisplayName`、`RateLimitAuthPerMinute`、`RateLimitAuthBurst`
- Modify: `event-center/server/internal/httpapi/router.go` — 双轨认证中间件（Bearer + Cookie Session）、同源 CSRF 校验、扩展 `scopeByRoute`、静态资源与 SPA History Fallback 托管
- Modify: `event-center/server/internal/httpapi/idempotency.go` — 排除 `/api/v1/auth/*` 与 `POST /api/v1/keys` 缓存，扩展敏感字段脱敏列表（`recovery_codes`、`totp_secret`、`otpauth_uri`），支持记录 `admin_user` 审计日志
- Modify: `event-center/server/internal/httpapi/rate_limit.go` — 新增未认证 Auth/2FA 路径专用限流桶
- Create: `event-center/server/internal/httpapi/handlers_auth.go` — `/api/v1/auth/*` 全部处理器（Setup、Login、Logout、Me、Sessions、Password、TOTP、Recovery Codes、Passkey 注册/2FA/免密登录）
- Create: `event-center/server/internal/httpapi/handlers_admin.go` — `GET/POST /api/v1/keys`、`GET /api/v1/audit-logs`、`GET /api/v1/overview`、`GET /api/v1/settings`
- Modify: `event-center/server/internal/httpapi/handlers_deliveries.go` — 支持 `event_id` 过滤参数
- Modify: `event-center/server/internal/worker/worker.go` — `CleanupWorker` 增加过期 `admin_sessions` 与 `admin_webauthn_challenges` 清理
- Modify: `event-center/server/cmd/event-center/main.go` — 扩展 `event-center admin create-user --username <u> --password-stdin` 与 `reset-2fa --username <u>`（防锁死运维逃生口）
- Test: `event-center/server/tests/integration/web_auth_test.go` — Setup、密码登录、锁定、Cookie Session、CSRF、Consumer 隔离、TOTP + 恢复码、Passkey 注册/2FA/免密登录集成测试
- Test: `event-center/server/tests/integration/admin_api_test.go` — Keys 列表/创建、Audit Logs、Overview、Settings、Deliveries `event_id` 过滤、SPA 回退测试

### Frontend (`event-center/web/`)
- Create: `event-center/web/package.json`、`rsbuild.config.ts`、`tsconfig.json` — 前端工程与 Rsbuild 配置（开发期代理 `/api`、`/healthz`、`/readyz` 到 `:8080`）
- Create: `event-center/web/src/lib/api.ts` — 配置 `@event-center/sdk`（`credentials: "include"`、同源自定义头 `X-Requested-With: fetch`、RFC 9457 Problem 解析、401 统一跳转）
- Create: `event-center/web/src/lib/auth.tsx` — 当前会话 Query、路由鉴权守卫（未初始化 → `/setup`；未登录 → `/login`；`mfa_pending` → `/login/mfa`）
- Create: `event-center/web/src/components/ui/*` — 基于 Base UI + Tailwind 封装的通用基础组件（Button、Dialog、Drawer、Select、Switch、Tabs、Toast、DataTable、SecretRevealModal、ProblemAlert）
- Create: `event-center/web/src/components/layout/AppShell.tsx` — 管理后台侧边栏导航、健康状态徽标、账号菜单与登出
- Create: `event-center/web/src/routes/setup.tsx` — 首次管理员初始化页
- Create: `event-center/web/src/routes/login.tsx` — 账号密码登录 + Passkey 免密登录 + 2FA 验证（TOTP / Passkey / Recovery Code）
- Create: `event-center/web/src/routes/index.tsx` — Dashboard（`/`）
- Create: `event-center/web/src/routes/sources/index.tsx` & `$sourceId.tsx` — Sources 列表与详情（Webhook 验证/轮换密钥、Watcher 规则/手动触发）
- Create: `event-center/web/src/routes/consumers.tsx` — Consumers 管理与签发 Consumer Key
- Create: `event-center/web/src/routes/subscriptions.tsx` — Subscriptions 列表、创建与过滤规则表单
- Create: `event-center/web/src/routes/events/index.tsx` & `$eventId.tsx` — Events 列表与详情（CloudEvent + Payload + 关联 Deliveries）
- Create: `event-center/web/src/routes/deliveries.tsx` & `dead-letters.tsx` — Deliveries 列表、Dead Letter 专页与单条/批量重放
- Create: `event-center/web/src/routes/settings/index.tsx`、`api-keys.tsx`、`audit.tsx`、`security.tsx` — 系统设置、API Keys、Audit Logs、安全设置（改密、TOTP 绑定/解绑、恢复码、Passkey 设备管理、活跃会话管理）
- Test: `event-center/web/tests/*.test.tsx` — 关键交互测试（认证守卫、URL Search Params 过滤分页、一次性密钥弹窗、死信重放、2FA 绑定表单）

### Build & Deployment
- Modify: `event-center/server/Dockerfile` — 改为三阶段构建（Bun 构建 SDK + Web → Go 构建 Server → Alpine 非 root 运行时含静态目录）
- Modify: `event-center/deploy/compose.yaml`、`event-center/deploy/.env.example` — 调整构建上下文至 `..` 并补充 WebAuthn / Web 配置项说明
- Modify: `event-center/mise.toml` — 新增 `lint:web`、`test:web`、`build:web`、`dev:web`，并接入 `mise run check`

---

## UI 原型与主题规范

可交互原型文件：[2026-12-29-event-center-m7-web-admin-prototype.html](./2026-12-29-event-center-m7-web-admin-prototype.html)

### 覆盖视图

- **管理后台（13 个视图）**：Dashboard（`/`）、Sources（`/sources`）、Source Detail（`/sources/$sourceId`）、Consumers（`/consumers`）、Subscriptions（`/subscriptions`）、Events（`/events`）、Event Detail（`/events/$eventId`）、Deliveries（`/deliveries`）、Dead Letters（`/dead-letters`）、API Keys（`/settings/api-keys`）、Audit Logs（`/settings/audit`）、安全与 2FA（`/settings/security`）、Settings（`/settings`）。
- **认证全屏流程预览**：`/setup`、`/login`（密码 + Passkey 一键免密登录）、`/login/mfa`（Authenticator / Passkey / 恢复码三标签）。
- **关键交互模式**：一次性密钥弹窗 `SecretRevealModal`（关闭即清内存）、本地 SVG 二维码绑定 TOTP 与 8 个恢复码、死信勾选批量重放、右侧「色板」令牌抽屉与 Depth 质感实时开关。

### 主题切换与圆角质感

- 默认跟随系统配色，使用 `<meta name="color-scheme" content="light dark">` + CSS `light-dark()` 与防闪烁内联脚本。
- `/settings` 提供 `System / Light / Dark` 三态选择；顶部栏提供面向运维/开发用户的快捷双态切换按钮。
- 几何与质感基线：`--radius-selector: 1rem`、`--radius-field: 0.5rem`、`--radius-box: 1rem`、`--size-selector: 0.25rem`、`--size-field: 0.25rem`、`--border: 1px`、`--depth: 1`、`--noise: 0`。
- 无障碍与响应约束：所有状态标签同时使用图标 + 文本 + 颜色；表格使用容器查询在窄屏自动堆叠为卡片；模态弹窗使用原生 `<dialog>`；最小字号保持 `12px`（`text-xs`）。

### Light 主题参考令牌（`bumblebee`）

```css
@plugin "daisyui/theme" {
  name: "bumblebee";
  default: false;
  prefersdark: false;
  color-scheme: "light";
  --color-base-100: oklch(100% 0 0);
  --color-base-200: oklch(97% 0 0);
  --color-base-300: oklch(92% 0 0);
  --color-base-content: oklch(20% 0 0);
  --color-primary: oklch(85% 0.199 91.936);
  --color-primary-content: oklch(42% 0.095 57.708);
  --color-secondary: oklch(75% 0.183 55.934);
  --color-secondary-content: oklch(40% 0.123 38.172);
  --color-accent: oklch(0% 0 0);
  --color-accent-content: oklch(100% 0 0);
  --color-neutral: oklch(37% 0.01 67.558);
  --color-neutral-content: oklch(92% 0.003 48.717);
  --color-info: oklch(74% 0.16 232.661);
  --color-info-content: oklch(39% 0.09 240.876);
  --color-success: oklch(76% 0.177 163.223);
  --color-success-content: oklch(37% 0.077 168.94);
  --color-warning: oklch(82% 0.189 84.429);
  --color-warning-content: oklch(41% 0.112 45.904);
  --color-error: oklch(70% 0.191 22.216);
  --color-error-content: oklch(39% 0.141 25.723);
  --radius-selector: 1rem;
  --radius-field: 0.5rem;
  --radius-box: 1rem;
  --size-selector: 0.25rem;
  --size-field: 0.25rem;
  --border: 1px;
  --depth: 1;
  --noise: 0;
}
```

### Dark 主题参考令牌（`sunset`）

```css
@plugin "daisyui/theme" {
  name: "sunset";
  default: false;
  prefersdark: false;
  color-scheme: "dark";
  --color-base-100: oklch(22% 0.019 237.69);
  --color-base-200: oklch(20% 0.019 237.69);
  --color-base-300: oklch(18% 0.019 237.69);
  --color-base-content: oklch(77.383% 0.043 245.096);
  --color-primary: oklch(74.703% 0.158 39.947);
  --color-primary-content: oklch(14.94% 0.031 39.947);
  --color-secondary: oklch(72.537% 0.177 2.72);
  --color-secondary-content: oklch(14.507% 0.035 2.72);
  --color-accent: oklch(71.294% 0.166 299.844);
  --color-accent-content: oklch(14.258% 0.033 299.844);
  --color-neutral: oklch(26% 0.019 237.69);
  --color-neutral-content: oklch(70% 0.019 237.69);
  --color-info: oklch(85.559% 0.085 206.015);
  --color-info-content: oklch(17.111% 0.017 206.015);
  --color-success: oklch(85.56% 0.085 144.778);
  --color-success-content: oklch(17.112% 0.017 144.778);
  --color-warning: oklch(85.569% 0.084 74.427);
  --color-warning-content: oklch(17.113% 0.016 74.427);
  --color-error: oklch(85.511% 0.078 16.886);
  --color-error-content: oklch(17.102% 0.015 16.886);
}
```

### 实测对比度说明（OKLCH → sRGB WCAG）

- **`sunset`（Dark）**：所有语义前/背景组合均在 `7.37:1` – `12.62:1`，满足 AA / AAA。
- **`bumblebee`（Light）**：`base-content`（`18.10:1`）、`primary`（`5.53:1`）、`success`（`5.09:1`）、`warning`（`5.24:1`）达标；以下 3 组原始前景色在小字号下低于 AA `4.5:1`：`secondary`（`4.09:1`）、`info`（`4.27:1`）、`error`（`3.54:1`）。原型中暂保持原始值，待正式进入 Task 7 前确认是否微调。

---

## Seams

- **Seam 1 (`admin_users` Setup & CLI):** `GET /api/v1/auth/setup/status`、`POST /api/v1/auth/setup` 与 `event-center admin create-user` — 验证空库一次性初始化、并发重复初始化拒绝（409）、非空库永久关闭 `/setup`。
- **Seam 2 (Password Login, Session Cookie, CSRF & Isolation):** `POST /api/v1/auth/login`、`GET /api/v1/auth/me`、`POST /api/v1/auth/logout`、`GET/DELETE /api/v1/auth/sessions` 与带 Cookie 访问 `/api/v1/*` — 验证密码哈希校验、锁定退避、`HttpOnly` Cookie 鉴权、跨站写请求 CSRF 拒绝、拒绝消费数据面接口。
- **Seam 3 (TOTP Authenticator & Recovery Codes):** `POST /api/v1/auth/mfa/totp/{begin,confirm,disable}`、`POST /api/v1/auth/mfa/totp/verify`、`POST /api/v1/auth/mfa/recovery/{verify,regenerate}` — 验证两阶段登录隔离（`mfa_pending` 无法访问业务 API）、TOTP 加密落库与防重放、一次性恢复码消费与高敏操作 Step-up 校验。
- **Seam 4 (Passkey WebAuthn — 2FA & Passwordless):** `POST /api/v1/auth/passkeys/{register/begin,register/finish}`、`GET/DELETE /api/v1/auth/passkeys`、`POST /api/v1/auth/mfa/passkey/{begin,finish}`、`POST /api/v1/auth/passkey/login/{begin,finish}` — 验证注册、作为 2FA 验证、免密直登、challenge 一次性消费与 `sign_count` 更新。
- **Seam 5 (Admin Views & Keys/Audit API):** `GET/POST /api/v1/keys`、`GET /api/v1/audit-logs`、`GET /api/v1/overview`、`GET /api/v1/settings`、`GET /api/v1/deliveries?event_id=` — 验证权限隔离、密钥脱敏、审计记录覆盖 Web 管理员操作、游标分页与准确聚合。
- **Seam 6 (Same-Origin SPA Hosting):** Gin `NoRoute` 与静态资源路由 — 验证前端路径回退 `index.html`、静态资源返回缓存头、未知 `/api/*` 与 `/hooks/*` 仍返回 RFC 9457 JSON `404`。
- **Seam 7 (Web Admin UI Routes & SDK Integration):** `event-center/web` 路由、认证守卫、URL Search Params、Base UI 交互组件 — 验证登录/2FA 流程、12+ 页面核心 CRUD 与重放、一次性密钥展示不持久化。
- **Seam 8 (Single-Image Packaging & CI Check):** `mise run check` 与 `docker compose -f deploy/compose.yaml build && up -d --wait` — 验证契约同步、前后端全量测试通过、单容器可正常访问 `/` 与 `/api/v1/auth/setup/status`。

---

## Tasks

### Phase A：后端标准用户认证、2FA 与 Passkey

#### Task 1: 认证数据库迁移、OpenAPI 契约底座与首用户初始化（Setup + CLI）
**Seam:** Seam 1（`GET /api/v1/auth/setup/status`、`POST /api/v1/auth/setup`、`event-center admin create-user`）
**Outcome:** 认证相关表结构迁移完成；空库时可通过 `/setup` 或 CLI 创建唯一初始管理员，创建后 `/setup` 立即关闭并不可重复调用。
**Files:**
- Modify: `event-center/api/openapi.yaml`、`event-center/server/cmd/event-center/main.go`、`event-center/server/internal/config/config.go`
- Create: `event-center/server/migrations/00004_web_auth.sql`、`event-center/server/queries/web_auth.sql`、`event-center/server/internal/auth/password.go`、`event-center/server/internal/store/web_auth.go`、`event-center/server/internal/httpapi/handlers_auth.go`
- Test: `event-center/server/tests/integration/web_auth_test.go`

**Steps:**
- [ ] **Red:** 在 `web_auth_test.go` 编写 `TestAdminSetupOnce`：断言空库 `GET /api/v1/auth/setup/status` 返回 `needs_setup: true`；`POST /api/v1/auth/setup` 创建管理员后返回 `201` 并下发 Session Cookie；再次调用 `POST /api/v1/auth/setup` 返回 `409` 且状态变为 `needs_setup: false`。
- [ ] **Green:** 编写 `00004_web_auth.sql` 与 `web_auth.sql`，在 `openapi.yaml` 声明 Setup 契约，运行 `mise run generate:api` 与 `mise run generate:store`；实现 Argon2id 密码哈希（`password.go`）、事务锁防并发双创建的 `CreateInitialAdminUser`、`handlers_auth.go` 中的 Setup 处理器，以及 `main.go` 中的 `event-center admin create-user` 与 `reset-2fa` 子命令。

**Validation:**
- Run (red): `cd event-center/server && go test ./tests/integration -run TestAdminSetupOnce -count=1`（预期失败：路由与表不存在）
- Run (green): `cd event-center/server && go test ./tests/integration -run TestAdminSetupOnce -count=1`（预期 PASS）

---

#### Task 2: 账号密码登录、数据库 Session Cookie、CSRF 防护与权限隔离
**Seam:** Seam 2（`POST /api/v1/auth/login`、`GET /api/v1/auth/me`、`POST /api/v1/auth/logout`、`GET/DELETE /api/v1/auth/sessions`、`POST /api/v1/auth/password`）
**Outcome:** 管理员可通过账号密码登录获得 `HttpOnly` Cookie Session；支持修改密码、查看与吊销活跃会话；连续错误密码触发临时锁定；跨站写请求被 CSRF 拦截；Web Session 无法调用消费接口 `/deliveries/{claim,ack,nack}`。
**Files:**
- Modify: `event-center/api/openapi.yaml`、`event-center/server/internal/auth/auth.go`、`event-center/server/internal/httpapi/router.go`、`event-center/server/internal/httpapi/rate_limit.go`、`event-center/server/internal/httpapi/idempotency.go`、`event-center/server/internal/worker/worker.go`
- Create: `event-center/server/internal/auth/session.go`
- Modify: `event-center/server/internal/httpapi/handlers_auth.go`、`event-center/server/internal/store/web_auth.go`
- Test: `event-center/server/tests/integration/web_auth_test.go`

**Steps:**
- [ ] **Red:** 编写 `TestPasswordLoginSessionAndIsolation`：覆盖正确登录拿 Cookie 访问 `GET /api/v1/sources`（200）、错误密码统一 401 且连续失败触发 429/锁定、伪造跨站 `Origin` 发 `POST` 被 403 拦截、Web Session 调用 `POST /api/v1/deliveries/claim` 返回 403、登出及吊销会话后原 Cookie 立即失效。
- [ ] **Green:** 更新 OpenAPI 与生成代码；实现 `session.go`、双轨 `authMiddleware`（Bearer 优先，其次 `ec_admin_session` Cookie + 写请求 `Origin`/同源校验）、Auth 独立限流器、Session 过期清理加入 `CleanupWorker`，并确保登录/登出/改密写入脱敏 `audit_logs`。

**Validation:**
- Run (red): `cd event-center/server && go test ./tests/integration -run TestPasswordLoginSessionAndIsolation -count=1`（预期失败）
- Run (green): `cd event-center/server && go test ./tests/integration -run TestPasswordLoginSessionAndIsolation -count=1`（预期 PASS）

---

#### Task 3: TOTP Authenticator 2FA 与一次性恢复码
**Seam:** Seam 3（`/api/v1/auth/mfa/totp/*`、`/api/v1/auth/mfa/recovery/*`）
**Outcome:** 管理员可绑定/解绑 TOTP Authenticator（密钥经 `MasterKey` AES-256-GCM 加密存储），生成并重新生成一次性恢复码；开启 2FA 后密码登录仅发 `mfa_pending` 临时 Cookie，必须通过 TOTP 或恢复码后才换发正式 Session，且同窗口 TOTP 码不可重放。
**Files:**
- Modify: `event-center/server/go.mod`（引入 `github.com/pquerna/otp` 稳定版）、`event-center/api/openapi.yaml`、`event-center/server/internal/httpapi/handlers_auth.go`、`event-center/server/internal/store/web_auth.go`、`event-center/server/internal/httpapi/idempotency.go`
- Create: `event-center/server/internal/auth/totp.go`
- Test: `event-center/server/tests/integration/web_auth_test.go`

**Steps:**
- [ ] **Red:** 编写 `TestTOTPAndRecoveryCodeFlow`：覆盖 `begin` → `confirm` 绑定 TOTP 并拿回恢复码 → 重新密码登录仅获 `mfa_pending`（此时访问 `GET /api/v1/sources` 返回 401）→ 用合法 TOTP 换正式 Session → 同一 TOTP 码再次提交被拒绝 → 用恢复码登录成功且该恢复码二次使用失败 → Step-up 验证后解绑 TOTP。
- [ ] **Green:** 接入 `pquerna/otp`，复用 `auth.EncryptSecret`/`DecryptSecret` 保护 TOTP 密钥，在 `admin_users.totp_last_used_step` 记录最近消费步长防重放，实现恢复码 SHA-256 哈希落库与原子消费，并在 `sensitiveResponseKeys` 加入 `totp_secret`、`otpauth_uri`、`recovery_codes`。

**Validation:**
- Run (red): `cd event-center/server && go test ./tests/integration -run TestTOTPAndRecoveryCodeFlow -count=1`（预期失败）
- Run (green): `cd event-center/server && go test ./tests/integration -run TestTOTPAndRecoveryCodeFlow -count=1`（预期 PASS）

---

#### Task 4: Passkey（WebAuthn）注册、2FA 验证与免密直登
**Seam:** Seam 4（`/api/v1/auth/passkeys/*`、`/api/v1/auth/mfa/passkey/*`、`/api/v1/auth/passkey/login/*`）
**Outcome:** 管理员可绑定、列出、删除多个 Passkey；Passkey 既可用于密码登录后的 2FA 验证，也可在登录页一键免密直登；所有 WebAuthn challenge 持久化在 PostgreSQL 并一次性消费。
**Files:**
- Modify: `event-center/server/go.mod`（引入 `github.com/go-webauthn/webauthn` 稳定版）、`event-center/api/openapi.yaml`、`event-center/server/internal/httpapi/handlers_auth.go`、`event-center/server/internal/store/web_auth.go`
- Create: `event-center/server/internal/auth/webauthn.go`
- Test: `event-center/server/tests/integration/web_auth_test.go`

**Steps:**
- [ ] **Red:** 编写 `TestPasskeyRegisterMFAAndPasswordlessLogin`（在测试中使用软件模拟 WebAuthn 认证器生成真实 ECDSA P-256 Attestation / Assertion 响应，不绕过验签）：覆盖 Passkey 注册入库、作为密码后的 2FA 完成登录、直接使用 Passkey 免密直登、重放已消费 challenge 失败、更新 `sign_count`、以及删除 Passkey（确保当它是最后一个 2FA 手段时遵循安全规则）。
- [ ] **Green:** 实现 `auth/webauthn.go`（从 `PublicBaseURL` 自动推导 RP ID/Origin，支持环境变量覆写）、PostgreSQL `admin_webauthn_challenges` 存取与原子消费，以及完整 Passkey HTTP 处理器。

**Validation:**
- Run (red): `cd event-center/server && go test ./tests/integration -run TestPasskeyRegisterMFAAndPasswordlessLogin -count=1`（预期失败）
- Run (green): `cd event-center/server && go test ./tests/integration -run TestPasskeyRegisterMFAAndPasswordlessLogin -count=1`（预期 PASS）

---

### Phase B：管理面 API 缺口补齐与同源静态托管

#### Task 5: API Keys 列表/签发、Audit Logs、Overview、Settings 与 Deliveries `event_id` 过滤
**Seam:** Seam 5（`GET/POST /api/v1/keys`、`GET /api/v1/audit-logs`、`GET /api/v1/overview`、`GET /api/v1/settings`、`GET /api/v1/deliveries?event_id=`）
**Outcome:** 12 个 Web Admin 页面所需全部后端接口在 OpenAPI 与服务端补齐；生成的 TypeScript SDK 包含所有新接口类型与函数。
**Files:**
- Modify: `event-center/api/openapi.yaml`、`event-center/server/internal/httpapi/router.go`、`event-center/server/internal/httpapi/handlers_deliveries.go`、`event-center/server/internal/httpapi/idempotency.go`
- Create: `event-center/server/queries/admin_views.sql`、`event-center/server/internal/store/admin_views.go`、`event-center/server/internal/httpapi/handlers_admin.go`
- Test: `event-center/server/tests/integration/admin_api_test.go`

**Steps:**
- [ ] **Red:** 编写 `TestAdminManagementAPIs`：验证创建带自定义 Scopes 的管理 Key（明文仅返回一次，且 `GET /api/v1/keys` 绝不返回 `key_hash` 或明文）、`GET /api/v1/audit-logs` 返回管理操作记录且支持按资源/时间分页、`GET /api/v1/overview` 返回准确的 Sources/Consumers/Subscriptions/Deliveries 按状态计数与异常 Watcher 数、`GET /api/v1/settings` 返回非敏感运行参数（绝不泄露 `MasterKey` / `GitHubToken` / `DatabaseURL`）、`GET /api/v1/deliveries?event_id=` 准确过滤单事件投递。
- [ ] **Green:** 更新 `openapi.yaml`（含 `audit:read` / `keys:manage` / `settings:read` scope 映射），运行 `mise run generate`（同步 Go server、sqlc、Hey API SDK），实现 `admin_views.go`、`handlers_admin.go` 及 `deliveries` 过滤扩展。

**Validation:**
- Run (red): `cd event-center/server && go test ./tests/integration -run TestAdminManagementAPIs -count=1`（预期失败）
- Run (green): `cd event-center && mise run generate && mise run lint && cd server && go test ./tests/integration -run TestAdminManagementAPIs -count=1`（预期 PASS）

---

#### Task 6: Go Gin 同源静态资源托管与 SPA History Fallback
**Seam:** Seam 6（`EVENT_CENTER_WEB_DIR` 静态托管与 `NoRoute` 分流）
**Outcome:** 当配置 `EVENT_CENTER_WEB_DIR` 时，Gin 对前端路由返回 `index.html`、对 `/static/*` 等指纹资源设置长期不可变缓存，且未知 `/api/*` 与 `/hooks/*` 保持 RFC 9457 JSON `404`。
**Files:**
- Modify: `event-center/server/internal/httpapi/router.go`、`event-center/server/internal/config/config.go`
- Test: `event-center/server/internal/httpapi/spa_test.go`

**Steps:**
- [ ] **Red:** 编写 `TestSPAStaticHosting`（用 `t.TempDir()` 构造最小 `index.html` 与 `assets/app.js`）：断言 `GET /` 与 `GET /sources/123` 返回 `200 text/html`（`index.html`），`GET /assets/app.js` 返回 `200` 及缓存头，路径穿越 `GET /../secret` 返回 `404`，`GET /api/v1/unknown` 与 `POST /hooks/missing` 仍返回 `application/problem+json` `404`。
- [ ] **Green:** 在 `router.go` 实现安全的静态目录服务（防路径穿越、对 `index.html` 设置 `Cache-Control: no-cache`、对带哈希的静态资源设置 `public, max-age=31536000, immutable`）。

**Validation:**
- Run (red): `cd event-center/server && go test ./internal/httpapi -run TestSPAStaticHosting -count=1`（预期失败）
- Run (green): `cd event-center/server && go test ./internal/httpapi -run TestSPAStaticHosting -count=1`（预期 PASS）

---

### Phase C：Web Admin 前端底座与 12+ 页面

#### Task 7: 初始化 `event-center/web` 工程与基础 UI/SDK 层
**Seam:** Seam 7（`@event-center/sdk` Cookie 封装 + TanStack Router 守卫 + Base UI 基础组件）
**Outcome:** `event-center/web` 可通过 Bun + Rsbuild 启动开发服务器与生产构建；SDK 自动携带 Cookie 与同源 CSRF 头并解析 RFC 9457 Problem 错误；未初始化/未登录/待 2FA 状态正确路由重定向。
**Files:**
- Create: `event-center/web/package.json`、`event-center/web/rsbuild.config.ts`、`event-center/web/tsconfig.json`、`event-center/web/src/main.tsx`、`event-center/web/src/styles/app.css`、`event-center/web/src/lib/api.ts`、`event-center/web/src/lib/auth.tsx`、`event-center/web/src/components/layout/AppShell.tsx`、`event-center/web/src/components/ui/*`
- Test: `event-center/web/tests/auth-guard.test.tsx`

**Steps:**
- [ ] **Prep:** 核实并安装当前兼容稳定版 React、TypeScript（核对 TS 7 是否已 GA 且兼容 Rsbuild + TanStack Router；若生态尚不兼容则明确回退并向用户说明，遵循稳定版原则）、Rsbuild、Base UI、TanStack Router / Query / Table / Form、Zod、Tailwind CSS、`@simplewebauthn/browser`、`qrcode`，本地引用 `../sdk/typescript`。
- [ ] **Red:** 编写 `auth-guard.test.tsx`：断言 `needs_setup=true` 时访问 `/` 重定向到 `/setup`；未登录访问 `/sources` 重定向到 `/login`；`mfa_pending` 状态重定向到 `/login/mfa`。
- [ ] **Green:** 完成 Rsbuild 配置、迁移 [2026-12-29-event-center-m7-web-admin-prototype.html](./2026-12-29-event-center-m7-web-admin-prototype.html) 中的 `bumblebee` / `sunset` 主题令牌（`app.css`，采用 `<meta name="color-scheme">` + `light-dark()` 防闪烁切换）与 Base UI 基础组件（含 `SecretRevealModal`、`DataTable`、`ProblemAlert`）、SDK 客户端配置、TanStack Router 路由树与认证守卫。

**Validation:**
- Run (red): `cd event-center/web && bun test tests/auth-guard.test.tsx`（预期失败）
- Run (green): `cd event-center/web && bun test tests/auth-guard.test.tsx && bun run build`（预期 PASS）

---

#### Task 8: 实现 `/setup`、`/login`（密码 + Passkey 免密 + 2FA 验证）与 `/settings/security`
**Seam:** Seam 7（认证全链路 UI）
**Outcome:** 浏览器中可完成首次管理员创建、密码登录、TOTP 6 位码验证、Passkey 2FA、恢复码兜底登录、Passkey 一键免密登录，以及 `/settings/security` 内的密码修改、本地二维码绑定 TOTP、恢复码查看/重置、Passkey 增删与活跃会话管理。
**Files:**
- Create: `event-center/web/src/routes/setup.tsx`、`event-center/web/src/routes/login.tsx`、`event-center/web/src/routes/settings/security.tsx`、`event-center/web/src/components/auth/QrCode.tsx`
- Test: `event-center/web/tests/login-and-security.test.tsx`

**Steps:**
- [ ] **Red:** 编写 `login-and-security.test.tsx`：覆盖密码登录后进入 2FA 视图并切换 TOTP / Passkey / Recovery Code 标签页、Passkey 免密登录按钮调用 `@simplewebauthn/browser` 流程、TOTP 绑定本地生成 SVG 二维码并仅一次性弹窗展示恢复码。
- [ ] **Green:** 使用 TanStack Form + Zod + Base UI 实现 `/setup`、`/login`、`/settings/security` 与本地 `QrCode` 组件。

**Validation:**
- Run (red): `cd event-center/web && bun test tests/login-and-security.test.tsx`（预期失败）
- Run (green): `cd event-center/web && bun test tests/login-and-security.test.tsx`（预期 PASS）

---

#### Task 9: Dashboard（`/`）、Sources（`/sources`）与 Source Detail（`/sources/$sourceId`）
**Seam:** Seam 7（事件源管理核心闭环）
**Outcome:** Dashboard 展示健康状态、指标卡片、异常 Watcher 与最近事件；Sources 页支持 URL Search Params 过滤/游标分页、新建 GitHub/Generic Webhook 与 GitHub Release Watcher、暂停/恢复/归档；Source Detail 支持 Webhook 验签触发与一次性密钥轮换、Watcher 周期/Prerelease 修改与手动检查。
**Files:**
- Create: `event-center/web/src/routes/index.tsx`、`event-center/web/src/routes/sources/index.tsx`、`event-center/web/src/routes/sources/$sourceId.tsx`
- Test: `event-center/web/tests/sources.test.tsx`

**Steps:**
- [ ] **Red:** 编写 `sources.test.tsx`：验证筛选条件同步到 URL Search Params、创建 Webhook 后通过 `SecretRevealModal` 展示一次 `webhook_secret` 且关闭后不残留于状态/存储、轮换密钥与手动触发 Watcher 检查刷新 Query 缓存。
- [ ] **Green:** 实现 Dashboard、Sources 与 Source Detail 页面及对应 TanStack Query / Form 逻辑。

**Validation:**
- Run (red): `cd event-center/web && bun test tests/sources.test.tsx`（预期失败）
- Run (green): `cd event-center/web && bun test tests/sources.test.tsx`（预期 PASS）

---

#### Task 10: Consumers（`/consumers`）与 Subscriptions（`/subscriptions`）
**Seam:** Seam 7（消费者与订阅规则管理）
**Outcome:** 支持创建/改名/启停 Consumer 及签发 Consumer API Key（明文一次性展示）；支持按 `consumer_id` / `source_id` 过滤订阅、创建/编辑/启停/删除订阅，并用结构化表单编辑 `filter.types` 与 `filter.exclude_actors`。
**Files:**
- Create: `event-center/web/src/routes/consumers.tsx`、`event-center/web/src/routes/subscriptions.tsx`
- Test: `event-center/web/tests/consumers-subscriptions.test.tsx`

**Steps:**
- [ ] **Red:** 编写 `consumers-subscriptions.test.tsx`：验证创建 Consumer Key 的一次性展示与关闭清空、订阅白名单过滤规则（事件类型多选 + 排除作者标签）校验与提交、URL 参数过滤同步。
- [ ] **Green:** 实现 Consumers 与 Subscriptions 页面。

**Validation:**
- Run (red): `cd event-center/web && bun test tests/consumers-subscriptions.test.tsx`（预期失败）
- Run (green): `cd event-center/web && bun test tests/consumers-subscriptions.test.tsx`（预期 PASS）

---

#### Task 11: Events（`/events`、`/events/$eventId`）、Deliveries（`/deliveries`）与 Dead Letter（`/dead-letters`）
**Seam:** Seam 7（事件观测、投递排查与死信重放）
**Outcome:** Events 支持按 `source_id` / `type` 过滤与游标分页；Event Detail 展示标准化 CloudEvent + 原始 JSON Payload 与该事件的关联投递列表；Deliveries 与 Dead Letter 支持状态/订阅筛选、错误详情查看，以及单条与多选批量 Replay。
**Files:**
- Create: `event-center/web/src/routes/events/index.tsx`、`event-center/web/src/routes/events/$eventId.tsx`、`event-center/web/src/routes/deliveries.tsx`、`event-center/web/src/routes/dead-letters.tsx`
- Test: `event-center/web/tests/events-deliveries.test.tsx`

**Steps:**
- [ ] **Red:** 编写 `events-deliveries.test.tsx`：验证 Event Detail 同时渲染 CloudEvent 与关联 Deliveries、Dead Letter 页单条与勾选批量 Replay 后刷新列表状态并提示部分失败结果。
- [ ] **Green:** 实现 Events、Event Detail、Deliveries 与 Dead Letter 四个页面。

**Validation:**
- Run (red): `cd event-center/web && bun test tests/events-deliveries.test.tsx`（预期失败）
- Run (green): `cd event-center/web && bun test tests/events-deliveries.test.tsx`（预期 PASS）

---

#### Task 12: API Keys（`/settings/api-keys`）、Audit Logs（`/settings/audit`）与 Settings（`/settings`）
**Seam:** Seam 7（管理凭据、审计追踪与系统配置）
**Outcome:** API Keys 页支持查看全量 Key 元数据（含 Consumer Key 与管理 Key）、创建自定义 Scope 管理 Key（一次性展示）及二次确认撤销；Audit Logs 页支持按时间/资源/动作筛选与展开元数据；Settings 页展示服务端只读运行参数及管理端偏好（如浅/深色主题）。
**Files:**
- Create: `event-center/web/src/routes/settings/index.tsx`、`event-center/web/src/routes/settings/api-keys.tsx`、`event-center/web/src/routes/settings/audit.tsx`
- Test: `event-center/web/tests/settings.test.tsx`

**Steps:**
- [ ] **Red:** 编写 `settings.test.tsx`：验证创建管理 Key 时勾选 Scope 并仅展示一次明文、撤销 Key 触发确认框并更新状态、Audit Logs 分页与过滤参数同步到 URL。
- [ ] **Green:** 实现 API Keys、Audit Logs 与 Settings 页面。

**Validation:**
- Run (red): `cd event-center/web && bun test tests/settings.test.tsx`（预期失败）
- Run (green): `cd event-center/web && bun test tests/settings.test.tsx`（预期 PASS）

---

### Phase D：单镜像打包、工具链集成与全链路验收

#### Task 13: 单镜像 Docker 构建、`mise.toml` 集成与部署文档更新
**Seam:** Seam 8（`mise run check` + `docker compose -f deploy/compose.yaml` 单容器部署验证）
**Outcome:** 单一 Docker 镜像包含 Go 服务端与预构建 `web/dist`；非 root 只读容器可正常启动并提供 Web Admin 与 API；`mise run check` 覆盖后端、SDK、Adapter 与 Web 全量生成、lint、测试和构建。
**Files:**
- Modify: `event-center/server/Dockerfile`、`event-center/deploy/compose.yaml`、`event-center/deploy/.env.example`、`event-center/mise.toml`、`event-center/README.md`、`event-center/docs/operations/deployment.md`

**Steps:**
- [ ] 更新 `Dockerfile` 为三阶段构建（`oven/bun` 构建 `web/dist` → `golang:1.27-alpine` 构建 Go 二进制 → `alpine:3.23` 复制二进制与 `/usr/share/event-center/web`，设置 `ENV EVENT_CENTER_WEB_DIR=/usr/share/event-center/web`）。
- [ ] 更新 `deploy/compose.yaml` 构建上下文为 `..`，指定 `dockerfile: server/Dockerfile`，补充 `EVENT_CENTER_WEBAUTHN_RP_ID` / `EVENT_CENTER_WEBAUTHN_RP_ORIGINS` 可选环境变量文档。
- [ ] 更新 `mise.toml` 加入 `dev:web`、`lint:web`、`test:web`、`build:web` 并纳入 `lint` / `test` / `build` / `check`。
- [ ] 核对 `.github/workflows/event-center-release.yml` 的 Docker 构建路径是否需同步调整上下文（避免发布流水线因 `Dockerfile` 上下文变化失败）。

**Validation:**
- Run: `cd event-center && mise run check`
- Run: `cd event-center && docker compose -f deploy/compose.yaml config && docker compose -f deploy/compose.yaml build && docker compose -f deploy/compose.yaml up -d --wait`
- Expected: `mise run check` 全绿；容器健康检查通过；`GET http://localhost:8080/` 返回 `200 text/html`，`GET http://localhost:8080/api/v1/auth/setup/status` 返回 `200 application/json`。

---

## Final Validation

- Run: `cd event-center && mise run check`
- Run: `cd event-center && mise run test:race`
- Run: `cd event-center && docker compose -f deploy/compose.yaml build && docker compose -f deploy/compose.yaml up -d --wait`
- Expected: OpenAPI 契约与生成代码零 diff；Go 单元/集成/竞态测试、SDK 测试、Pi Roam Adapter 测试、Web Admin 测试与构建全部通过；单容器启动后可在真实浏览器完成 `/setup` → 绑定 TOTP 与 Passkey → 退出 → 密码+2FA 登录 & Passkey 免密登录 → 浏览与操作全部 12+ 页面。

---

## Failure Behavior

- **重复初始化 `/setup`**：并发或二次调用返回 `409 Conflict`（RFC 9457），绝不覆盖已有管理员。
- **密码或 2FA 连续失败**：返回统一 `401`（不区分用户名不存在或密码错误），超过阈值返回 `429` 并带 `Retry-After` 及临时账号锁定。
- **2FA 设备全部丢失**：优先使用一次性恢复码登录并重新配置；若恢复码也丢失，可通过宿主机执行 `event-center admin reset-2fa --username <user>` 解除 2FA 并吊销旧会话。
- **WebAuthn Origin / RP ID 不匹配**：拒绝验证并返回明确 RFC 9457 错误提示，不消耗用户凭据。
- **批量重放部分失败**：逐条报告成功与失败条目（如某条已被重放或状态冲突返回 `409`），不影响其他条目。

---

## Privacy and Security

- **密钥与凭据零泄露**：密码仅存 Argon2id 哈希；Session Token 与恢复码仅存 SHA-256 哈希；TOTP 密钥经 `MasterKey` AES-256-GCM 加密；日志、审计记录、Idempotency 缓存与前端 `localStorage`/`sessionStorage` 均不保存明文凭据。
- **两阶段会话隔离**：`mfa_pending` 临时 Cookie（5 分钟有效）严格限制只能访问 `/api/v1/auth/mfa/*`，验证通过后立即作废并轮换全新 `full` Session Cookie。
- **CSRF 与同源保护**：Cookie 认证写请求强制校验 `Origin`（回退 `Referer`）匹配 `PublicBaseURL` 且携带 `X-Requested-With: fetch`；Cookie 设 `HttpOnly`、`SameSite=Lax`，HTTPS 环境自动启用 `Secure`。
- **数据面隔离**：Web Admin Session 不含 `deliveries:consume` 权限，无法替代 Consumer 拉取或确认事件。

---

## Rollout Notes

- **零破坏升级**：新增 `00004_web_auth.sql` 仅增表及为 `audit_logs` 增加可空列 `actor_user_id`，现有 API Key、Pi Roam Adapter、Webhook 与 Watcher 行为完全不变。
- **HTTPS 与 Passkey 前提**：生产环境部署在反向代理（Nginx/Caddy/Cloudflare）后，必须启用 HTTPS 并准确设置 `EVENT_CENTER_PUBLIC_BASE_URL=https://你的域名`（浏览器 WebAuthn 仅在 `https://` 或 `http://localhost` 下可用）。
- **Docker 上下文变更**：单镜像方案会把 `Dockerfile` 的构建上下文从 `event-center/server` 调整为 `event-center`，需要同步更新 `deploy/compose.yaml` 与 `.github/workflows/event-center-release.yml`。

---

## Risks and Mitigations

- **TypeScript 7 生态兼容性风险**：主计划 2.2 标注了 TypeScript 7，但当前 SDK 使用 `typescript 6.0.3`；开工 Task 7 前先核实 TypeScript 7 与 Rsbuild、TanStack Router 插件、Hey API 的兼容状态，如存在破坏性兼容问题会先向你汇报并确认版本选择。
- **WebAuthn 测试脆弱性**：避免在测试中跳过验签逻辑，直接在集成测试中用标准 P-256 密钥生成合法 WebAuthn Attestation/Assertion，验证真实 `go-webauthn` 验签路径。
- **单镜像构建体积与耗时**：在 `Dockerfile` 中严格隔离 Bun 构建层与最终 Alpine 运行层，且 `.dockerignore` 排除 `node_modules` 与测试产物，最终运行镜像只含 Go 二进制与编译后的 `web/dist` 静态文件。

---

## Open Questions

- **Light 主题（`bumblebee`）3 组对比度微调**：在 Task 7 正式落地 `app.css` 时，是否需要将 `secondary-content`（当前 `4.09:1`）、`info-content`（`4.27:1`）和 `error-content`（`3.54:1`）略微加深至 WCAG AA `≥ 4.5:1`，还是严格保留 DaisyUI 原始色值？
