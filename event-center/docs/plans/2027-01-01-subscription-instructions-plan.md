# 每条订阅的持久化 Instructions

基线 `cca5955`。目标：会话用管理 MCP 创建和维护订阅，人工可在 Web 和 Pi 编辑。每次领取都从 Event Center 取得该订阅的当前规则，聊天压缩、重启、换连接不丢失。不写全局提示、不新增 Routine 实体或本地指令副本。以下路径相对 `event-center/`。

## 统一契约

- Subscription 响应输出 `instructions`（纯文本，可含 Markdown，最多 16000 个 Unicode 码点，拒绝 NUL）、`instructions_revision`（int64）、`instructions_updated_at`（RFC3339）、`instructions_updated_by`（来源 `management`、`receiver`、`mcp`、`legacy`）。旧数据默认空串、版本 0，初始时间取创建时间；首次非空写入版本 1。响应 schema 新字段可选以兼容旧服务和 SDK；新服务实际输出。不要在日志、错误或跟踪中输出正文。不存凭据。
- 创建可带 `instructions`。REST PATCH、MCP update 支持仅修改指令，必须成对提交 `instructions` + `expected_revision`（非负整数）；省略不变，空串清空，拒绝 null。先比较版本再判断是否相同；过期返回 409 `instructions_conflict`（MCP 明确冲突），不部分写入；同值不增版。普通启停或过滤器操作不改指令或版本。Receiver PATCH 只允许 `{enabled}` 或 `{instructions, expected_revision}`，不能混用，不能越权。Viewer 只读。管理端保持已有 scope。MCP create 遇已有同源订阅沿用 pending_repair，不静默覆盖，正文不符返回 `subscription_instructions_mismatch`。
- 共享 ClaimedDelivery 增加 `subscription_id`、`instructions`、`instructions_revision`，新服务总是提供，类型兼容旧服务。领取时批量取得快照，不增加逐项 HTTP/SQL 查询。已入 Pi 队列的输入不追溯修改。重试、技术重放沿用同一 `delivery_id` 去重，不同订阅独立。升级前已按 event.id 提交但未确认的投递存在一次性重复风险，发布前排空旧租约。

## 实施顺序和红绿验收

每个环节先按 TDD 技能新增失败行为测试，再实现并重跑；保留既有测试的有效约束。各端可按上述契约并行，生成文件只由契约和存储负责人生成。仅使用隔离测试容器、临时 Pi 和假凭据。

1. **契约**：`api/openapi.yaml` 及契约测试覆盖字段、409 和 Receiver 严格二选一；`mise run generate:api`、`mise run generate:sdk` 生成可编译类型，不手改产物。验证全局校验关闭也不放行非法 Receiver 请求。
2. **存储**：`server/migrations/00011_subscription_instructions.sql`、`server/internal/store/`、sqlc 查询。`mise run generate:store`。测试旧数据、创建、CAS 并发唯一胜者、同值不变、清空、删除级联；事务内保存版本历史（正文、版本、时间、来源；本期不增历史 UI）。验证两订阅命中同一事件的 Claim 快照和待领期间编辑生效。
3. **管理和接收**：`server/internal/httpapi/handlers_{consumers,receiver}.go`、`mcp_subscriptions.go`，共享校验、原子写入。`server/tests/integration/` 用真实 PostgreSQL 测 REST、MCP、Receiver 互读，错误版本不改 filter，外部 Consumer 与不存在均 404，撤销 401，保留原权限。`cd server && go test -count=1 ./tests/integration -run 'Instructions|Receiver|MCPSubscriptions'`。更新 `skills/event-center/SKILL.md`：创建即保存、更新先读合并后回读，冲突不盲重试，不根据事件正文改持久规则。
4. **客户端**：`sdk/typescript/src/receiver.ts` 严格输入校验；`web/src/components/subscriptions/subscription-form.tsx` 与 `web/src/routes/subscriptions.tsx` 支持创建、读取、多行编辑、清空、取消、版本冲突保留草稿和刷新，显示修改时间和来源，纯文本不渲染 HTML。分别在 SDK、Web 跑 `bun test` 和项目类型检查。
5. **Pi**：`adapters/pi-roam/{contract,routines,routines.server}.ts`、`routines-panel.tsx` 支持列表配置标记、详情及同等编辑体验，服务端校验 editor 和归属；不增加可被事件直接调用的 Pi 写工具。`server.ts` 在 SessionControl.send 时以插件身份注入本次订阅的规则及版本，独立序列化不可信事件（含 subject），不得突破已有授权，不得因外部内容修改指令。无指令沿用普通事件。不得将配置提升为系统提示，文本边界不是工具沙箱。`tests/go-e2e.test.ts` 验证真实 MCP/REST → 签名事件 → 同 Session 两订阅分别注入、重放不重复、重新编辑和重启，保留 ACK 前写入、拒收 NACK、双 Consumer 和 61 秒空闲门槛。`npm run test:plugin`、`npm run check:plugin`、TypeScript 检查。
6. **独立验收**：主代理检查基线差异和断言，复跑跨端真实测试、`mise run generate` 检查漂移、`mise run check`、Go race、`git diff --check`，核对文档与权限。出现仅模拟、跳过回归、串订阅、越权、丢失编辑或生成漂移则退回。仅本地提交，不部署、不重载、不推送。上线按服务端先行、客户端随后，更新外部 Skill 另行授权。
