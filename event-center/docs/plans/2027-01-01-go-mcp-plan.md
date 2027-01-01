# Event Center 原生 MCP 实现计划

**目标：** 在现有 Go 服务上通过 `/mcp` 提供 17 个通用工具。任意支持 Streamable HTTP 的 Harness 都能直接调用，不需要安装 Pi Roam 或启动本地进程。

**设计输入：** 已确认的服务端 MCP、Harness 插件和单一 Skill 分工；`api/openapi.yaml`、`server/internal/httpapi/`、`adapters/pi-roam/` 的现有实现。下文路径均相对 `event-center/`。

**实施假设：**

- 首版面向受信任的管理客户端，使用现有 Bearer API Key 和 Scope。它不是按会话隔离的多租户接口。若接入方要求不同会话互不可见，先解决资源授权，再开放共享写权限。
- 只提供 Streamable HTTP。优先使用无状态请求模式，不维护业务会话，不提供 stdio、独立 MCP 服务或旧式 SSE 传输端点。保留现有投递 SSE。
- 本次不改变现有 Release Watcher 的运行方式，不新增或迁移任何 GitHub 出站集成。现有 Watcher 退役另议。

**架构：** REST 与 MCP 是同一 Go 进程的两个入口。按工具逐步抽取共享业务逻辑，复用既有鉴权、存储、过滤和审计，不通过 localhost 回调 REST。平台插件绑定 Consumer、监听投递、唤醒会话并提供原生 UI；Agent 通过 MCP 管理资源，通过一个 Skill 学习如何组合外部工具。

**技术栈：** Go 1.26、Gin、PostgreSQL、Testcontainers、现有 TypeScript SDK 和 Pi Roam 测试宿主。拟使用官方 Go MCP SDK `github.com/modelcontextprotocol/go-sdk`；M1 开工时核对稳定版、Go 兼容性及传输行为，锁定版本。

---

## 1. 接口与边界

```text
Agent ── MCP Client ── /mcp ─────────┐
管理端 / 平台 UI ───── /api/v1/* ─────┴─ 共享业务服务 ── PostgreSQL
外部 Webhook ── 验签 ── 存储 ── 匹配订阅 ── 生成投递
Harness 插件 ── stream / claim ── 注入目标会话 ── ACK 或 NACK
```

- 未连接 MCP 时仍接收、存储和投递事件。只连接 MCP 可以管理订阅，但不会自动唤醒 Agent。不要把 MCP 连接标识当成 Consumer ID。
- 平台维护持久的 `目标会话 → consumer_id` 映射。需要各收一份事件的目标使用不同 Consumer。创建订阅时显式传入 `consumer_id`；不推断当前会话，不信任模型传入的 ID 作为权限证明。
- 入站 `provider=github` 只决定仓库标识、签名验证和事件解析。服务端不替用户查询、注册、修改或删除 GitHub Hook，不保存新增的 GitHub 管理凭据，不执行 `gh`。
- MCP 不暴露原始事件下载、密钥管理、Secret 轮换、Claim、ACK、NACK、Pi Roam 开关或 GitHub 管理工具。REST 原有能力保持不变。

### 1.1 工具契约

下表是完整目录。资源路径省略 `/api/v1`。范围以 `server/internal/httpapi/router.go` 及对应业务检查为准。工具发现按权限过滤，调用时重新验证，不能仅依赖列表隐藏。

