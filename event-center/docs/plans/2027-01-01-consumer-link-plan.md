# Event Center 订阅链接与有限自管理实现计划

**目标：** 会话只需一次性订阅链接即可配对、接收消息、查看和暂停、恢复、取消自身订阅。管理 API Key 只在管理端配置，不进入会话投递路径。

**输入：** Julian 确认的权限矩阵，基线 `e735b3b`，`api/openapi.yaml` 和 `docs/plans/2027-01-01-go-mcp-plan.md`。以下路径相对 `event-center/`。

**假设与边界：**

- 一条连接绑定一个 Consumer，自动涵盖以后加入的订阅。一个目标一个 Consumer；同队列的多个接收方会竞争领取，不能当作广播。一个会话最多一个当前绑定。不要重复分配相同队列给多个会话。
- 管理端为 Web 管理员或持完整管理权限的 MCP 客户端。签发比普通订阅读写权限敏感：可间接取得消费和删除能力，不能仅凭 `consumers:write` 签发。旧管理 API、管理 Key 和其他服务端插件的 Provider 合约保持兼容。已配置的独立 Provider 兼容路径可继续使用原凭据；它不得替会话授权、传递密钥、自动创建会话队列或充当失败回退。旧会话未配对显示待绑定，保留原 Consumer、订阅与 Vault 数据，不自动重发链接或轮换密钥。
- 本次实现本地代码、测试及使用说明。线上部署、迁移、Executor 更新、插件重载和真实凭据变更另行授权。禁止用开发或生产数据库跑测试。

**架构：** 管理端签发 10 分钟有效的一次性链接 → Pi 服务端兑换 → 单独的持久接收令牌存入 Pi Vault → 受限 Receiver API + 原有投递队列。REST、MCP、Web 共享签发和撤销逻辑。MCP 不持有长期接收令牌，不承担唤醒。

**技术栈：** Go、Gin、oapi-codegen、PostgreSQL、Goose、TypeScript SDK、React、Pi Roam Vault 和 Testcontainers。

---

## 1. 固定接口与权限

路径前缀 `/api/v1`。所有请求体严格校验，拒绝未知字段；响应沿用现有 Problem、分页和时间格式。下列 operationId 用于生成两端契约。

| 方法与路径 | operationId | 约定 |
|---|---|---|
| POST `/consumers/{id}/connections` | createConsumerConnection | 无请求体，201 `{id,consumer_id,connection_url,expires_at}`。URL 为 `<PublicBaseURL>/connect#<code>`；片段不传入 HTTP 请求路径 |
| GET `/consumers/{id}/connections` | listConsumerConnections | 200 `{items:[{id,consumer_id,status,created_at,expires_at,paired_at?,revoked_at?}]}`，状态 `pending/active/expired/revoked`，只列元数据；expires_at 仅指兑换截止 |
| DELETE `/consumers/{id}/connections/{connection_id}` | revokeConsumerConnection | 204；按两个 ID 限定，可撤销待兑换或已绑定的连接，不删订阅 |
| POST `/receiver/pair` | pairReceiver | 仅 `{code}`，200 `{connection_id,consumer_id,token}`，仅此处返回长期凭据。过期、复用、撤销或禁用均拒绝 |
| GET `/receiver` | getReceiver | 200 `{connection_id,consumer_id,name,status}`，描述当前 Consumer |
| GET `/receiver/subscriptions` | listReceiverSubscriptions | `limit,cursor`，返回 SubscriptionList，仅自身 |
| GET、PATCH、DELETE `/receiver/subscriptions/{id}` | getReceiverSubscription、patchReceiverSubscription、deleteReceiverSubscription | 详情与更新返回 Subscription，PATCH 只收必填布尔 `{enabled}`，删除 204。拒绝修改 filter、scope、归属等 |
| GET `/receiver/sources/{id}` | getReceiverSource | 仅自身订阅关联源，返回 `{source}` 摘要，不含 metadata、Webhook URL、凭据或错误 |
| GET `/receiver/deliveries` | listReceiverDeliveries | 必填 `subscription_id`，可选 `limit,cursor,status,event_id`；仅自身分页，安全投递字段，无 lease_token、原始 last_error |
| GET `/receiver/events/{id}` | getReceiverEvent | 仅存在自身投递的事件；返回 UI 需要的 `{id,type,subject?,occurred_at,received_at}`，不开放任意同源历史 |
| GET `/receiver/stream` | streamReceiver | 复用 SSE 帧与重连机制，鉴权以连接为准 |
| POST `/receiver/claim` | claimReceiver | `{limit?,wait_seconds?}` → ClaimResponse，成功领取才有租约令牌 |
| POST `/receiver/deliveries/{id}/ack`、`/receiver/deliveries/{id}/nack` | ackReceiver、nackReceiver | `{lease_token}`，NACK 另可传 `error`；返回安全投递摘要，校验归属和租约 |

