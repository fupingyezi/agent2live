# Agent 运行操作模型

> 状态：待实施
> 日期：2026-12-07
> 范围：Agent runtime 事件、运行时间线读模型、Studio 运行流 UI

## 1. 结论

当前问题不是组件不够好，也不是缺少更多图标或折叠样式，而是缺少一层一等公民的“运行操作模型”。

现状把审计事件直接交给 UI：

```text
AgentChunk 事件流
  -> renderer 根据工具名、参数和相邻事件猜标题、内容、图标与父子关系
```

这样每新增一种工具或展示要求，就必须增加一条前端特判，必然持续返工。

目标链路改为：

```text
Provider / Tool Gateway
  -> AgentOperation 更新
  -> AgentRun timeline 读模型
  -> 通用 UI 渲染

原始 AgentChunk
  -> 审计、恢复和调试，不直接驱动对话 UI
```

UI 只消费结构化操作。它不认识 `document.read`、`sandbox.execute_script` 或任何业务工具 id。

## 2. 外部实现依据

本次只采用外部实现中已经被源码证明的共同模式，不照抄具体组件。

### WorkBuddy / ACP

本机 WorkBuddy 的 `@genie/agent-harness` 使用结构化 `toolCall`：

```ts
{
  toolCallId,
  kind: 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other',
  status: 'pending' | 'in_progress' | 'completed' | 'failed',
  title,
  name,
  content: Array<Content | Diff | Terminal>,
  locations,
  rawInput,
  rawOutput
}
```

服务端在 `toolInfoFromToolUse` 中根据工具输入生成 title、kind、content 和 locations。UI 不需要再解析工具调用。

### DeepSeek Harness

- LLM 流是类型化 `ContentBlock`：`text`、`reasoning`、`image`、`file`、`tool-call`。
- 原始流使用 `block-start`、typed delta、`block-end`，每个 delta 绑定稳定的 block index。
- 持久事件通过 Definition、Context 和 Node 投影，UI target 只读取自己的 snapshot。
- Location 明确区分 Turn 和 Step；Group Definition 拥有成员、顺序和摘要，不依赖相邻事件猜测。
- live 与 durable 内容使用稳定 key 替换，不重复插入。

### OpenCode

- assistant 内容持久化为 `text | reasoning | tool` 的类型联合。
- tool state 是明确状态机：`streaming | running | completed | error`。
- tool 记录包含稳定 id、name、input、content、metadata 和 created/ran/completed 时间。
- command、subagent、read、edit 等由明确状态机投影；shell 输出按 shellID 定向更新。
- 孤立 end 事件不会附着到任意未完成调用，而是作为真实异常处理。

### Codex TUI

- 工具调用通过稳定 `call_id` 更新同一 cell，不依赖“最近一个未完成调用”。
- command 根据解析后的语义分组成 read/list/search，而不是根据原始事件相邻关系分组。
- live output 和最终 output 分开，最终结果到达后替换流式预览。
- reasoning、exec、patch、notice、plan 等使用不同 cell 和正文形状。

### Vercel AI SDK

- UI message 由 typed parts 组成：text、reasoning、tool、file、source、data。
- tool invocation 包含稳定 `toolCallId` 和明确状态：input streaming、input available、approval requested/responded、output available/error。
- 工具输入输出与审批是同一调用状态机的不同阶段。

## 3. 当前实现的根本缺口

| 缺口                     | 当前实现                                              | 后果                                                |
| ------------------------ | ----------------------------------------------------- | --------------------------------------------------- |
| 没有操作模型             | 工具生命周期散落在 requested/started/completed/result | renderer 自行合并，恢复窗口不完整时容易错配         |
| 工具没有 stepIndex       | stepIndex 只在 status/message/checkpoint 上           | UI 只能继承最近 assistant step                      |
| 工具没有 parentId        | 没有显式父子关系                                      | 多工具步骤只能按相邻关系猜                          |
| 没有操作 kind            | renderer 维护 `TOOL_SPECS`                            | 每个业务工具都要加前端分支                          |
| body 只有 string         | `RunNode.body: string`                                | command、code、diff、image、text 无法使用不同渲染器 |
| 没有 typed content block | 结果统一 JSON/字符串截断                              | UI 无法知道该渲染终端、图片还是正文                 |
| reasoning 没有文本事件   | provider 丢弃 reasoning_content                       | 只能显示“思考中”，不能展示真实思考内容              |
| UI 直接扫描事件          | 问题、进度、提案在 panel 中再次解析 event             | 同一事件出现多套互相漂移的投影                      |
| 分组按相邻事件           | `groupRunNodes` 只看连续 process node                 | 跨 step 或恢复窗口时会错误合并                      |
| 工具展示规则在前端       | `TOOL_SPECS`、静默工具表、目标字段优先级              | 工具定义与 UI 元数据双源漂移                        |

