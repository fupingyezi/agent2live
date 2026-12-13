# Agent 调试台设计

状态：已实现
日期：2026-12-04

## 1. 定位

Agent 调试台是一个本地开发工具，用于在候选结果进入业务流程之前，验证已注册 Agent 的真实运行行为。

它同时提供：

- 与真实 Session 绑定的对话界面。
- 任意已注册 Agent 的选择与运行。
- 当前 Run 的请求、持久事件、输出和 Session 历史检查。
- 真实 Provider 模型选择与真实 SSE 事件流。

调试台不实现第二套 Agent Loop，也不伪造 Provider、事件或 Session。所有 Agent 运行继续经过 `AgentHarness` 和现有 Fastify server。

## 2. 目标

- 使用 `@agent2live/ui-kit` 的 Chat 组件，视觉与行为直接对齐 Storybook 的对话工作台。
- header 新建 Session；输入框内选择真实连接和真实模型。
- 选择任意注册 Agent 后，使用真实 Scope 与 Context 创建 Run。
- 同一个 Session 可以连续运行多次，验证 Session 历史、检查点和上下文裁剪。
- 展示 Run 创建请求、Provider 请求元数据、持久事件、最终输出、错误码和 Session DTO。
- 支持停止、重试、复制和导出调试数据。
- Scenario 模式通过角色、ArtProject、Live2D 项目与版本选择器发起准备/图层/绑定运行，并可显式
  accept/reject 文档 edit-run，用于验证阶段全链路。
- sidecar 不在线或模型不可用时明确阻断，不回退到 mock。

## 3. 非目标

- 不新增第二个产品级 Session 或 Conversation 模型。
- 不替代 Studio 的日常聊天界面。
- 不做静默业务写入：文档 edit-run 的 accept/reject 只能由开发者显式点击，调试台不自动创建版本、
  不接受候选或修改正式业务文档。
- 不管理 Provider 密钥；继续使用 Electron safeStorage 和 sidecar 的 BrokerSecretResolver。
- 不为每个阶段维护专属业务表单；通用 Agent 模式的 Context 由开发者直接编辑 JSON，Live2D
  scenario 模式只提供选择器与参数输入。
- 不支持远程访问、多用户、账号或部署。

## 4. 反对目标

- 出现 mock Provider、固定脚本事件或 reducer 模拟 Run。
- 调试台直接访问 SQLite、Provider SDK、Electron vault 或 Agent 内部文件。
- 在浏览器暴露 sidecar bearer token。
- 为调试台复制 Provider Gateway、Tool Gateway、Event Bus 或 Session 历史逻辑。
- 在未告警的情况下运行带真实工具副作用的 Agent。

## 5. 已考虑方案

### 5.1 独立启动真实 server

调试台自行启动一份 `apps/server/dist/index.cjs`，使用独立 dataDir 和 Provider 配置。

优点是进程边界简单。缺点是独立 Node sidecar 没有 Electron `parentPort`，无法访问 safeStorage 中的现有密钥；用户还要重复配置 Provider，不能验证日常运行环境，排除。

### 5.2 嵌入 Electron Studio

在 Studio 内新增路由，直接通过 preload bridge 连接 sidecar。

Token 与生命周期处理最简单，但不符合调试工具放在 `../agent2live-debug-console` 的要求，也会扩大产品界面的范围，排除。

### 5.3 独立前端连接正在运行的 sidecar

调试台读取 sidecar 发布的 `runtime/endpoint.json`，通过仅监听回环地址的本地代理注入 bearer token。

它复用正在运行的真实 server、Provider 连接、密钥、Session、Run 和 SSE，同时保持独立开发工具形态。选择此方案。

## 6. 系统结构

```text
Browser
  └─ Debug Console + Local Bridge :4319
       ├─ serves the same-origin UI
       ├─ reads <dataDir>/runtime/endpoint.json
       ├─ injects bearer token
       ├─ proxies /api/v1/*
       └─ streams SSE without buffering
            └─ Running Agent2Live sidecar
                 └─ AgentHarness
                      ├─ Provider Gateway
                      ├─ Tool Gateway
                      ├─ Session Store
                      └─ Durable Events
```

独立构建产物位于：

```text
../agent2live-debug-console/
  package.json
  server/
  src/
  vite.config.ts
```