- MCP 增加第 18 个工具 `manage_consumer_connection`。`{action:'create'|'list',consumer_id}` 或 `{action:'revoke',consumer_id,connection_id}`。结果与管理 API 对齐，撤销返回 `{revoked:true,connection_id}`。全管理员校验、发现和直接调用一致。不要输出连接令牌；一次性 URL 也是敏感凭据，仅在已授权签发结果中交接，避免日志和公开对话。优先用 Web 复制到插件。
- `/receiver` 除 pair 外只认独立接收 Bearer；不接受 Cookie、管理 Key、传入的 consumer_id，也不让接收凭据调用管理 API、旧消费 API 或 MCP。服务端从凭据确定目标。其他队列资源与不存在资源同为 404。签发/兑换响应 `Cache-Control: no-store`，凭据不进错误、审计、URL 查询、浏览器持久存储或工具状态。
- 身份与订阅不能只靠前端过滤。每个请求检查连接和 Consumer 状态。新的 Claim 以及长轮询每轮重新检查；撤销后现有 SSE 在下一次提示之前、最迟一个心跳内关闭。撤销不回收已接收消息，不改资源。断开只移除本地绑定和对应 Vault 引用；重新绑定需要新链接。

## 2. 实施步骤与公开测试边界

逐行为采用 `/tdd`：在约定的公开入口先运行对应测试，确认因行为缺失失败，再实现并用同一命令复跑。无匹配测试、依赖未编译、跳过、替身通过或仅 UI 隐藏都不算验收。所有命令从 `event-center/` 执行。

### P1 服务端配对与授权

- [ ] 修改 `api/openapi.yaml`，生成 `server/internal/httpapi/generated/api.gen.go` 和 `sdk/typescript/src/generated/`，不手改生成文件。新增 `server/migrations/00009_consumer_connections.sql` 和 `server/internal/store/connections.go`。随机独立码和令牌只存摘要，事务条件兑换恰好一次，撤销与兑换竞争不能恢复权限。测试从 v8 升级，既有队列不变。
- [ ] 修改 `server/internal/httpapi/router.go`、`request_validation.go`、`rate_limit.go`，新增 `handlers_connections.go`；复用管理认证并限制配对请求频率。校验错误不得回显 code/token。使用 `server/tests/integration/connections_test.go` 覆盖并发兑换、失效、禁用、跨权限、非管理员和无明文持久化。
- [ ] 红绿：`(cd server && go test ./tests/integration -run '^TestConsumerConnection' -count=1 -v)`。预期从无端点变为仅一次成功，同码其余请求均失败。

### P2 接收、查询与有限自管理

- [ ] 新增 `server/internal/httpapi/handlers_receiver.go`，修改 `stream.go`、`handlers_deliveries.go`，必要时增加具备队列条件的存储查询。复用队列、事务、事件关联和 SSE 广播，不复制新队列。读写均按绑定范围过滤，禁止先泄露跨队列详情再过滤。暂停仅停止未来匹配，取消只删除本订阅和关联投递。
- [ ] 在 `server/tests/integration/receiver_test.go` 用两消费者、同源不同规则、真实事件、跨队列投递 ID 与真实租约交叉验证。另测新订阅自动生效、重连、撤销已开流和长轮询、禁止重放/创建/改规则。红绿：`(cd server && go test ./tests/integration -run '^TestReceiver' -count=1 -v)`。拒绝后用管理端复查目标未变。

### P3 管理端签发

