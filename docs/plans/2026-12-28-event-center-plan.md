# Event Center 第一版实现计划

**文档状态：** Draft

**版本：** V0.1

**部署环境：** Linux + Docker

**开发模式：** Contract First + TDD

---

## 1. 项目概述

### 1.1 项目定位

Event Center 是一个面向 AI Agent 的通用事件中心。

它独立运行于公网服务器，负责接收外部事件、管理事件源、维护订阅关系、持久化事件，并将事件可靠地投递给本地 Agent Harness。

Event Center 不包含大模型，不执行 AI 推理，也不依赖特定的 Agent Harness。

### 1.2 核心目标

- 支持通过 API 动态创建 Webhook URL。
- 支持 Agent 自动配置外部事件来源。
- 支持 GitHub 原生 Webhook。
- 支持通用 HTTP Webhook。
- 支持第三方 GitHub 仓库 Release 监控。
- 支持多消费者独立订阅。
- 支持离线事件缓存与恢复。
- 支持事件过滤、重试和重放。
- 支持后续接入 Web 管理后台。
- 支持 Pi Roam、DSH 等不同 Agent Harness。

### 1.3 第一版验收场景

#### 场景 A：监控自己的 GitHub 仓库

用户向 Agent 发出指令：

> 帮我监控 czllo/pi-myagent，有新 PR 和 Issue 时通知我。

预期流程：

1. Agent 查询事件中心是否已存在该仓库的事件源。
2. 如果不存在，创建新的 Webhook 入口。
3. 创建或更新订阅。
4. 经授权后，调用 GitHub API 注册 Webhook。
5. 验证 GitHub `ping` 事件。
6. 新 PR 或 Issue 到达时，事件中心保存事件。
7. 本地 Agent 接收事件并主动通知用户。

#### 场景 B：监控第三方项目 Release

用户向 Agent 发出指令：

> 帮我关注 Bun 的正式版本更新，忽略预发布版本。

预期流程：

1. Agent 创建 GitHub Release Watcher。
2. 服务端建立当前版本基线。
3. 服务端定期检查新版本。
4. 新正式版本发布时生成事件。
5. Agent 接收事件并分析更新内容。

#### 场景 C：本地电脑离线

1. 本地 Agent 停止运行。
2. 服务器持续接收事件。
3. 所有未消费事件保存在数据库中。
4. 本地 Agent 恢复运行后重新连接。
5. Agent 补收未确认事件。

#### 场景 D：通用 Webhook

用户向 Agent 发出指令：

> 创建一个用于接收 GitHub Actions 部署结果的 Webhook。

预期流程：

1. 创建 Generic Webhook。
2. 返回可配置的 HTTPS 地址。
3. 通过受保护的方式配置调用凭据。
4. GitHub Actions 发送部署结果。
5. Agent 接收并处理事件。

---

## 2. 技术选型

### 2.1 后端

以下以最近讨论的技术路线作为第一版规划基线。尚未明确确认的选型保留为建议项。

| 分类 | 技术 | 状态 |
|---|---|---|
| Language | Go | 已确认 |
| Web Framework | Gin | 已确认 |
| API Contract | OpenAPI | 建议 |
| Code Generation | oapi-codegen Strict Server | 待确认，替代此前选择的 Huma |
| API Validation | kin-openapi + Gin Middleware | 建议 |
| Database | PostgreSQL | 建议 |
| Database Driver | pgx | 建议 |
| SQL Generation | sqlc | 建议 |
| Migration | Goose | 建议 |
| Background Jobs | River | 建议 |
| GitHub SDK | go-github | 建议 |
| Event Format | CloudEvents | 建议 |
| Logging | Zap | 建议 |
| Configuration | Viper | 建议 |
| Testing | Testify + Testcontainers | 建议 |
| Deployment | Docker Compose | 已确认 |
| Task Runner | mise | 建议 |

### 2.2 前端

| 分类 | 技术 | 状态 |
|---|---|---|
| Framework | React | 已确认 |
| Language | TypeScript 7 | 已确认 |
| Build | Rsbuild | 已确认 |
| UI | Base UI | 已确认 |
| Routing | TanStack Router | 已确认 |
| Server State | TanStack Query | 已确认 |
| Table | TanStack Table | 建议 |
| Form | TanStack Form | 建议 |
| Validation | Zod | 建议 |
| Styling | Tailwind CSS | 建议 |
| API SDK | Hey API | 建议 |
| Package Manager | Bun | 建议 |

第一版优先实现后端服务，前端管理后台安排在后续阶段。

实施前需要检查所有依赖的当前稳定版本、维护状态及兼容性，尤其是 TypeScript 7、OpenAPI 版本、oapi-codegen 和 River。

### 2.3 工程原则

1. 优先采用成熟、维护活跃的第三方库。
2. 不重复实现已有的基础设施。
3. 不为尚不存在的需求引入复杂抽象。
4. 保持模块化单体架构。
5. 使用契约驱动 API 开发。
6. 数据库模型与 API 模型分离。
7. 所有可测试行为采用 TDD。
8. 所有生成代码禁止手动修改。
9. 固定工具链和依赖版本。
10. 服务端不依赖任何 Agent Harness。