## 4. 契约归属

运行操作不是通用 HTTP DTO，它的状态机、合法转换、step/turn 归属和投影规则属于 Agent runtime。

| 内容                                     | 归属                        | 原因                                       |
| ---------------------------------------- | --------------------------- | ------------------------------------------ |
| `AgentOperationKind/Status/Content`      | `@agent2live/agent-runtime` | 运行时语义与状态机                         |
| `AgentOperation`、transition、projection | `@agent2live/agent-runtime` | 只有 Agent loop 和 Tool Gateway 能正确产生 |
| `AgentRunTimeline` 构造                  | `@agent2live/agent-runtime` | 需要操作状态机和 runtime 内部上下文        |
| API/SSE DTO                              | `@agent2live/contracts`     | 跨进程边界需要 zod schema 和稳定序列化     |
| Renderer view model                      | `studio/agent-run`          | 只做 DTO 到 UI row 的展示映射              |

`@agent2live/agent-runtime` 依赖 `@agent2live/contracts`，因此不能反向让 contracts 导入 runtime 内部类型。避免循环依赖的方式是：

```text
agent-runtime operation model
  -> server boundary adapter
  -> contracts wire DTO + zod schema
  -> desktop
```

`contracts` 中的 operation DTO 只镜像传输字段，不重新定义操作语义。Server adapter 必须用 `satisfies` 和 golden fixture 证明输出字段与 runtime 模型一致。

## 5. 核心契约

在 `@agent2live/agent-runtime/src/operations/` 定义可持久化、可重放的运行操作模型。所有坐标由生产方给出，客户端不得猜测。

```ts
type AgentOperationKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'delegate'
  | 'other'

type AgentOperationStatus =
  | 'streaming-input'
  | 'pending'
  | 'running'
  | 'waiting-approval'
  | 'waiting-user'
  | 'completed'
  | 'failed'
  | 'cancelled'

type AgentOperationContent =
  | { type: 'text'; text: string; format: 'plain' | 'markdown' }
  | { type: 'terminal'; command: string; output: string | null; exitCode: number | null }
  | {
      type: 'code'
      filename: string | null
      language: string | null
      text: string | null
      showSource: boolean
    }
  | { type: 'diff'; path: string; oldText: string | null; newText: string }
  | { type: 'image'; assetId: string | null; mimeType: string; filename: string | null }
  | { type: 'file'; assetId: string | null; mimeType: string; filename: string | null }

interface AgentOperation {
  id: string
  runId: string
  turnIndex: number
  stepIndex: number
  parentOperationId: string | null
  kind: AgentOperationKind
  status: AgentOperationStatus
  title: string
  subtitle: string | null
  content: AgentOperationContent[]
  locations: AgentOperationLocation[]
  revision: number
  startedAt: number | null
  endedAt: number | null
  errorCode: string | null
}
```

约束：

- `id` 对一次 tool call 或 child operation 永久稳定。
- `stepIndex` 必填。生产方不能省略后让客户端用“最近步骤”继承。
- `parentOperationId` 表达工具内部的子操作；模型同一步骤的多个并列操作使用相同 stepIndex，不伪造父子关系。
- `revision` 单调递增，重复或过期更新直接丢弃。
- `content` 是有序类型块，不是 JSON 字符串。
- 大文本和图片使用受控截断或 asset 引用，不把二进制塞进事件。
- `rawInput`、`rawOutput` 只进入审计，不进入通用 UI 操作。

## 6. 运行时间线

统一读模型表达 Turn、Step 和 Operation：

```ts
interface AgentRunTimeline {
  runId: string
  turns: AgentTurn[]
  interactions: AgentInteraction[]
  usage: AgentRunUsage | null
  error: AgentRunError | null
}

interface AgentTurn {
  index: number
  status: AgentOperationStatus
  startedAt: number
  endedAt: number | null
  input: AgentMessagePart[]
  steps: AgentStep[]
}

interface AgentStep {
  index: number
  status: AgentOperationStatus
  title: string
  reasoning: AgentOperationContent[]
  message: AgentMessagePart[]
  operations: AgentOperation[]
}
```