服务端与 Harness 的必要扩展仍位于当前 `agent2live` 仓库。

### 6.1 依赖与产物

调试台是独立 pnpm 项目，但通过本地链接复用共享源码：

```json
{
  "dependencies": {
    "@agent2live/agent-runtime": "link:../agent2live/packages/agent-runtime",
    "@agent2live/contracts": "link:../agent2live/packages/contracts",
    "@agent2live/ui-kit": "link:../agent2live/packages/ui-kit",
    "lucide-react": "^1.76.0",
    "react": "18.3.1",
    "react-dom": "18.3.1"
  }
}
```

`vite.config.ts` 只增加必要的本地插件、SCSS 与路径解析。开发模式使用一个 Node 进程在同端口同时挂载 Vite middleware 和 debug bridge；生产构建输出静态资源，由同一 bridge 进程提供，不引入第二个前端运行服务。

## 7. 本地代理

### 7.1 endpoint 发现

代理按以下顺序确定 endpoint 文件：

1. `AGENT2LIVE_ENDPOINT_FILE`
2. `AGENT2LIVE_DATA_DIR/runtime/endpoint.json`
3. macOS 默认路径 `~/Library/Application Support/agent2live/runtime/endpoint.json`
4. Windows/Linux 对应的 Electron userData 默认路径

代理每次请求前重新读取 endpoint 文件，使 sidecar 重启和 token 轮换不需要重启调试台。

### 7.2 路由

```text
GET  /__debug__/status
GET  /__debug__/api/v1/providers
GET  /__debug__/api/v1/agent-definitions
POST /__debug__/api/v1/agent-sessions
GET  /__debug__/api/v1/agent-sessions/:id
PATCH /__debug__/api/v1/agent-sessions/:id
POST /__debug__/api/v1/agent-runs
GET  /__debug__/api/v1/agent-runs/:id
GET  /__debug__/api/v1/agent-runs/:id/events
POST /__debug__/api/v1/agent-runs/:id/interrupt
POST /__debug__/api/v1/agent-runs/:id/resume
POST /__debug__/api/v1/agent-runs/:id/steer
POST /__debug__/api/v1/agent-runs/:id/answers
GET  /__debug__/api/v1/agent-runs/:id/approvals/pending
POST /__debug__/api/v1/agent-approvals/:id/decide
GET  /__debug__/api/v1/agent-approvals/:id
GET  /__debug__/api/v1/characters
GET  /__debug__/api/v1/art-projects/tree
GET  /__debug__/api/v1/art-projects/:id/live2d-projects
GET  /__debug__/api/v1/live2d-projects/:id
GET  /__debug__/api/v1/live2d-projects/:id/versions
GET  /__debug__/api/v1/live2d-project-versions/:id/documents
GET  /__debug__/api/v1/live2d-documents/:id
GET  /__debug__/api/v1/live2d-project-versions/:id/preparation/audits
GET  /__debug__/api/v1/live2d-project-versions/:id/preparation/audits/:auditId
POST /__debug__/api/v1/live2d-project-versions/:id/preparation/audits
POST /__debug__/api/v1/live2d-documents/:id/preparation-plan-runs
POST /__debug__/api/v1/live2d-documents/:id/preparation/prompt-proposals
POST /__debug__/api/v1/live2d-documents/:id/preparation/board-generations
GET  /__debug__/api/v1/live2d-documents/:id/edit-runs
POST /__debug__/api/v1/live2d-documents/:id/edit-runs/:runId/accept
POST /__debug__/api/v1/live2d-documents/:id/edit-runs/:runId/reject
GET  /__debug__/api/v1/assets/:id
GET  /__debug__/api/v1/assets/:id/content
```

不提供任意 URL 代理。上游地址只来自 endpoint 文件，浏览器不能指定。

### 7.3 安全约束

- UI 与代理只监听 `127.0.0.1`。
- 浏览器响应和调试导出不包含 token。
- 日志不记录 Authorization、Provider 密钥或完整秘密字段。
- 代理关闭 CORS 跨源使用，只服务同源页面。
- SSE 连接关闭时必须同时取消上游请求。
- `/__debug__/status` 只返回 baseUrl、pid、startedAt、连接状态和 endpoint 文件路径，不返回 token。

## 8. 服务端扩展