---

## 3. 系统架构

### 3.1 整体架构

```mermaid
flowchart TB
    subgraph External["外部事件来源"]
        GH[GitHub Webhook]
        GA[GitHub Actions]
        API[GitHub Releases API]
        OTHER[其他 HTTP 服务]
    end

    subgraph Server["Event Center · Linux · Docker"]
        WEBHOOK[Webhook Receiver]
        WATCHER[Release Watcher]
        MGMT[Management API]
        EVENT[Event Service]
        SUB[Subscription Service]
        DELIVERY[Delivery Service]
        WORKER[River Workers]
        DB[(PostgreSQL)]

        WEBHOOK --> EVENT
        WATCHER --> EVENT
        EVENT --> DB
        EVENT --> SUB
        SUB --> DELIVERY
        DELIVERY --> DB
        WORKER --> DB
        MGMT --> DB
    end

    subgraph Local["本地客户端"]
        ROAM[Pi Roam]
        DSH[DSH]
        HUB[Agent Hub]
        SDK[Event Center SDK]
    end

    ADMIN[Web Admin]

    GH --> WEBHOOK
    GA --> WEBHOOK
    OTHER --> WEBHOOK
    WATCHER --> API

    ADMIN --> MGMT
    SDK --> MGMT
    SDK --> DELIVERY
    SDK --> ROAM
    SDK --> DSH
    SDK -.可选集成.-> HUB
```

### 3.2 模块划分

| 模块 | 职责 |
|---|---|
| Auth | API Key、身份识别、权限控制 |
| Source | 创建、配置和管理事件源 |
| Webhook | 接收外部请求及验签 |
| Watcher | 主动采集第三方事件 |
| Event | 事件标准化、持久化、去重 |
| Consumer | 管理消费客户端 |
| Subscription | 事件订阅与过滤 |
| Delivery | 投递、确认、租约、重试 |
| Worker | 后台异步任务 |
| Audit | 管理操作审计 |
| Retention | 历史数据保留与清理 |

### 3.3 控制面与数据面

#### 控制面

由 Agent、CLI 或 Web Admin 调用。

负责：

- 创建事件源。
- 配置订阅。
- 管理消费者。
- 管理凭据。
- 查询历史记录。
- 手动重放事件。

#### 数据面

负责：

- 接收 Webhook。
- 执行定时采集。
- 标准化事件。
- 匹配订阅。
- 投递事件。
- 处理消费确认。

管理接口和事件入口使用不同的身份认证策略。

---

## 4. 项目目录结构

建议建立独立项目 `event-center`，不放入现有 `agent-hub` 内部。

以下为目标项目结构，并非当前仓库中已存在的文件。

```text
event-center/
├── api/
│   ├── openapi.yaml
│   ├── paths/
│   │   ├── sources.yaml
│   │   ├── consumers.yaml
│   │   ├── subscriptions.yaml
│   │   ├── events.yaml
│   │   └── deliveries.yaml
│   └── schemas/
│       ├── source.yaml
│       ├── event.yaml
│       ├── delivery.yaml
│       └── error.yaml
│
├── server/
│   ├── cmd/
│   │   └── event-center/
│   │       └── main.go
│   ├── internal/
│   │   ├── app/
│   │   ├── config/
│   │   ├── httpapi/
│   │   │   └── generated/
│   │   ├── auth/
│   │   ├── source/
│   │   ├── webhook/
│   │   ├── watcher/
│   │   ├── event/
│   │   ├── consumer/
│   │   ├── subscription/
│   │   ├── delivery/
│   │   ├── worker/
│   │   ├── audit/
│   │   └── database/
│   │       ├── queries/
│   │       └── generated/
│   ├── migrations/
│   ├── tests/
│   │   └── integration/
│   ├── oapi-codegen.yaml
│   ├── sqlc.yaml
│   ├── go.mod
│   ├── go.sum
│   └── Dockerfile
│
├── web/                        # 后续阶段
├── sdk/                        # 客户端 SDK
│   └── typescript/
├── deploy/
│   ├── compose.yaml
│   └── .env.example
├── docs/
│   ├── plans/
│   ├── architecture/
│   └── operations/
├── mise.toml
├── .gitignore
└── README.md
```

代码生成流程：

```text
OpenAPI YAML
    ├── oapi-codegen → Go Server Interfaces
    └── Hey API      → TypeScript SDK

SQL Schema + Queries
    └── sqlc         → Go Database Access
```

---

## 5. 核心领域模型

### 5.1 实体关系

```mermaid
erDiagram
    SOURCE ||--o| WEBHOOK_ENDPOINT : configures
    SOURCE ||--o| WATCHER : configures
    SOURCE ||--o{ EVENT : produces
    SOURCE ||--o{ SUBSCRIPTION : has
    CONSUMER ||--o{ SUBSCRIPTION : owns
    SUBSCRIPTION ||--o{ DELIVERY : receives
    EVENT ||--o{ DELIVERY : generates
    CONSUMER ||--o{ API_KEY : authenticates
    DELIVERY ||--o{ DELIVERY_ATTEMPT : records
```

### 5.2 Source

事件来源的统一抽象。