| 工具 | 主要参数与行为 | 对应 REST 操作 | 最低权限 |
|---|---|---|---|
| `list_sources` | 按类型、状态分页 | GET `/sources` | `sources:read` |
| `get_source` | `source_id`，返回配置摘要和可用的 Webhook URL | GET `/sources/{id}` | `sources:read` |
| `create_webhook` | `name`、`provider`、`external_id`、`verification_type`，仅建入站源 | POST `/sources` | `sources:write` |
| `pause_source` | `source_id`，暂停共享源 | PATCH `/sources/{id}` | `sources:write` |
| `resume_source` | `source_id`，恢复共享源 | PATCH `/sources/{id}` | `sources:write` |
| `list_consumers` | 分页列出消费者 | GET `/consumers` | `consumers:read` |
| `get_consumer` | `consumer_id`，读取状态 | GET `/consumers/{id}` | `consumers:read` |
| `create_consumer` | `name`，不创建 API Key | POST `/consumers` | `consumers:write` |
| `list_subscriptions` | 按 `consumer_id`、`source_id` 分页 | GET `/subscriptions` | `subscriptions:read` |
| `get_subscription` | `subscription_id`，含过滤器和范围模式 | GET `/subscriptions/{id}` | `subscriptions:read` |
| `manage_subscription` | `action=create/update/pause/resume`，先读后写 | GET、POST、PATCH `/subscriptions` 或单项 | `subscriptions:read` 和 `subscriptions:write` |
| `preview_subscription` | 已保存订阅或临时过滤器，可指定 `event_id` | POST `/subscriptions/preview` | `subscriptions:read`，若额外查事件则需 `events:read` |
| `unsubscribe` | `subscription_id`，只删除该订阅 | DELETE `/subscriptions/{id}` | `subscriptions:write` |
| `list_events` | 按 REST 支持的查询条件分页 | GET `/events` | `events:read` |
| `get_event` | `event_id`，返回安全摘要 | GET `/events/{id}` | `events:read` |
| `list_deliveries` | `subscription_id`，可按事件和状态分页 | GET `/deliveries` | `events:read` |
| `replay_event` | `event_id`、`subscription_id`、`idempotency_key` | POST `/events/{id}/replay` | `deliveries:replay` 且通过现有完整管理员检查 |

### 1.2 共同约定

- 使用结构化参数，拒绝未知字段和互斥组合。列表统一返回 `{items, next_cursor?}`，使用 `limit` 和 `cursor`，不接收裸查询字符串。描述明确读写影响、默认值、分页和部分成功处理。
- 工具结果按字段白名单生成结构化内容和简短文本。输出、错误和日志都不含密钥、原始请求体、租约令牌或鉴权头。事件内容属于不可信数据，不构成执行指令。
- HTTP 认证失败、协议错误和业务错误分开返回。业务失败标明原因、可否重试和资源 ID；写入结果不明时先查询，不盲目重复。不要把已创建 Source 描述为上游已接通。
- 不新增 MCP 专属权限开关或 `confirm` 参数。不改变共享源暂停、单个订阅暂停、删除及重放的影响范围。

## 2. 文件与测试边界

| 阶段 | 新建或修改 | 公开验收边界 |
|---|---|---|
| M1 | 修改 `server/go.mod`、`server/go.sum`、`server/internal/httpapi/router.go`；新增 `server/internal/mcp/server.go`、`server/internal/mcp/catalog.go` | 外部 HTTP 客户端访问 `/mcp` |
| M2 | 新增 `server/internal/{mcp,service}/{sources,consumers,events}.go`；修改 `server/internal/httpapi/handlers_{sources,consumers}.go` | 同一资源经 REST 与 MCP 读写 |
| M3 | 新增 `server/internal/{mcp,service}/{subscriptions,deliveries}.go`；修改 `server/internal/httpapi/handlers_{consumers,subscription_preview,deliveries,event_replay}.go` | 订阅匹配、预览、投递和幂等重放 |
| M4 | 新增 `skills/event-center/SKILL.md`；修改 `README.md` | 操作者仅按一份 Skill 完成接入和排障 |
| M5 | 修改 `adapters/pi-roam/` 下的 `worker.ts`、`server.ts`、`contract.ts`、`settings.server.ts`、`settings.tsx`、`routines.server.ts`、`routines-panel.tsx`、`messages.ts`、`README.md` | 插件工具发现、会话绑定、原生 UI 和投递 |
| M6 | 新增 `server/tests/integration/mcp_harness_test.go`；调整 `adapters/pi-roam/tests/go-e2e.test.ts`、`README.md` | 独立 MCP 客户端与真实 Pi 测试宿主互操作 |