Step 的 title 由生产方或服务端 projection 生成：

1. assistant 可见文本首行。
2. 该 step 第一个有意图文字的操作 title。
3. `运行操作`。

`stepIndex` 只用于内部归组，不直接显示在界面。Renderer 不再扫描 event 来决定标题或成员归属。

## 7. 工具展示元数据

展示语义属于工具定义，但与模型说明分离：

```ts
interface AgentToolPresentation {
  kind: AgentOperationKind
  title(input: unknown): string
  subtitle?(input: unknown): string | null
  inputContent?(input: unknown): AgentOperationContent[]
  hidden?: boolean
}
```

- Runtime 的工具注册表持有该元数据。
- Tool Gateway 在调用开始时生成 `AgentOperation`，结果到达时只更新同一 operation。
- 展示元数据会随操作更新持久化，避免运行时工具定义升级后改变历史展示。
- 未知工具、MCP 工具和插件工具回退为 `kind: other`、工具名标题、纯文本内容。

不允许 renderer 再维护工具 id 到文案、图标或目标字段的表。

## 8. 流式协议

保留两类流：

1. **审计流**：现有 AgentChunk，负责恢复、hash、安全证据和调试。
2. **操作流**：规范化后的 operation update，负责 UI。

操作流使用稳定身份和 revision：

```ts
type AgentRunUpdate =
  | { type: 'operation-started'; operation: AgentOperation }
  | { type: 'operation-content-delta'; operationId: string; blockId: string; delta: string }
  | { type: 'operation-updated'; operationId: string; revision: number; patch: OperationPatch }
  | { type: 'operation-finished'; operation: AgentOperation }
  | { type: 'interaction-requested'; interaction: AgentInteraction }
  | { type: 'step-finished'; stepIndex: number; status: AgentOperationStatus }
  | { type: 'turn-finished'; turnIndex: number; status: AgentOperationStatus }
```

规则：

- 内容 delta 按 blockId 追加；结构变化和终态使用完整 operation 替换。
- durable 终态到达后用同一 operationId 覆盖 live 内容。
- 高频 delta 在客户端按 animation frame 合并。
- revision 小于当前值的 update 丢弃；未知 operationId 的 progress 保持 pending 或进入诊断，不附着到最近操作。
- SSE 重连按 operation revision 和 raw chunk seq 各自续传。

## 9. Reasoning

当前 Provider 只把 `reasoning_content` 用于判断“只有思考没有正文”，没有传出文本，因此 UI 不可能完整展示真实思考。

Provider stream 增补：

```ts
type ProviderStreamEvent =
  | { type: 'text-delta'; blockIndex: number; text: string }
  | { type: 'reasoning-delta'; blockIndex: number; text: string }
  | { type: 'tool-arguments-delta'; blockIndex: number; callId: string; name?: string; delta: string }
```

Runtime 把 reasoning 作为 `AgentMessagePart.reasoning`：

- 只能作为折叠 text block 展示。
- 不进入 assistant 可见正文。
- live reasoning 与 durable message 使用同一 block id 替换。
- 产品若不希望展示 reasoning，只隐藏对应 renderer，不丢弃协议数据。

## 10. 请求与审批

审批和用户提问不再由 UI 扫 `tool.call.requested` payload 得到，而是正式 interaction：

```ts
type AgentInteraction =
  | { type: 'approval'; id: string; operationId: string; title: string; status: AgentInteractionStatus }
  | {
      type: 'question'
      id: string
      operationId: string
      questions: AgentQuestion[]
      status: AgentInteractionStatus
    }
```

`AgentRunPanel` 只读取 `AgentRunTimeline.interactions`。运行进度和工具结果也不再各自扫描 event。

## 11. Renderer 映射

Renderer 只根据 operation kind 和 content block 选择组件：

| 操作     | 判定                                             | 折叠行              | 图标      | 正文             |
| -------- | ------------------------------------------------ | ------------------- | --------- | ---------------- |
| 思考     | `kind=think`                                     | `思考`              | brain     | 文本块           |
| 模型文本 | message part text                                | 首行                | message   | 文本块           |
| 通用工具 | `kind=other` 且无专用 content                    | `工具 · 工具名`     | wrench    | 文本块           |
| 命令     | `kind=execute` + terminal content                | 运行命令            | terminal  | 终端代码块       |
| 脚本     | `kind=execute` + code content `showSource=false` | `执行脚本 · 文件名` | file-code | 无源码正文       |
| 读取图片 | `kind=read` + image content                      | `读取图片`          | image     | 失败时可展开原因 |
| 查看文档 | `kind=read` + file/text content                  | `查看文档`          | eye       | 单行或文本块     |
| 生成     | `kind=other/generate` + image output             | 生成目标            | sparkles  | 结果摘要或图片   |
| 派发     | `kind=delegate`                                  | `任务 · label`      | workflow  | 子任务摘要       |