| 字段 | 类型 | 说明 |
|---|---|---|
| id | UUID | 唯一标识 |
| name | Text | 显示名称 |
| kind | Text | webhook / watcher |
| provider | Text | github / generic |
| external_id | Text | 外部资源标识 |
| status | Text | 当前状态 |
| metadata | JSONB | 扩展信息 |
| created_at | Timestamp | 创建时间 |
| updated_at | Timestamp | 更新时间 |

同一个 GitHub 仓库允许存在不同类型的 Source，但不应重复创建同一种监控来源。

### 5.3 Webhook Endpoint

| 字段 | 说明 |
|---|---|
| source_id | 关联事件源 |
| public_id | Webhook URL 标识 |
| verification_type | 验签方式 |
| secret_ref | 加密密钥引用 |
| external_hook_id | GitHub Webhook ID |
| verified_at | 首次验证时间 |
| last_received_at | 最近一次请求时间 |

URL 示例：

```text
https://events.example.com/hooks/{public_id}
```

### 5.4 Watcher

| 字段 | 说明 |
|---|---|
| source_id | 关联事件源 |
| interval_seconds | 检查周期 |
| config | 采集规则 |
| cursor | 采集进度 |
| etag | GitHub 条件请求标识 |
| last_checked_at | 最近检查时间 |
| last_error | 最近一次错误 |

### 5.5 Event

| 字段 | 说明 |
|---|---|
| id | 内部事件 ID |
| source_id | 事件来源 |
| external_id | 外部事件 ID |
| type | 标准化事件类型 |
| subject | 事件对象 |
| payload | 标准化 JSON 数据 |
| occurred_at | 外部事件发生时间 |
| received_at | 接收时间 |

唯一约束：

```text
(source_id, external_id)
```

### 5.6 Consumer

代表独立的消费客户端。

```text
pi-roam-home
dsh-desktop
agent-hub-local
```

每个 Consumer 拥有独立凭据、订阅关系和消费进度。

### 5.7 Subscription

描述消费者希望接收哪些事件。

```json
{
  "consumer_id": "consumer-id",
  "source_id": "source-id",
  "enabled": true,
  "filter": {
    "types": [
      "github.issue.opened",
      "github.pull_request.opened"
    ],
    "exclude_actors": [
      "dependabot[bot]"
    ]
  }
}
```

第一版只支持结构化白名单过滤，不实现自定义脚本或任意表达式执行。

### 5.8 Delivery

每个符合订阅条件的事件生成独立投递记录。

唯一约束：

```text
(subscription_id, event_id)
```

状态机：

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Leased
    Leased --> Acknowledged: ACK
    Leased --> Retry: NACK
    Leased --> Retry: 租约过期
    Retry --> Pending: 到达重试时间
    Retry --> DeadLetter: 超过重试上限
    DeadLetter --> Pending: 手动重放
    Acknowledged --> [*]
```

---

## 6. API 契约设计

所有管理与消费 API 使用统一版本前缀：

```text
/api/v1
```

### 6.1 事件源

| Method | Path | 功能 |
|---|---|---|
| POST | `/sources` | 创建事件源 |
| GET | `/sources` | 查询事件源 |
| GET | `/sources/{id}` | 查询详情 |
| PATCH | `/sources/{id}` | 修改配置、暂停或恢复 |
| DELETE | `/sources/{id}` | 停用并归档事件源 |

### 6.2 Webhook

| Method | Path | 功能 |
|---|---|---|
| POST | `/hooks/{public_id}` | 公网接收事件，不带版本前缀 |
| GET | `/sources/{id}/webhook` | 查询接入配置 |
| POST | `/sources/{id}/webhook/rotate-secret` | 轮换签名密钥 |
| POST | `/sources/{id}/webhook/verify` | 触发或查询验证流程 |

### 6.3 Watcher

| Method | Path | 功能 |
|---|---|---|
| GET | `/sources/{id}/watcher` | 查询采集状态 |
| PATCH | `/sources/{id}/watcher` | 修改采集规则 |
| POST | `/sources/{id}/watcher/check` | 手动触发采集 |

### 6.4 消费者

| Method | Path | 功能 |
|---|---|---|
| POST | `/consumers` | 创建消费者 |
| GET | `/consumers` | 查询消费者 |
| GET | `/consumers/{id}` | 查询详情 |
| PATCH | `/consumers/{id}` | 修改或禁用消费者 |
| POST | `/consumers/{id}/keys` | 创建消费凭据 |

### 6.5 订阅

| Method | Path | 功能 |
|---|---|---|
| POST | `/subscriptions` | 创建订阅 |
| GET | `/subscriptions` | 查询订阅 |
| GET | `/subscriptions/{id}` | 查询详情 |
| PATCH | `/subscriptions/{id}` | 修改订阅及过滤规则 |
| DELETE | `/subscriptions/{id}` | 取消订阅 |

### 6.6 事件与投递

| Method | Path | 功能 |
|---|---|---|
| GET | `/events` | 查询历史事件 |
| GET | `/events/{id}` | 查询事件详情 |
| GET | `/deliveries` | 查询投递记录 |
| POST | `/deliveries/claim` | 长轮询获取并租用事件 |
| POST | `/deliveries/{id}/ack` | 确认消费 |
| POST | `/deliveries/{id}/nack` | 报告失败 |
| POST | `/deliveries/{id}/replay` | 手动重放 |

使用 `POST /deliveries/claim`，而不是普通 GET，是因为领取事件会修改投递租约状态。

### 6.7 API 通用规范

- JSON 请求与响应。
- 时间统一使用 UTC 和 RFC 3339。
- 列表接口支持分页、过滤和排序。
- 高频事件列表使用游标分页。
- 管理写操作支持 `Idempotency-Key`。
- 错误响应采用 RFC 9457 Problem Details。
- 每次请求分配 Request ID。
- 所有接口指定稳定的 `operationId`。
- OpenAPI 契约纳入版本控制。

---

## 7. 事件接收与标准化

### 7.1 GitHub Webhook

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant API as Webhook API
    participant DB as PostgreSQL
    participant W as Worker

    GH->>API: POST Webhook
    API->>API: 验证签名与来源
    API->>API: 解析事件并标准化
    API->>DB: 事务写入事件及待处理任务
    DB-->>API: COMMIT
    API-->>GH: 202 Accepted
    W->>DB: 领取处理任务
    W->>DB: 匹配订阅并创建 Delivery
```