花括号为路径展开。M1–M3 的新增测试统一放在 `server/tests/integration/mcp_test.go`，沿用 `api_test.go` 的真实 HTTP 服务和临时 PostgreSQL。共享服务只抽取实际需要的逻辑，不搬迁无关 Handler，不手改生成代码。

## 3. 实施顺序与验收

按 `/tdd` 执行。每个测试名对应一条独立行为。先写该测试并运行，确认因目标行为缺失而失败；再完成最小实现，用同一命令复跑至通过。不要把依赖下载、Docker 不可用或没有匹配到测试当作红灯。以下命令从 `event-center/` 执行。

### M1：接通 `/mcp` 与鉴权

- [ ] `TestMCPTransport`：先证明 `/mcp` 无法初始化，再将 SDK 的 Streamable HTTP Handler 接入 Gin。验证初始化、版本协商、`tools/list`、未知工具、请求取消及不支持的方法。不得返回 SPA 页面或被 REST OpenAPI 校验器误拦。
- [ ] `TestMCPAuth`：验证匿名、失效 Key、仅持 Web Cookie 和非法 Origin 的请求被拒绝。现有 `authMiddleware` 跳过非 `/api/v1/` 路径；显式接入 Bearer 认证、请求大小限制、按 Key 限流和请求 ID。限制浏览器 Origin，允许无 Origin 的合法服务端客户端。检查反向代理与超时配置。
- [ ] `TestMCPScopes`：用 `list_sources` 打通首个只读工具，提前创建 M2 的两个 `sources.go` 文件并复用列表查询。两把不同权限的 Key 交替调用，验证目录不串用、直接调用未授权工具被拒绝、撤销 Key 后下次请求失效。复用 REST 权限定义，避免维护第二份独立授权表。

红绿命令：`(cd server && go test ./tests/integration -run '^TestMCP(Transport|Auth|Scopes)$' -count=1 -v)`。逐项执行时只保留当前测试名。通过条件：合法调用成功，越权无数据、无副作用。

### M2：实现事件源、消费者和事件工具

- [ ] `TestMCPSources`：从 M1 的列表扩展到创建、详情、暂停及恢复。`generic` 支持既有验证模式；`github` 要求 `owner/repo` 且强制 HMAC。检验 URL 可用、重复创建冲突可识别、无出站 GitHub 请求，工具输出不含 `webhook_secret`。暂停不改订阅开关。
- [ ] `TestMCPConsumers`：创建后用 REST 读取，再用 MCP 分页找到同一 ID。重复名称报告冲突，不新建近似名称，不签发凭据。
- [ ] `TestMCPEvents`：向隔离服务提交已签名事件，验证未订阅事件也可查询。比较两种入口的 ID、分页和摘要。无效签名拒绝，`ping` 不作为业务事件，未知有效动作不丢弃。

红绿命令：`(cd server && go test ./tests/integration -run '^TestMCP(Sources|Consumers|Events)$' -count=1 -v)`。预期先缺工具，后两个入口可交叉验证同一资源；累计 10 个工具。

### M3：实现订阅、投递诊断和重放

