# Agent 运行流渲染

> 状态：已定稿
> 日期：2026-12-07
> 范围：Studio AgentRun 的实时事件投影、通用轨迹展示和 Live2D 业务结果适配

## 1. 目标与边界

AgentRun 渲染只负责回答三个问题：

1. 当前在做什么。
2. 已经做了什么。
3. 哪里失败或需要用户处理。

它不承载事件审计。`checkpoint`、hash、工具准备记录和原始 payload 留给调试台；运行流只展示用户能读懂的动作、回复、结果和异常。

渲染链路固定为：

```text
AgentRunStreamItem
  -> RunEvent
  -> RunLedger
  -> RunTimeline
  -> AgentRunView
  -> ChatRunTrace
```

各层的职责与依赖必须保持单向：

| 层             | 职责                                 | 禁止               |
| -------------- | ------------------------------------ | ------------------ |
| API            | 读取、订阅、续传 AgentRun            | 理解工具或生成文案 |
| `RunEvent`     | 把持久事件和 live 事件归一为语义事件 | 依赖 React、Live2D |
| `RunLedger`    | 按稳定 key 合并事件生命周期          | 依赖 UI-kit 行类型 |
| `RunTimeline`  | 生成过程组和独立节点                 | 修改节点业务状态   |
| `AgentRunView` | 把时间线投影成可读标题、摘要、展开体 | 依赖具体页面       |
| `ChatRunTrace` | 只负责折叠、行、图标和可访问性       | 读取事件或领域类型 |
| Live2D 面板    | 接受/拒绝编辑候选、读取页面配置      | 自己解析事件       |

通用实现位于 `apps/desktop/src/renderer/studio/agent-run/`。`live2d` 只保留 `AgentRunPanel` 业务外壳，不再持有运行流投影、工具文案或 SSE hook。

## 2. 模块接口

```ts
interface RunTimelineInput {
  events: readonly AgentRunStreamItem[]
  now: number
  terminal: boolean
}

interface AgentRunView {
  headline: string | null
  rows: RunViewRow[]
}

interface RunViewRow {
  key: string
  label: string
  detail?: string
  body?: string
  status: RunPhase
  elapsedMs?: number
  defaultOpen?: boolean
  children?: readonly RunViewRow[]
}
```

`AgentRunView` 不引用 `ChatRunTraceStep`。面板通过一个无业务逻辑的适配器转换行类型；UI-kit 改 props 时只修改适配器。

`RunViewRow.status` 使用语义状态 `pending | running | settled | failed | cancelled`。`ChatRunTrace` 的 `running | completed | error | stopped` 只在适配器中出现。

## 3. 事件规范化

`normalizeRunEvents(items)` 只读取已知 payload，并丢弃无法构成用户可见变化的记录：

```ts
type RunEvent =
  | { type: 'assistant-start'; step: number | null; at: number }
  | { type: 'assistant-delta'; step: number | null; text: string; at: number }
  | { type: 'assistant-complete'; step: number | null; text: string; at: number }
  | { type: 'assistant-rejected'; attempt: number | null; at: number }
  | { type: 'user-message'; source: 'input' | 'steer'; text: string; at: number }
  | { type: 'tool-request'; callId: string; name: string; arguments: ToolArguments; at: number }
  | { type: 'tool-decision'; callId: string; decision: 'allow' | 'require-approval' | 'deny'; at: number }
  | { type: 'tool-start'; callId: string; at: number }
  | { type: 'tool-result'; callId: string; result: unknown; at: number }
  | { type: 'notice'; notice: RunNotice; at: number }
  | { type: 'usage'; inputTokens: number | null; outputTokens: number | null; at: number }
  | { type: 'error'; code: string; at: number }
```

规范化阶段不生成中文标题。`tool.call.prepared`、`tool.call.completed`、`checkpoint`、`finished` 不产生 `RunEvent`。

## 4. 节点归并

稳定 key 固定如下：

| 内容                   | key                      |
| ---------------------- | ------------------------ |
| 模型步骤               | `assistant:{step}`       |
| 无步骤号的兼容事件     | `assistant:event:{序号}` |
| 工具生命周期           | `tool:{callId}`          |
| 用户输入               | `user:{序号}`            |
| 候选、通知、错误、用量 | `{kind}:{序号}`          |

生命周期规则：