处理规则：

- 使用 `X-Hub-Signature-256` 验签。
- 使用 `X-GitHub-Delivery` 去重。
- 校验 GitHub 仓库身份与 Source 配置一致。
- `ping` 仅用于验证连接，不发送给 Agent。
- 数据持久化成功后再返回 2xx。
- 重复请求返回成功，不重复生成事件。
- 未通过验证的请求不能创建事件。
- 生产环境必须监控接收失败及遗漏事件。

### 7.2 Generic Webhook

支持：

- HMAC-SHA256。
- Bearer Token。
- JSON Payload。
- 可选的外部事件 ID。

第一版不支持完全匿名的 Webhook。

### 7.3 标准事件格式

采用 CloudEvents 1.0 结构作为规划基线。

```json
{
  "specversion": "1.0",
  "id": "event-id",
  "source": "https://github.com/owner/repository",
  "type": "github.pull_request.opened",
  "subject": "pull/128",
  "time": "2026-12-28T08:00:00Z",
  "datacontenttype": "application/json",
  "data": {
    "repository": "owner/repository",
    "number": 128,
    "title": "Example pull request",
    "actor": "contributor",
    "url": "https://github.com/owner/repository/pull/128"
  }
}
```

第一版事件类型：

```text
github.issue.opened
github.pull_request.opened
github.pull_request.ready_for_review
github.pull_request.review_requested
github.release.published
generic.event
```

---

## 8. 事件投递协议

### 8.1 投递策略

第一版采用：

**HTTPS Long Polling + Lease + ACK。**

不依赖 WebSocket，也不要求本地电脑暴露公网端口。

### 8.2 领取事件

```http
POST /api/v1/deliveries/claim
Authorization: Bearer <consumer-token>
Content-Type: application/json
```

```json
{
  "limit": 10,
  "wait_seconds": 30
}
```

示例响应：

```json
{
  "items": [
    {
      "delivery_id": "delivery-id",
      "lease_token": "lease-token",
      "lease_expires_at": "2026-12-28T08:02:00Z",
      "event": {
        "id": "event-id",
        "type": "github.issue.opened"
      }
    }
  ]
}
```

### 8.3 ACK

只有 Agent Harness 成功接受输入后，客户端才发送 ACK。

```http
POST /api/v1/deliveries/{id}/ack
```

```json
{
  "lease_token": "lease-token"
}
```

ACK 表示事件已成功交付给 Harness，不代表 AI 已完成分析。

### 8.4 可靠性保证

采用 **At-least-once（至少一次）** 投递语义。

不承诺端到端 Exactly-once。

| 情况 | 处理方式 |
|---|---|
| 客户端离线 | 保留 Pending |
| 客户端领取后崩溃 | 租约超时后重新投递 |
| ACK 网络中断 | 客户端重试 ACK |
| 事件重复到达 | 通过稳定事件 ID 去重 |
| Consumer 并发领取 | 数据库事务与行锁 |
| 旧租约提交 ACK | 拒绝确认 |
| 连续处理失败 | 转入 Dead Letter |
| 已确认事件需要重新处理 | 管理员手动重放 |

### 8.5 初始默认参数

以下为建议值，允许通过配置调整。

| 参数 | 默认值 |
|---|---:|
| 长轮询等待时间 | 30 秒 |
| 单次领取上限 | 10 条 |
| 租约有效时间 | 120 秒 |
| 最大失败次数 | 8 次 |
| 初始重试等待 | 5 秒 |
| 最大重试等待 | 30 分钟 |
| 已确认事件保留 | 30 天 |
| 未确认事件 | 不自动清理 |

重试采用指数退避和随机抖动。

长轮询等待期间不持续占用数据库事务或数据库连接。

---

## 9. GitHub Release Watcher

### 9.1 配置

```json
{
  "kind": "watcher",
  "provider": "github",
  "name": "Bun Releases",
  "config": {
    "repository": "oven-sh/bun",
    "interval_seconds": 900,
    "include_prereleases": false
  }
}
```