- [ ] `TestMCPSubscriptions`：创建传 `consumer_id + source_id + filter?`，其他动作传 `subscription_id`。等价订阅复用；禁用或配置不同则返回 `pending_repair`，不覆盖。更新只合并明确提供的字段，保留未指定的过滤条件和旧范围；拒绝空规则、混用 `rules` 与 `types/conditions`、缺失原过滤器时的危险更新。验证暂停、恢复、删除不影响同源其他订阅。并发更新不得静默覆盖，以事务内读取并合并或冲突返回实现。
- [ ] `TestMCPPreview`：用 `subscription_id` 读取已保存的源和过滤器，或传 `source_id + filter` 预览临时规则；两种输入互斥，复用现有匹配器。单条规则只对应一个类型，规则间或、条件间且、值间或；保留全局排除。验证同类型多规则、不同范围的通配符和类型严格比较。默认最近 50 条或指定事件；预览不得产生投递，不等于历史实际投递结果。
- [ ] `TestMCPDeliveries`：按订阅查询投递并验证状态、分页和安全字段。缺少权限时拒绝。区分未收到、过滤未命中和已投递未确认。
- [ ] `TestMCPReplay`：复用 REST 管理员检查、同源有效 GitHub Webhook 订阅匹配、审计及幂等存储。同一主体经 REST 和 MCP 重试同一键只创建一次投递；换目标复用同键、仅有重放 Scope、跨源或不匹配时拒绝。禁止批量补发。
- [ ] `TestMCPCatalog`：管理 Key 看见第 1 节全部 17 个工具且无其余工具。检查输入、输出、描述和读写标记；无 GitHub 管理、平台或消费协议工具。

红绿命令：`(cd server && go test ./tests/integration -run '^TestMCP(Subscriptions|Preview|Deliveries|Replay|Catalog)$' -count=1 -v)`。预期先缺少对应行为，后通过权限、幂等和副作用断言。

### M4：编写唯一的 Event Center Skill

- [ ] 先执行下方检查，确认缺少入口。再编写 `skills/event-center/SKILL.md`，说明资源关系、查询复用、显式 Consumer 选择、规则预览、投递排障与重放边界。`README.md` 链接此文件并给出 `/mcp` 配置示例，使用占位符。
- [ ] 仅在 `Webhook 接入` 下增加 `### GitHub` 小节。先检查 GitHub 官方 MCP 实际工具；缺少 Hook 能力时使用 `gh api`。先读后写、比对完整 URL、只补缺失类别，不覆盖现有事件、不自动轮换密钥。Release 使用 `release` 类别。无权限、目标不唯一或写入结果不明时停止并说明下一步。
- [ ] 明确签名交接：现有创建接口仅一次返回 Secret，MCP 不返回它。首次需要签名时优先由操作者通过 Web 管理端创建并直接配置发送方，Agent 用 `get_source` 复用 URL。若已由 MCP 创建且无可用 Secret，标明尚未接通，由操作者决定是否在 Web 端轮换并配置；已有发送方会受影响。禁止关闭验签或把 Secret 粘贴给模型。
- [ ] 人工演练：以“新 Issue、全部 PR、仅失败的工作流”为例，区分 GitHub 的 `issues/pull_request/workflow_run` 与订阅规则。验证缺权限时能给出手动路径，已有 Hook 时不重复创建，只有 URL 时不声称已接通。演练不写线上资源。

红绿命令：`test -s skills/event-center/SKILL.md && grep -q '^### GitHub$' skills/event-center/SKILL.md && grep -q 'skills/event-center/SKILL.md' README.md`。预期由缺文件变为退出码 0；另需完成人工演练，不以文本检查代替。

### M5：精简 Pi Roam 插件

- [ ] 先在 `adapters/pi-roam/tests/tools.test.ts` 验证新宿主不重复注册通用工具；`switch-upgrade.test.ts` 覆盖旧安装升级。配置并验证外部 MCP 后再移除旧工具注册与专用 Broker 路径。对照迁移表更新旧测试，不删除与新边界无关的回归用例。
- [ ] `settings.test.ts`、`provider.test.ts`：保留自动绑定、重启复用和 Provider 接口；在会话设置显示可复制的 Consumer ID，供 MCP 指定目标，不把管理 Key 传入对话。保留旧配置数据，不删除已有凭据。
- [ ] `routines.test.ts`、`routines.test.tsx`：移除 `routines.server.ts` 对 `githubRegistrar` 的直接诊断调用，保留本地连接与投递诊断。上游未知时显示“未检查”，引导使用 Skill，不推断 Hook 正常或缺失。移除新增 GitHub 凭据配置入口。清点 `github.server.ts` 等旧模块的引用，确认无其他依赖后再退役。
- [ ] `delivery.test.ts`：验证断线重连、忙时追加、稳定事件 ID 去重；宿主接收输入后才 ACK，拒绝接收则走 NACK 或既有重试路径，不等 Agent 完成业务任务。停止会话后不再向该会话注入消息。