标题规则：

- 固定工具 id 由 runtime 的展示元数据映射为中文语义，renderer 不维护工具 id 到文案的表。
- 模型动态生成的名称（脚本文件名、委托任务 label）保留英文原名，由生产方组合中文动作前缀。
- 未知工具使用 `工具 · 工具名` 兜底，任何折叠行都不单独出现原始 id。
- 已持久化的标题不含中文时，renderer 按 operation kind 补齐中文动作；含中文的标题保持原样。

折叠规则：

- `<details>/<summary>` 原生交互。
- 行尾 `>` 折叠，展开后旋转向下。
- 不再出现额外“查看内容”按钮。
- 同一 step 的 operations 在 Step 节点下渲染；operations 顺序由 step 内位置确定。
- 只有一个无正文 operation 时直接显示 operation；否则显示 Step 父行。

## 12. 旧数据兼容

增加一次性 legacy adapter：

- 只处理升级前已存在的 run。
- 根据 raw tool lifecycle + tool id 生成 `kind: other` 的降级 operation。
- 缺少 stepIndex 时生成单独 legacy step，不跨 step 猜测。
- 缺失 reasoning 文本时只显示 thinking 状态。
- 新 run 必须走新 operation 协议；legacy adapter 不写回数据库。

重启与历史分页：

- durable operation events 优先。
- 页面只加载 timeline 快照，不重新扫描完整 raw event 窗口。
- live update 与 durable snapshot 用 operationId/revision 合并。

## 13. 实施顺序

### 阶段 1：Runtime 契约与 golden fixtures

- 在 `@agent2live/agent-runtime/src/operations/` 定义 `AgentOperation`、内容块、timeline、interaction 和状态转换。
- 在 `@agent2live/contracts/src/agent/` 只增加传输 DTO 和 zod schema。
- Server adapter 把 runtime operation 投影为 wire DTO，并证明字段一致。
- 保存 3 类真实 run fixture：读取素材、命令执行、脚本+预览生成。
- 建立 raw audit 与 canonical operation 对照测试。

### 阶段 2：Runtime 投影

- Tool Gateway 产生 operation start/progress/finish。
- 工具定义提供 presentation metadata。
- 为每个 step 分配显式 stepIndex；为 delegate 分配 parentOperationId。
- Provider stream 增加 reasoning/tool argument block。

### 阶段 3：Timeline API / SSE

- 增加 operation 更新流和 timeline snapshot。
- UI feature flag 同时消费新旧模型，做差异日志。
- 验证实时、重连、分页、恢复窗口和终态替换结果一致。

### 阶段 4：Renderer 切换

- `AgentRunPanel` 改读 timeline。
- `ChatRunTrace` 改接 typed operation rows。
- 删除 `TOOL_SPECS`、工具名判断、相邻 process grouping 和 raw event question/progress 扫描。

### 阶段 5：清理

- 旧运行流读取函数只保留 legacy adapter。
- 所有新增工具只需提供 presentation metadata，不修改 UI。
- 删除旧的 activity label 特判和 body string 猜测。

## 14. 验收

- 新增一个 MCP 工具，不修改 renderer 即可显示标题、图标回退和正文。
- 新增 command 或 script 工具只提供 presentation metadata，UI 自动选终端/文件名形态。
- 同一 step 两个行为不同 step 两个行为不会合并。
- 恢复窗口缺少 request 时 orphan result 显示独立错误，不附着到其它调用。
- live 文本、reasoning、tool output 和 durable snapshot 使用同一 identity，无闪烁或重复。
- 同一步骤多个操作只显示一个父行。
- 未知工具不显示 raw JSON。
- 真实 reasoning 到达时可折叠显示；未到达时不显示伪文本。
- 所有 AgentRun 操作只需 server/tool 定义和通用 contracts 测试，不需要按展示文案反复修改 UI。
- Desktop 不直接依赖 `@agent2live/agent-runtime`；它只导入 `@agent2live/contracts` 的 wire DTO。