- `assistant-delta` 与同 step 的 `assistant-complete` 使用同一个节点；完整文本到达后替换 delta，不追加空帧，也不先清空。
- 空 `assistant-complete` 不生成可见节点。
- `thinking` 只有在没有同 step 回复节点时创建思考节点；正文或工具调用开始后移除思考占位。
- 工具节点在 request 时创建，在 result 时结束。拒绝立即结束为 failed。
- 工具完成标题由工具目录重新计算，不能在结果到达后仍保留“正在…”。
- `tool.result` 找不到 request 时创建仅有结果的节点，保证恢复窗口不完整时仍可读。
- `child.result` 表示子 run 自身流里的最终结果；父 run 的派发结果来自 `tool.result.output`，不能重复成两个顶层节点。
- 未识别事件静默忽略，不生成原始事件行。

## 5. 工具展示目录

`tool-copy.ts` 是唯一的工具文案入口，返回结构化描述：

```ts
interface ToolCopy {
  category: ToolCategory
  label: string
  target: string | null
  silent: boolean
}
```

规则：

- 标题只由工具 id 和参数生成，不从结果文本推断工具名。
- 已知工具给稳定动作；未知工具回退到工具 id，目标使用通用字段优先级。
- `orchestration.dispatch` 的目标优先取 `label`，其次取 `task` 首行，并直接作为标题，不添加“派发 ·”前缀；副标题显示 `definitionId`。
- 进行时只在 `pending | running` 使用；`settled | failed | cancelled` 使用完成时。
- `agent.tool_result.read` 等内部工具默认静默，不出过程行。
- 目标值截断到 40 字符；hash、调用 id 和绝对路径不作为目标。
- 结果摘要按工具类型提取；原始 JSON 只进入展开体，且必须脱敏和截断。

## 6. 分组规则

连续的过程节点组成过程组：

```text
tool | dispatch | reasoning | notice
```

`user`、有正文的 `assistant`、`proposal`、`error`、`usage` 都是分组边界。

过程组输出规则：

- 只有一个可见成员时不额外套组。
- 多个成员时折叠为一行；展开后逐行显示成员。
- 已结束组标题为 `运行了 {n} 步`，第二行为类别计数，如 `读取 1 · 定位 1`。
- 运行中组标题取最近开始的未完成过程，第二行为当前类别计数。
- 类别只按工具 id 归类，不按参数、结果或文件数归类。
- 子 run 的内部工具不进入父组计数。

## 7. 展示密度

| 元素         | Compact | Standard | Verbose |
| ------------ | ------- | -------- | ------- |
| 运行展开内容 | 不显示  | 显示     | 显示    |
| 行第二摘要   | 隐藏    | 显示     | 显示    |
| 运行中的组   | 折叠    | 展开     | 展开    |
| 已结束的组   | 折叠    | 折叠     | 展开    |
| 工具原始输出 | 隐藏    | 折叠     | 折叠    |

内部账务事件在任何密度下都不显示。

## 8. 流式与性能

- live delta 在 hook 内按 animation frame 合并，一次 flush 最多触发一次 `setEvents`。
- 投影只在事件批次变化、密度变化、终态变化或秒级时钟变化时执行。
- 正文只保留脱敏后的有限长度；投影不重复扫描已经完成的目标和结果。
- 进行中的耗时由 `now - startedAt` 计算；没有开始时间时不显示耗时。
- durable 完整回复使用同一稳定 key 覆盖 live 内容，界面不应出现“先清空再追加”的闪烁。

## 9. Live2D 适配

`AgentRunPanel` 保留以下业务职责：

- 读取 run 状态、审批、结构化提问。
- 停止、继续、引导和回答。
- 在 `Live2DEditRun` 处于 `preview_ready` 时提供接受/拒绝。
- 把 `AgentRunView` 转成 `ChatRunTrace` props。

它不再持有：

- `run-timeline`、`run-tasks` 或工具文案表。
- `live2dKeys.agentRun` 的通用运行订阅。
- 原始事件列表或事件名称映射。

通用运行订阅 `useAgentRun` 位于 `studio/agent-run/`，使用 `@studio/api` 的 `queryKeys.agentRun` 和通用 AgentRun 端点。这样 Art、Live2D 和后续 Pet 可以复用同一套运行流。

## 10. 验收

- `studio/agent-run` 不导入 `@studio/live2d` 或任何 Live2D 类型。
- 投影结果不导入 `@agent2live/ui-kit`。
- 连续两次工具调用在 Standard 档显示为一个组，标题为 `运行了 2 步`，摘要为 `读取 1 · 定位 1`。
- 工具结束后标题从“正在读取文档”变为“读取文档”。
- 空回复不产生可见步骤，也不导致闪空。
- 派发标题使用参数 `label`，结果摘要包含子 run 状态，不生成额外的顶层子任务结果行。
- 50 个连续 delta 只归并到一个 assistant 节点。
- 运行时所有账务事件都不出现在轨迹。