### 8.1 通用 Run 续写 Session

`createAgentRunRequestSchema` 增加可选字段：

```ts
{
  sessionId?: string
  causedByRunId?: string
}
```

HTTP route 把字段原样传给 `AgentHarness.createRun`。Schema 仍为 strict，其他未知字段继续拒绝。

约束由现有 Harness 执行：

- `sessionId` 必须存在。
- Session scope 与 Run scope 必须一致。
- `causedByRunId` 必须指向已终态 Run。

这是 HTTP 层对已有 `CreateRunInput` 能力的暴露，不新增 Session 规则。
同步更新 OpenAPI manifest 与生成文件，确保调试台与公开契约读取同一字段定义。

### 8.2 Agent Definition 元数据

新增只读接口：

```http
GET /api/v1/agent-definitions
```

该路由只在 sidecar 以 `AGENT_DEBUG_CONSOLE=1` 启动时注册；正常桌面启动不暴露定义元数据，
调试台未设置该环境变量时得到 404。

返回不包含 Zod 实例的稳定元数据：

```ts
interface AgentDefinitionDebugDto {
  id: string
  version: string
  executionMode: 'model' | 'tool_workflow'
  systemPolicy: string
  allowedTools: string[]
  toolSideEffects: Array<{
    toolId: string
    sideEffect: 'none' | 'read' | 'proposal' | 'workspace-write' | 'external' | null
  }>
  proposalSchema: string
  ambiguityPolicy: 'ask' | 'fail_with_questions'
  projection: { id: string; version: string } | null
  limits: {
    maxWallTimeMs: number
    softStopWallTimeRatio?: number
    softStopTokens?: number
    contextBudgetTokens?: number
    approvalTimeoutMs?: number
    costBudget?: { meter: 'usd' | 'tokens'; limit: number }
  }
  internal: boolean
}
```

`sideEffect: null` 表示工具尚未注册或来源不可用，调试台显示为未知副作用。`limits` 只投影
运行预算与审批超时；Provider 重试、tool hook、完成守卫等宿主装配项不进入 definition 元数据。

列表按 `id + version` 稳定排序。`agent.session.compact` 标记为 `internal: true`，默认不进入 Agent 选择器，但可在调试台显示其存在。

接口只暴露定义与工具副作用类别，不暴露工具实现、Provider 密钥或存储路径。

### 8.3 默认调试 Agent

新增真实 Agent Definition：

```text
agent.debug.chat@1.0.0
```

属性：

- `executionMode: 'model'`
- `allowedTools: ['agent.ask_user']`，用于在上下文不足时向调试者提问
- 输出 proposal payload `{ message: string }`
- Context 接受 `{ message: string, instructions?: string }`
- 支持同一 Session 多轮续写
- 不写业务表、不生成资产、不调用领域工具

它只用于验证 Session、模型选择和上下文调试链路，不替代待测试的业务 Agent。

## 9. Chat UI

实现直接复用 Storybook 的组件组合和交互，不另造聊天组件。

### 9.1 页面布局

```text
┌ Agent / Session ──────┬ ChatPanel ───────────────────┬ Debug ────────────────┐
│ Agent 选择            │ header: 历史、新 Session、菜单 │ Request               │
│ Session 状态          │ 当前对话与 Run 状态            │ Events                │
│ Scope JSON            │ 消息、结果摘要、错误            │ Response              │
│ Context JSON          │ ChatComposer + 真实模型选择     │ Session               │
└───────────────────────┴───────────────────────────────┴───────────────────────┘
```

### 9.2 Header

直接照搬 Storybook：

- `ChatPanel.headerActions`
- `History` 图标
- `MessageCirclePlus` 新建 Session 图标
- `EllipsisVertical` 菜单

新建 Session：

1. 读取当前 Scope JSON。
2. 生成新的稳定 debug scope id：`debug-${crypto.randomUUID()}`。
3. `POST /agent-sessions`，`surface = 'agent.debug'`。
4. 清空当前消息与调试数据。
5. 保存到浏览器本地 Session 索引。

本地 Session 索引只保存 id、标题、Scope 和时间，用于重新打开；消息与 Run 始终从 server 读取。

### 9.3 输入框

直接照搬 Storybook 的 `ChatComposer`：