### 9.2 采集流程

1. 创建 Watcher。
2. 查询当前 Release 列表。
3. 建立已知版本基线。
4. 定时执行条件请求。
5. 检查新增正式版本。
6. 生成标准化事件。
7. 更新采集状态。

### 9.3 特殊情况

| 情况 | 行为 |
|---|---|
| 首次创建 | 不推送历史版本 |
| Release Draft | 忽略 |
| Prerelease | 根据配置过滤 |
| Prerelease 转正式版 | 生成正式发布事件 |
| 多个新版本同时出现 | 分别产生事件 |
| GitHub 返回 304 | 不重复处理 |
| 达到 API 限额 | 根据响应头延迟重试 |
| GitHub 服务异常 | 保留现有采集进度 |
| Watcher 暂停 | 停止调度 |

访问公开仓库优先使用无需管理权限的访问方式。如需要更高 API 配额，只配置独立的最小权限只读凭据。

---

## 10. 安全设计

### 10.1 权限模型

第一版采用 API Key + Scope，不引入完整的企业级 RBAC 系统。

```text
sources:read
sources:write
subscriptions:read
subscriptions:write
consumers:read
consumers:write
events:read
deliveries:consume
deliveries:replay
keys:manage
```

| 身份 | 权限 |
|---|---|
| Admin | 全部管理权限 |
| Agent Manager | 管理授权范围内的事件源和订阅 |
| Consumer | 只消费自身订阅 |
| Publisher | 只向指定入口提交事件 |

### 10.2 密钥管理

- API Key 只在创建时完整返回一次。
- API Key 验证材料以不可逆形式保存。
- Webhook 验签密钥加密保存。
- 加密主密钥不与数据库共同存储。
- 日志不记录 Authorization Header。
- 默认不向 Agent 暴露 Webhook Secret。
- GitHub 仓库管理凭据保留在本地。
- 所有凭据支持撤销。

### 10.3 Agent 安全边界

所有外部事件都视为不可信数据。

禁止默认行为：

- 自动执行 Issue 中的命令。
- 自动运行来自外部 PR 的代码。
- 自动访问事件正文提供的任意外部地址。
- 自动修改仓库配置。
- 自动发布评论、合并 PR。
- 将外部事件视为用户授权。

涉及外部写入的操作，由本地工具遵循用户授权策略执行。

### 10.4 公网防护

- HTTPS。
- 请求体大小限制。
- IP 与 Endpoint 级别限流。
- 签名验证。
- 重放防护与幂等处理。
- 数据库不直接暴露公网。
- 管理 API 与 Webhook 使用独立访问策略。
- Watcher 第一版仅访问允许的 GitHub API 地址，不接受任意 URL。

---

## 11. 分阶段实施任务

所有阶段遵循 `/tdd` 的 Red → Green → Refactor 循环。

下面的路径、命令和测试名称是计划引入的工程契约，不表示当前仓库已存在。各阶段开始前先确认对应测试边界。

### Phase 0：工程初始化与契约基础

**目标：** 建立可运行、可测试、可生成代码的项目骨架。

#### Task 0.1：初始化服务

**测试边界：** `GET /healthz`

**文件：**

```text
server/cmd/event-center/main.go
server/internal/app/app.go
server/internal/httpapi/router.go
server/internal/httpapi/health_test.go
server/go.mod
```

- [ ] Red：编写健康检查测试，断言返回 HTTP 200。
- [ ] Green：初始化 Gin 和最小服务。
- [ ] 添加配置加载。
- [ ] 添加结构化日志。
- [ ] 实现优雅关闭。

验证命令：

```bash
cd server
go test ./internal/httpapi -run TestHealth -count=1
```

预期：实现前失败，实现后通过。

#### Task 0.2：建立 OpenAPI 生成流程

**测试边界：** OpenAPI 契约与服务端接口的一致性。

**文件：**

```text
api/openapi.yaml
server/oapi-codegen.yaml
server/internal/httpapi/generated/
mise.toml
```

- [ ] 验证 Strict Server 与 Gin 当前版本兼容性。
- [ ] 定义公共错误模型。
- [ ] 定义首个 API 操作。
- [ ] 配置 Go 类型和 Server Interface 生成。
- [ ] 配置 OpenAPI 校验。
- [ ] 配置生成结果一致性检查。

验证：

```bash
mise run generate:api
mise run lint:api
mise run test:server
```

#### Task 0.3：数据库初始化

**测试边界：** 全新数据库迁移与服务就绪状态。

**文件：**

```text
server/internal/database/database.go
server/migrations/
server/sqlc.yaml
server/tests/integration/database_test.go
```

- [ ] Red：全新 PostgreSQL 无法满足服务就绪要求。
- [ ] Green：接入 pgx、Goose 和 sqlc。
- [ ] 添加 Testcontainers 集成测试。
- [ ] 实现 `GET /readyz`。
- [ ] 明确 River 自身的数据库迁移流程。

验证：

```bash
cd server
go test ./tests/integration -run TestDatabaseReady -count=1
```

**阶段验收：**