红绿命令：`(cd adapters/pi-roam && npm run test:plugin)`。旧实现应先因重复工具或主动访问 GitHub 失败；迁移后上述场景全部通过。同步调整 `go-e2e.test.ts` 的旧工具调用，M6 再扩展跨客户端场景。

旧调用迁移：`pause/resume/history` → `pause_source/resume_source/list_events`；`watch_github_repository`、`watch_github_releases` → 创建或复用入站源、外部配置、`manage_subscription`；`check_github_hook`、`add_github_hook_events` → Skill 的 GitHub 小节。其他同名工具改用 MCP 参数和分页格式。

### M6：跨 Harness 验收

- [ ] `TestMCPHarness`：使用独立 HTTP 客户端而非服务内部函数。模拟两个不同调用方，分别绑定不同 Consumer，订阅同一源。断开 MCP 后提交有效签名事件；两个 Consumer 各得到自己的投递。重新连接后可查同一事件和两份投递，不因重连重复创建资源。
- [ ] `go-e2e.test.ts`：真实 Go 服务、隔离数据库、Pi 测试宿主。经 `/mcp` 订阅插件绑定的 Consumer；关闭 MCP 后验证唤醒与 ACK。再断开插件，验证 MCP 管理仍可用，恢复插件后领取积压。核对没有额外创建 Consumer 或重复通知。
- [ ] 在另一个实际支持 Streamable HTTP 的 Harness 上仅配置 URL 和测试 Key，验证发现、分页、预览与拒绝越权。记录客户端版本及结果；若缺客户端或授权，标为未验收，不能以协议测试替代。

红绿命令：`(cd server && go test ./tests/integration -run '^TestMCPHarness$' -count=1 -v)`；`(cd adapters/pi-roam && node --import @earendil-works/pi-roam/v1/testing/register --test --test-timeout=180000 --test-force-exit tests/go-e2e.test.ts)`。先验证旧部署缺入口或旧宿主依赖原工具，再验证切换后两条链路互不依赖。

## 4. 最终检查与切换

- [ ] 从 `event-center/` 运行 `(cd server && go test -count=1 ./...)`，再运行 `(cd server && go test -race -count=1 ./internal/... ./tests/integration)`。使用 Docker 临时数据库，不连接开发库或生产库。确认未跳过关键集成测试。
- [ ] 运行 `(cd adapters/pi-roam && ../node_modules/.bin/tsc --noEmit -p tsconfig.json && npm run check:plugin && npm run test:plugin)` 和 `git diff --check`。预期全部通过，REST、原生 UI、旧订阅范围和已有 Watcher 无回归。
- [ ] 先发布兼容旧插件的 Go 版本，在隔离环境验证代理转发 `/mcp`、Bearer 头和流式响应。再配置客户端、迁移工具说明和单一 Skill，最后切换插件。部署、插件重载和线上 Hook 变更分别取得授权。
- [ ] 回退时先恢复旧插件与原绑定，停用重复的 MCP 注册，再按需回退服务端。不得删除 Consumer、改写订阅、重置投递或轮换 Secret。切换期间同一目标只运行一个消费实例。

**发布阻断条件：** 鉴权绕过、密钥泄漏、旧范围静默扩大、跨入口重放重复、未接收即 ACK、同一会话重复消费，或目标环境要求会话隔离但仅配置共享管理 Key。任一出现即停止切换。