- [ ] 在 `server/internal/httpapi/mcp_connections.go` 实现聚合工具并更新 `mcp_server.go` 目录。`server/tests/integration/mcp_test.go` 与新增 `mcp_connections_test.go` 验证 18 项、最小权限、重复列出不泄密、跨 Consumer 撤销失败。红绿：`(cd server && go test ./tests/integration -run '^TestMCP' -count=1 -v)`。
- [ ] `web/src/routes/consumers.tsx` 提供签发、单次复制、连接状态、撤销确认和失败提示。不要把链接写入查询缓存、页面 URL 或分析事件，关窗即清除。新增 `web/tests/consumer-connections.test.tsx`，红绿：`(cd web && bun test tests/consumer-connections.test.tsx)`，再以浏览器和临时服务实测。
- [ ] 更新 `README.md`、`skills/event-center/SKILL.md`、`adapters/pi-roam/README.md`。说明会话迁移、权限、连接失效、不同目标独立队列、旧 Provider 边界和配对码交接，不再要求会话配置管理 Key。

### P4 SDK、Pi 会话与 UI

- [ ] 修改 `sdk/typescript/src/{client,stream,index}.ts`，新增 `receiver.ts` 与 `tests/receiver.test.ts`。实现链接解析、兑换、受限客户端及流式消费；仅 HTTPS（本机回环允许 HTTP），拒绝用户信息、查询参数、错误路径和重定向，禁止将凭据转发到其他来源。红绿：`(cd sdk/typescript && bun test tests/receiver.test.ts)`。同步本地依赖后再测试插件和 Web。
- [ ] 修改 `adapters/pi-roam/` 下的 `settings.server.ts`、`server.ts`、`routines.server.ts`、`routines.ts`，用每会话独立 Vault 引用与绑定记录。仅编辑者能配对、断开及管理订阅。失败不能破坏当前绑定，撤销后不再重试管理路径。旧管理令牌和旧环境变量不可启动会话消费。重启复用，切换时先停止旧循环，防止旧事件进入新会话。Provider 使用独立兼容路径，不得读会话凭据。
- [ ] `settings.tsx`、`routines-panel.tsx`、`messages.ts`：移除会话管理 Key 输入，Routines 中显示配对链接输入、状态、Consumer ID、断开和重绑；保留现有订阅详情、开关、取消及确认。页面、工具和错误永不返回接收令牌。新增平台专属 `event_connection` 工具（`status/connect/disconnect`，connect 传 `connection_url`），只操作调用会话，禁止参数指定其他会话；沿用宿主开关，不恢复旧业务工具。
- [ ] 更新 `tests/{settings,routines,delivery,tools,tool-permissions,go-e2e}.test.ts` 及页面测试。真实 Go + Pi 场景只有操作者持管理凭据，插件从干净配置开始。验证配对后只走 Receiver、重启复用、断开与重绑、拒收 NACK、投递恢复、Viewer 不可写。红绿：`(cd adapters/pi-roam && npm run test:plugin)`。

### P5 主代理独立验收与切换

- [ ] 在独立 Postgres 与真实 Go 进程上通过 HTTP/MCP 验证签发→并发兑换→限权读写→签名事件→领取与确认→撤销失效。不能只检查数据库、工具名或代理汇报。提交前记录失败、修正、复测与剩余限制。
- [ ] 运行 `mise run check`，若 Windows 任务环境不支持则执行同等生成、lint、构建和测试并记录差异。另跑 `(cd server && go test -race -count=1 ./internal/... ./tests/integration)`、`(cd adapters/pi-roam && ../node_modules/.bin/tsc --noEmit -p tsconfig.json && npm run check:plugin)`、`git diff --check`。
- [ ] 发布顺序：先服务端与 Web、核实 MCP 工具权限与 Skill，再停旧会话消费并按原 Consumer 重新配对。切换前告知未配对会话停收；不能同时启用旧消费者与新消费者抢同一队列。回退先撤销新连接，再恢复旧插件与原配置；不要自动回滚数据、删除订阅或覆盖凭据。

**阻断条件：** 跨队列成功、链接复用、令牌泄漏、撤销后继续领取、插件隐式依赖管理 Key、仅伪造客户端通过、关键回归未执行或删测掩盖失败。未验证事项必须逐项报告。