- [ ] 服务可以独立启动。
- [ ] API 契约可生成与校验。
- [ ] 数据库可以从空实例完成初始化。
- [ ] 自动化测试通过。

---

### Phase 1：认证与事件源管理

**目标：** Agent 可以通过 API 创建受保护的 Webhook URL。

#### Task 1.1：API Key 认证

**测试边界：** 未认证请求和权限不足请求。

```text
server/internal/auth/service.go
server/internal/auth/middleware.go
server/tests/integration/auth_test.go
```

- [ ] Red：无凭据访问管理接口应返回 401。
- [ ] Green：实现 API Key 身份识别。
- [ ] 增加 Scope 检查。
- [ ] 验证已撤销凭据不可使用。
- [ ] 提供本地管理员初始化命令。

```bash
cd server
go test ./tests/integration -run TestAPIKey -count=1
```

#### Task 1.2：动态创建事件源

**测试边界：** `POST /api/v1/sources`

```text
api/paths/sources.yaml
server/internal/source/service.go
server/internal/database/queries/sources.sql
server/tests/integration/source_test.go
```

- [ ] Red：创建事件源并获得唯一 URL。
- [ ] Green：实现 Source 与 Webhook Endpoint。
- [ ] 支持查询事件源。
- [ ] 支持暂停和恢复。
- [ ] 添加幂等请求。
- [ ] 防止重复创建同一个 GitHub 来源。

```bash
cd server
go test ./tests/integration -run TestCreateSource -count=1
```

**阶段验收：** 使用管理 API 可以创建、查询、暂停和恢复一个 Webhook Endpoint。

---

### Phase 2：Webhook 接收与事件存储

**目标：** 外部系统可以可靠地向事件中心发送事件。

#### Task 2.1：Generic Webhook

**测试边界：** `POST /hooks/{public_id}`

```text
server/internal/webhook/handler.go
server/internal/webhook/generic.go
server/internal/event/service.go
server/tests/integration/webhook_test.go
```

- [ ] Red：合法签名请求应创建事件。
- [ ] Green：实现通用 Webhook 验证与持久化。
- [ ] 非法签名不得创建事件。
- [ ] 超过请求体限制时拒绝请求。
- [ ] 相同外部事件 ID 不得重复保存。

#### Task 2.2：GitHub Provider

```text
server/internal/webhook/github.go
server/internal/webhook/github_test.go
server/tests/integration/github_test.go
```

- [ ] Red：GitHub Issue 创建事件应转换为标准事件。
- [ ] Green：使用 go-github 解析真实事件格式。
- [ ] 支持 `ping` 验证。
- [ ] 支持 PR 和 Issue 事件。
- [ ] 验证仓库身份。
- [ ] 验证 GitHub 重投时不生成重复事件。

验证：

```bash
cd server
go test ./tests/integration -run 'TestWebhook|TestGitHub' -count=1
```

**阶段验收：** 一个真实 GitHub Webhook 可以完成连接验证并成功保存事件。

---

### Phase 3：消费者与订阅

**目标：** 多个 Agent 可以独立订阅事件。

**测试边界：** Consumer、Subscription API 和最终产生的 Delivery。

```text
api/paths/consumers.yaml
api/paths/subscriptions.yaml
server/internal/consumer/service.go
server/internal/subscription/service.go
server/internal/subscription/filter.go
server/internal/worker/dispatch.go
server/tests/integration/subscription_test.go
```

- [ ] Red：两个消费者订阅同一个事件源时，应各自产生独立投递记录。
- [ ] Green：实现 Consumer 和 Subscription。
- [ ] 实现事件类型过滤。
- [ ] 实现作者排除规则。
- [ ] 接入 River 后台分发任务。
- [ ] 事件与待处理任务必须在同一事务提交，或使用事务 Outbox。
- [ ] 重复执行分发任务不得重复创建 Delivery。
- [ ] 禁用订阅不得接收新事件。

验证：

```bash
cd server
go test ./tests/integration -run TestSubscription -count=1
```

**阶段验收：** Pi Roam 与 DSH 对同一个事件源具有独立的订阅和投递状态。

---

### Phase 4：可靠事件投递

**目标：** 本地 Agent 可以安全领取、确认和恢复事件。

**测试边界：** Claim、ACK、NACK 和 Replay API。

```text
api/paths/deliveries.yaml
server/internal/delivery/service.go
server/internal/delivery/lease.go
server/internal/database/queries/deliveries.sql
server/internal/worker/retry.go
server/tests/integration/delivery_test.go
```

- [ ] Red：消费者可以领取一条未确认事件。
- [ ] Green：实现原子领取和租约。
- [ ] 实现 HTTPS 长轮询。
- [ ] 实现幂等 ACK。
- [ ] 实现 NACK 与退避重试。
- [ ] 实现租约过期恢复。
- [ ] 实现 Dead Letter。
- [ ] 实现手动重放。
- [ ] 验证不同消费者之间的数据隔离。
- [ ] 验证并发领取不会重复获得同一个有效租约。

验证：

```bash
cd server
go test -race ./tests/integration -run TestDelivery -count=1
```

**阶段验收：** 客户端领取事件后异常退出，事件仍能在租约过期后重新领取。