- 左侧用于打开“调试输入”面板，不提供虚假附件。
- `modelSelect` 使用真实 `/providers` 数据。
- 模型项按 Provider 连接分组，只列 `enabled = true`、`adapter !== 'mock'` 且 `kind = 'chat'` 的连接中的 chat model。
- Select 的 value 使用 `connectionId + '::' + modelId`，内部通过映射解析，不把组合字符串直接当作请求字段。
- 模型变更写入 Session state 的 `{ connectionId, modelId }`，使用 `If-Match` PATCH。
- `tool_workflow` Agent 不需要 Provider 时，模型选择显示“无需模型”并禁用。
- Python 风格 Enter 行为继续使用 ChatComposer 已实现的 IME 安全逻辑。

### 9.4 Agent 与 Context

左侧为真实调试输入：

- Agent 下拉来自 `/agent-definitions`。
- Scope JSON 与 Context JSON 使用等宽文本框和实时 JSON 校验。
- Context JSON 是请求事实源，不使用字段表单生成隐藏值。
- 输入框消息同步到 Context：
  1. 存在 `message` 字段时更新 `message`。
  2. 否则存在 `intent` 字段时更新 `intent`。
  3. 否则创建或更新 `prompt`。
- 同步结果立即反映在 Context JSON 和 Request 预览中。
- Session 创建后 Scope 不可更换；要换 Scope 必须点击新 Session。
- Context 可以每次 Run 修改，以测试单轮 Agent 的不同输入。

### 9.5 工具副作用警示

调试台不调用任何结果应用接口，但真实 Agent 工具仍可能产生候选、审计、资产或外部副作用。

Agent 元数据包含工具副作用类别：

- 所有工具为 `none/read/proposal` 时，直接允许运行。
- 存在 `workspace-write` 或 `external` 时，显示 Banner，并要求当前 Session 明确开启“允许真实工具副作用”后才能发送。
- 每次新建 Session 重置该授权。
- 警告明确表示：只跳过结果应用，不等于 Agent 工具绝对只读。

## 10. Run 与事件流

发送消息执行：

1. 校验 Agent、Scope、Context 和模型。
2. 确保 Session 存在且 Scope 一致。
3. 生成 `idempotencyKey`。
4. `POST /agent-runs`，携带 `sessionId`、definition、scope、context、provider 和可选 `causedByRunId`。
5. 立即显示真实 queued Run。
6. 连接 `/agent-runs/:id/events` SSE。
7. `message.delta` 以临时文本追加到当前助手气泡。
8. 持久事件按 `seq` 更新 Events 面板。
9. 遇到 `agent.run.finished` 后重新读取 Run 和 Session。
10. 用 Session messages 的最终投影替换临时 delta，避免重复文本。

停止按钮调用真实 interrupt API。

重试创建新 Run：

- 复用原 Session。
- 复用原 definition、scope、context 和 provider。
- 传入原 Run 的 `causedByRunId`。
- 不覆盖原 Run。

SSE 重连使用最后一个 durable seq。live-only 事件不推进 replay cursor。

## 11. Debug 面板

### 11.1 Request

- 调试台实际发送的 `POST /agent-runs` JSON。
- 选中 Agent 的 system policy、projection、limits、allowed tools。
- 从 durable `assistant.message` 事件提取的 Provider request 元数据。
- Context hash、system hash、tool schema hash 和 output contract hash。

不声称展示 Provider 的完整消息数组；server 当前没有该只读接口。

### 11.2 Events

- durable 事件按 seq 展示。
- 显示 kind、seq、emittedAt、payload。
- 支持按 kind 过滤、复制单条和复制全部。
- SSE 连接状态与错误单独显示。

### 11.3 Response

- Run status、errorCode、finishedAt。
- proposal/message/child result 的 raw JSON。
- `agent.debug.chat` 的 `{ message }` 以聊天文本显示，同时保留 raw JSON。
- 业务 proposal 只显示摘要和操作数量，不生成“应用”按钮。

### 11.4 Session

- 原始 `AgentSessionDto`。
- system/user/assistant/tool 四类消息。
- 默认 ChatPanel 隐藏 system 与 tool；Debug 面板可完整查看。
- runs、activeRunId、rowVersion、state 和 Session 上限状态。

## 12. 错误与降级

