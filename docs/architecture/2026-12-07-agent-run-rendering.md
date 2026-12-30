# Agent 运行操作模型

> 状态：部分实现（2026-12-13 修订）
> 日期：2026-12-07
> 范围：Agent runtime 事件、运行时间线读模型、Studio 运行流 UI

## 1. 结论

当前问题不是组件不够好，也不是缺少更多图标或折叠样式，而是缺少一层一等公民的“运行操作模型”。
runtime 的 `AgentOperation`、contracts DTO 与 renderer projector 已落地；剩余缺口见 §3。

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

## 3. 当前实现与剩余缺口

已落地：runtime `AgentOperation` 状态机、`operation.started/updated/finished` durable 事件、
contracts 操作 DTO、renderer 的 canonical projector，以及 live `reasoning.delta` 和
provider `reasoning_delta` 传输。

| 剩余缺口                    | 当前实现                                                             | 后果                                        |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------------------- |
| 没有 timeline 读模型        | renderer 从事件投影 operation；服务端没有 timeline snapshot          | 恢复窗口不完整时仍要客户端重放大量事件      |
| 没有 interaction wire 类型  | 审批/提问仍由 operation 与 run DTO 组合                              | 交互没有独立、稳定的读取模型                |
| 没有 delegate 父子关系      | `parentOperationId` 固定为 `null`                                    | 子 run 操作无法按派发链聚合                 |
| 旧渲染回退仍在              | `TOOL_SPECS`、`groupRunNodes` 仍服务 legacy/unknown 工具路径         | 新旧两套展示规则并存                        |
| operation 增量没有独立事件  | 只有 durable `operation.updated` 全量替换                            | 长输出只能按整块 operation 更新，缺流式增量 |
| reasoning 没有 durable 身份 | live `reasoning.delta` 可用，assistant message 不保存 reasoning part | 刷新后 reasoning 与 live 内容无法同 id 替换 |
| 分组仍按相邻 operation      | 小组聚合规则尚未按 step/turn 契约下沉到 runtime                      | 跨 step 恢复时仍可能错误合并                |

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

canonical 路径不维护工具 id 到文案、图标或目标字段的表；legacy/unknown 工具仍走 `TOOL_SPECS`
回退，见 §3。

## 8. 流式协议

当前实际协议仍只有 AgentChunk：

```text
durable: operation.started / operation.updated / operation.finished
live:    message.delta / reasoning.delta / status
```

规则：

- operation 以完整对象更新；没有独立的 `operation-content-delta` 事件。
- durable 终态到达后用同一 operationId 覆盖 live 内容。
- 高频 delta 在客户端按 animation frame 合并。
- 未知 operationId 的 progress 保持 pending 或进入诊断，不附着到最近操作。
- SSE 重连按 raw chunk seq 续传。

目标中的 `AgentRunUpdate`、`operation-content-delta`、interaction 与 step/turn 完成事件尚未实现；
在落地前，renderer 继续从 operation 事件与 run DTO 组合读取交互。

## 9. Reasoning

Provider 现在解析 `reasoning_content` / `reasoning` 并发出 `reasoning_delta`；runtime 将其投影为
live `reasoning.delta`，renderer 可在当前 operation 内折叠展示。未收到 reasoning 文本时仍只显示
“思考中”，不伪造内容。

当前实现与目标仍有差距：

- live reasoning 已可用，但 durable `assistant.message` 不保存 reasoning part，刷新后不能按同一
  block id 替换。
- 产品若不希望展示 reasoning，只隐藏对应 renderer，不丢弃协议数据。
- 结构化 reasoning 的持久化身份与重放规则尚未落地。

## 10. 请求与审批

目标形态是让审批和用户提问成为正式 interaction：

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

当前尚未实现 `AgentRunTimeline.interactions`；UI 通过 pending approvals 路由与 run DTO 组合读取
待审批项，提问由 `agent.ask_user` 的持久事件投影。后续落地 interaction 读模型后，`AgentRunPanel`
只读取 timeline interactions，不再自行扫描 event。

对话中的待审批和运行中提问统一渲染在输入区上方的交互停靠区，不进入可滚动消息流；
独立运行面板没有对话输入区时保留原位。声明使用专用审查界面的审批继续由该界面处理。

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
- 标准 operation 的标题由 runtime 写入时固化，renderer 原样展示，不再按 operation kind 二次补动作。

折叠规则：

- `<details>/<summary>` 原生交互。
- 行尾 `>` 折叠，展开后旋转向下。
- 不再出现额外“查看内容”按钮。
- 同一 step 的 operations 在 Step 节点下渲染；operations 顺序由 step 内位置确定。
- 只有一个无正文 operation 时直接显示 operation；否则显示 Step 父行。

图层状态/补层候选（`proposalSchema='live2d-layer-state/1'` 或 `candidateOperations` 非空）在候选卡
中使用整张 PSD 的合成预览：`beforeAssetIds[0]` 为当前中性合成，`afterAssetIds[0]` 为应用候选操作并
激活目标状态后的整图合成；不按 `candidateState` 做逐层对比。现有像素拆分层助手候选仍按
`candidateState` 做逐层对比与差异描边。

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

### 阶段 4：Renderer 切换（未完成）

- `AgentRunPanel` 改读 timeline。
- `ChatRunTrace` 改接 typed operation rows。
- 删除 `TOOL_SPECS`、工具名判断、相邻 process grouping 和 raw event question/progress 扫描。
  当前这些回退仍在 legacy/unknown 工具路径上使用，完成清理前不能宣称单一投影路径。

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