---

### Phase 5：GitHub Release Watcher

**目标：** 支持无仓库管理权限的 Release 监控。

**测试边界：** Watcher 创建、检查及最终生成的标准事件。

```text
server/internal/watcher/service.go
server/internal/watcher/github_release.go
server/internal/worker/poll_release.go
server/tests/integration/release_test.go
```

- [ ] Red：首次监控不产生历史版本通知。
- [ ] Green：实现 Release 基线。
- [ ] 接入 River 定时调度。
- [ ] 支持 ETag 条件请求。
- [ ] 支持正式版本过滤。
- [ ] 支持分页和多版本检测。
- [ ] 支持预发布转正式发布。
- [ ] 处理 API 限额与临时异常。
- [ ] 验证重复采集不会产生重复事件。

验证：

```bash
cd server
go test ./tests/integration -run TestReleaseWatcher -count=1
```

**阶段验收：** 新 Release 可以通过相同订阅机制投递到消费者。

---

### Phase 6：Docker 部署与运维

**目标：** 服务能够长期部署在 Linux 服务器。

```text
server/Dockerfile
deploy/compose.yaml
deploy/.env.example
docs/operations/deployment.md
docs/operations/backup.md
```

- [ ] 多阶段 Docker 构建。
- [ ] 使用非 root 用户运行。
- [ ] PostgreSQL 持久化 Volume。
- [ ] 数据库迁移执行机制。
- [ ] Docker Healthcheck。
- [ ] 服务优雅重启。
- [ ] 反向代理与 HTTPS 配置说明。
- [ ] 数据保留与清理任务。
- [ ] 数据库备份和恢复验证。
- [ ] 脱敏审计日志。

验证：

```bash
docker compose -f deploy/compose.yaml config
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml up -d --wait
```

**阶段验收：** 容器重启或重新构建后，已有事件、订阅和消费进度不丢失。

---

### Phase 7：本地 Agent 接入

这是独立客户端实施阶段，不将 Harness 专属逻辑放进服务端。

#### Task 7.1：TypeScript SDK

```text
sdk/typescript/
├── src/
│   ├── generated/
│   ├── client.ts
│   └── consumer.ts
├── tests/
└── package.json
```

- [ ] 根据 OpenAPI 生成 TypeScript 客户端。
- [ ] 封装认证和错误处理。
- [ ] 封装长轮询消费。
- [ ] 支持 AbortSignal。
- [ ] 支持网络重连与退避。
- [ ] 提供 ACK 和 NACK。
- [ ] 不在 SDK 内绑定 Agent 行为。

#### Task 7.2：Agent 管理工具

向 Agent 提供语义化工具：

```text
events_list_sources
events_watch_github_repository
events_watch_github_releases
events_create_webhook
events_list_subscriptions
events_subscribe
events_unsubscribe
events_pause
events_resume
events_history
```

工具负责组合 Event Center API 与本地 GitHub API。

GitHub 注册失败时保留待修复状态，不静默创建重复 Webhook。

#### Task 7.3：Pi Roam Adapter

- [ ] 建立后台消费连接。
- [ ] 将订阅关联到指定 Session。
- [ ] 调用 `SessionControl.send()`。
- [ ] 使用稳定事件 ID 作为请求去重标识。
- [ ] 使用 Plugin 身份标记外部消息。
- [ ] Session 接受输入后确认消费。
- [ ] 断线恢复后补收事件。

#### Task 7.4：DSH Adapter

复用 TypeScript SDK 和已有的 DSH 插件接入经验。

当前仓库 `agent-hub/README.md` 已描述基于 `agent.followup(...)` 的 DSH 主动投递方式，具体适配前需核实当前版本接口与生命周期。

#### 与现有 Agent Hub 的关系

| Event Center | Agent Hub |
|---|---|
| 公网服务器 | 本地运行 |
| 外部系统事件 | Agent 间通信 |
| 持久化外部事件 | 本地协作与消息传递 |
| 跨网络消费 | Workspace Room 内协作 |
| Source / Subscription | Agent / Room |

第一版不强制通过 Agent Hub 中转。

后续可以增加 Event Center 到 Agent Hub 的桥接器，但不能将 Hub 接受消息等同于最终 Harness 已接受事件，必须明确 ACK 边界。

---

## 12. Web Admin 后续计划

管理后台不阻塞第一版服务端上线，但第一版 API 应满足后续页面需求。

### 12.1 页面规划

| 页面 | 路由 |
|---|---|
| Dashboard | `/` |
| Sources | `/sources` |
| Source Detail | `/sources/$sourceId` |
| Consumers | `/consumers` |
| Subscriptions | `/subscriptions` |
| Events | `/events` |
| Event Detail | `/events/$eventId` |
| Deliveries | `/deliveries` |
| Dead Letter | `/dead-letters` |
| API Keys | `/settings/api-keys` |
| Audit Logs | `/settings/audit` |
| Settings | `/settings` |

### 12.2 前端架构约束