- endpoint 文件缺失：显示“启动 agent2live 桌面应用”，发送按钮禁用。
- endpoint 失效或 token 轮换：下一次请求重新读取；仍失败则显示连接错误。
- Agent 列表失败：保留当前 UI 状态，不生成内置 fallback Agent。
- Provider 列表失败：模型选择为空并阻断 model Run。
- Context JSON 无效：提交时阻止请求，并把焦点移到 JSON 错误位置。
- SSE 中断：保留已收到事件，显示重连状态；Run 本身不被浏览器断开取消。
- Run 失败：保留请求、事件和错误码，允许复制或基于原输入重试。

## 13. 可观测性

代理日志只记录：

- 请求方法、规范化 path、状态码、耗时。
- endpoint 文件读取失败。
- SSE 连接开始与结束。

不记录：

- bearer token。
- Authorization header。
- Provider secretRef。
- 完整请求 Context 或模型响应。

调试台提供一键导出：

```json
{
  "definition": {},
  "runCreateRequest": {},
  "run": {},
  "events": [],
  "session": {}
}
```

导出内容不含 token 和密钥。

## 14. 测试策略

### 14.1 Server

- `sessionId` 经 HTTP route 进入 Harness，并续写原 Session。
- 跨 Scope Session 被拒绝。
- `causedByRunId` 只连接终态 Run。
- Agent Definition 元数据不包含 Zod、函数或密钥。
- 内部 Agent 正确标记。
- 工具副作用元数据与注册表一致。

### 14.2 Local bridge

- 读取和热更新 endpoint 文件。
- 注入 bearer token。
- 不把 token 返回浏览器。
- 拒绝任意上游 URL。
- 转发 POST/PATCH。
- SSE 分块不被缓冲，客户端断开时取消上游。

### 14.3 UI

- ChatPanel header 新建 Session。
- ChatComposer 的模型项来自真实 Provider DTO。
- 模型变更 PATCH Session state。
- Context JSON 与 composer 文本同步。
- 高风险工具需要显式授权。
- Request/Events/Response/Session 标签切换。
- IME 组合输入期间 Enter 不提交。

### 14.4 人工验收

使用正在运行的 Electron sidecar 和已配置的真实 Provider：

1. 新建 Session，选择真实模型。
2. 使用 `agent.debug.chat` 连续运行两轮，确认第二 Run 自动继承第一 Run 历史。
3. 选择一个 Live2D 或 artwork Agent，填写真实 Scope/Context。
4. 确认 Events 来自真实 SSE，Response 与 server Run DTO 一致。
5. 停止运行，确认 server Run 状态变为 cancelled。
6. 重试，确认新 Run 的 causedByRunId 指向原 Run。
7. 确认文档写入只能由开发者显式点击 edit-run 的 accept/reject 触发，没有自动应用或静默写库。

调试台本身不提供 mock 模式；自动化测试可以使用隔离 HTTP server，但交付运行路径不得回退到模拟数据。

## 15. 验收标准

- header 的新建 Session 和输入框内的模型选择与 Storybook 一致。
- 页面只连接真实 sidecar，不生成假 Provider、Session、Run 或事件。
- 同一 Session 的多轮 Run 使用同一个 server Session ID。
- 任意已注册 Agent 可以输入真实 Scope/Context 并执行。
- 模型列表来自真实 Provider 连接。
- Request、Events、Response、Session 四个调试视图可检查真实数据。
- 带工具副作用的 Agent 运行前需要显式授权。
- token 不出现在浏览器网络响应、页面状态或导出 JSON 中。
- 调试台只在开发者显式点击 edit-run 的 accept/reject 时写入文档，不自动应用，也没有其它业务写入入口。
- server、proxy 和 UI 测试通过，并完成真实 sidecar 人工验收。

## 16. 风险

- 任意 Agent 的真实工具可能有副作用；“不应用结果”不能保证工具本身只读。
- 不同 Agent 的 Context schema 没有统一声明，第一版必须依赖原始 Context JSON 和清晰的错误显示。
- 调试台位于主 monorepo 外，`@agent2live/ui-kit`、contracts 和 server API 的本地链接需要版本一致性检查。
- sidecar 生命周期由 Electron 控制；调试台只能消费 endpoint，不能绕过 Electron 启动带密钥的 Provider 环境。