- 使用 Base UI 构建基础组件。
- 使用 TanStack Router 管理类型安全路由。
- 使用 TanStack Query 管理远程数据。
- 使用 URL Search Params 管理过滤与分页。
- 不额外维护与后端重复的 TypeScript DTO。
- 不默认引入 Redux 或 Zustand。
- 统一使用生成的 API SDK。
- 管理页面不直接访问数据库。
- 管理后台身份认证独立于消费者凭据。

---

## 13. 测试与质量保障

### 13.1 测试层次

| 测试类型 | 覆盖范围 |
|---|---|
| Unit | 过滤规则、事件转换、重试计算 |
| Integration | PostgreSQL、River、API、事务 |
| Contract | OpenAPI 与实现一致性 |
| Concurrency | 并发领取、租约、重复处理 |
| Security | 验签、权限隔离、凭据撤销 |
| E2E | GitHub 到 Agent 的完整链路 |
| Recovery | 重启、断线、数据库恢复 |

数据库集成测试使用真实 PostgreSQL 容器，不使用 SQLite 替代。

GitHub 实际注册和真实事件投递测试使用经授权的测试仓库，不操作生产仓库。

### 13.2 统一工程命令

计划提供以下 `mise` 任务：

```bash
mise run dev
mise run generate
mise run generate:api
mise run generate:sql
mise run lint
mise run lint:api
mise run test
mise run test:server
mise run test:integration
mise run test:race
mise run build
mise run check
```

### 13.3 CI 检查

```mermaid
flowchart LR
    A[Checkout] --> B[OpenAPI Lint]
    B --> C[Generate]
    C --> D[Generated Diff Check]
    D --> E[Go Lint]
    E --> F[Unit Tests]
    F --> G[Integration Tests]
    G --> H[Race Detection]
    H --> I[Docker Build]
```

---

## 14. 第一版功能边界

### V0.1 包含

- [ ] API Key 认证。
- [ ] 动态创建 Webhook URL。
- [ ] GitHub Webhook。
- [ ] Generic Webhook。
- [ ] GitHub Release Watcher。
- [ ] 事件持久化与去重。
- [ ] 多消费者。
- [ ] 事件订阅与基础过滤。
- [ ] 长轮询。
- [ ] ACK / NACK。
- [ ] 投递租约与失败重试。
- [ ] Dead Letter 与手动重放。
- [ ] 历史事件查询。
- [ ] Docker Compose 部署。
- [ ] TypeScript SDK。
- [ ] 至少一个真实 Agent Harness 接入。

### V0.1 不包含

- 完整 Web 管理后台。
- 多租户 SaaS。
- 企业级 RBAC。
- 可视化工作流编辑器。
- 任意脚本执行。
- 自定义插件运行时。
- 分布式集群。
- Kubernetes。
- Kafka、RabbitMQ 等独立消息基础设施。
- 大模型推理服务。
- 自动执行 GitHub 写操作而无需用户授权。

---

## 15. 里程碑

| 里程碑 | 阶段 | 可交付成果 |
|---|---|---|
| M1 | Phase 0 | 工程骨架、数据库、API 契约 |
| M2 | Phase 1–2 | 可动态创建并接收 Webhook |
| M3 | Phase 3–4 | 完整订阅与可靠投递闭环 |
| M4 | Phase 5 | GitHub Release 主动采集 |
| M5 | Phase 6 | Linux Docker 可部署版本 |
| M6 | Phase 7 | 本地 Agent 真实接入 |
| M7 | 后续版本 | Web 管理后台 |

建议每个里程碑独立验收，避免全部功能完成后才联调。

---

## 16. 最终验收标准

V0.1 必须通过以下完整场景：

- [ ] Agent 可以通过 API 创建事件源。
- [ ] 重复创建同一仓库监控不会产生重复入口。
- [ ] GitHub 可以成功完成 Webhook 验证。
- [ ] 非法请求无法写入事件。
- [ ] 新 PR 和 Issue 可以触发 Agent。
- [ ] 新 Release 可以触发 Agent。
- [ ] 本地离线期间事件不会丢失。
- [ ] 本地重新上线后可以补收事件。
- [ ] 两个消费者不会互相抢占订阅事件。
- [ ] 消费失败可以重新投递。
- [ ] 服务端重启不会丢失数据。
- [ ] API Key 撤销后立即失效。
- [ ] Webhook Secret 不出现在模型上下文及普通日志中。
- [ ] 所有自动化测试与 CI 检查通过。

---

## 17. 实施前待确认事项

根据目前讨论，仍有以下几个关键决策尚未最终确认。

| 决策 | 我的建议 |
|---|---|
| 项目名称 | `event-center` |
| 项目位置 | 独立 Git 仓库 |
| API 开发模式 | Gin + oapi-codegen Strict Server |
| 数据库 | PostgreSQL |
| 数据库访问层 | pgx + sqlc |
| 数据库迁移 | Goose |
| 后台任务 | River |
| 客户端接入 | 独立 SDK + Harness Adapter |
| 第一版优先接入 | Pi Roam |
| Web Admin | V0.2 实施 |

**建议先确认服务端契约和数据模型，再开始 Phase 0。** 特别是 Source、Subscription、Delivery 三者的边界，以及事件领取和确认协议，这些一旦稳定，后续 Web Admin、Pi Roam 和 DSH 就能独立并行开发。
