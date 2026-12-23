# 全项目统一 Agent Harness 设计

> 状态：已批准（2026-11-28，2026-12-13 修订，2026-12-18 修订，2026-12-18 移除 run 级墙钟）
> 日期：2026-11-27
> 包名：`@agent2live/agent-runtime`
> 核心实现：`AgentHarness` 接口与 `createAgentHarness` 工厂

## 1. 背景与目标

当前应用中的 AI 调用分散在提示词反转、建议、同步、立绘准备、图层修改和绑定修改中。阶段各自
管理 Provider、Job、上下文和候选生成，会产生不一致的超时、审计、工具权限、沙箱和恢复行为。

目标是在整个项目中只维护一个 Agent Harness：

- 提供唯一 Agent Loop、运行图、恢复、中断和事件流。
- 支持单 Agent、运行时 pipeline 编排的多 Agent 工作流和受控并行子任务。
- 约束模型文本、工具调用、候选、checkpoint 和审计 chunk。
- 支持版本化 Skill、工具白名单、预算和审批。
- 管理动态生成脚本的沙箱执行。
- 为立绘工作台、Live2D 四页和后续桌宠 AI 提供同一套运行语义。

## 2. 非目标

- 不把 PromptVersion、ArtVersion、Live2DDocument 等业务规则搬进 Harness。
- 不允许 Harness 直接写业务数据库或直接采用候选。
- 不允许模型递归创建无上限的子 Agent。
- 不以 monkey patch、模块替换或“模型承诺不联网”代替真实沙箱。
- 不在 Phase 2 支持所有平台的动态脚本。非 macOS 平台先阻止执行。
- 不要求 Phase 2 的每个简单任务都启动多个 Agent。

## 3. 反目标

- 每个工作台各有一个 Provider 循环。
- 每个页面单独实现超时、重试、取消、审计和候选校验。
- 模型返回自由文本后，由业务代码猜它想修改什么。
- 工具调用参数未完成时直接执行。
- AI 生成脚本在 sidecar 或 Electron renderer 中直接运行。
- Skill 改写后自动继承旧权限。
- 某个子 Agent 直接接受产物或修改正式文档。

## 4. 已选择方案

### 4.1 包结构

采用一个公共包，内部模块化：

```text
packages/agent-runtime/
  src/
    approvals/       审批行与用户决定
    budget/          预算账本与预算解析
    context/         投影装配与 token 估算
    events/          事件发射与持久事件信封
    external/        外部 Agent 运行器适配
    harness/         会话、循环调度、恢复、交互、编排与组合根
    interaction/     提问、转向/补充上下文与审批门
    loop/            单 Agent 循环与 Provider 重试
    operations/      结构化操作与展示声明
    pipeline/        确定性 pipeline 执行器、阶段边界与子 run 等待
    output/          输出契约编译
    persistence/     工具结果与 assistant 历史压缩
    policy/          工具权限判定
    recovery/        中断分类
    replay/          事件链重放重建
    sandbox/         脚本沙箱工具
    skills/          Skill Runtime
    tools/           工具注册表、内置工具与结果读取
    contracts.ts     运行契约与事件类型
    index.ts         包公共入口
```

单元测试与源码同目录放在 `__tests__/`，不平铺到正式文件旁。

公开包名保持 `@agent2live/agent-runtime`。业务依赖 `AgentHarness`，不直接依赖内部模块。

Harness 不依赖 Fastify、SQLite、Electron 或具体业务包。Sidecar 通过 `HarnessDeps` 注入以下
Host Adapter：

- `definitions`（AgentDefinition 注册表）
- `providerGateways`（Chat/Vision 能力与请求）
- `toolGateway`（宿主工具来源）
- `runStore`（run、事件、会话与审计行）
- `eventSink` / `eventBus`（durable 写入与进程内通知）
- `skillStore`
- `snapshots` / `artifacts`、`baseVerifier`
- `media`、`clock`、`ids`
- `toolHooks`、`completionGuard`（宿主级执行钩子）

### 4.2 沙箱方案

动态脚本使用操作系统沙箱：

- Phase 2 默认后端：macOS `/usr/bin/sandbox-exec` + Node `--permission`。
- 脚本运行时：由宿主持有的 Node（桌面内为 Electron Node）运行；profile id 按实际运行时派生（`node<major>-typescript/1` 或 `electron-node<major>-typescript/1`），并记录实际 Node 版本。
- 不安装新依赖，不访问网络，不启动子进程。
- 输入只读，只有 `output` 与 `evidence` 可写（两者都计入输出限额）。
- 缺少或无法验证原生后端时 fail closed。
- 后续提供 Linux `bubblewrap` 和 Windows AppContainer 后端。
- 容器后端只作为 CI/高级模式，不作为桌面默认依赖。

## 5. Agent Harness 分层

```text
AgentHarness
├── RunCoordinator
├── LoopEngine
├── OrchestrationEngine
├── ContextAssembler
├── ProviderGateways
├── ToolRegistry
├── SkillRuntime
├── SandboxBackend
├── RunStore / EventSink
├── InvocationAudit
├── PolicyEngine
├── ApprovalGate
├── RolloutBudget
└── ArtifactStore
```

### 5.1 RunCoordinator

负责创建运行、加载定义、恢复 checkpoint、请求取消、接收用户转向与上下文补充、关闭运行和调度
运行图。运行状态为：

```text
queued
running
waiting_approval
waiting_user
waiting_child
completed
failed
cancelled
unknown_outcome
```

`waiting_approval` 与 `waiting_user` 分别等待审批决定与用户对运行中提问的回答；两者都持久化，
进程重启后按事件日志恢复。排队中的转向与补充上下文不改变运行状态，在步骤边界领取。

`waiting_child` 表示 pipeline 父 run 正在等待阶段子 run：`ctx.runAgent` 创建子 run 后父 run
进入 `waiting_child`，子 run 收敛后回到 `running`；最后一个活跃子 run 收敛后父 pipeline 在
`pipeline(ctx)` 内继续下一阶段。状态须如实反映等待子级，供 UI 呈现与崩溃恢复识别。

每个步骤边界写入一条 durable `checkpoint` 事件，内容至少包括：最近的 durable seq 与事件链
hash、投影 ID 与版本、base 状态 hash 集合、当前步骤序号、已累计预算与快照引用 hash。
写入端始终显式记录预算计数与快照引用 hash；读取旧检查点时缺少预算与快照字段按空预算与内联
快照归一，仍参与水位与快照校验。checkpoint 与其它事件同表追加，不单独维护存储；它是恢复的
唯一入口，恢复不按消息内容猜断点。

终态不可自动重试。需要重试时由业务创建新 run，并显式记录因果关系。run 内对 Provider 的单次
调用按模块默认策略自动重试（429/5xx/超时），重试只发生在步骤内部、不改变终态语义：请求字节
保持不变，每次重试等待前写入 durable `api.retry` 事件，退避可被取消且受 token 预算约束。
首次尝试的增量照常投影；一旦进入重试，后续增量抑制，最终以 durable assistant.message 为准。
模块默认额外重试 2 次、指数退避基数 500ms、单次等待上限 8s；为保证事件链与
请求 hash 的确定性，不在运行时引入随机 jitter。

进程重启后对待非终态 run 按中断位置分类：

| 中断位置                                 | 处理                                                   |
| ---------------------------------------- | ------------------------------------------------------ |
| `waiting_user`                           | 从事件日志重建问题，恢复等待                           |
| `waiting_child`                          | 子 run 先恢复或收敛，父 run 从最后一个 checkpoint 继续 |
| 只读工具执行中（`sideEffect=none/read`） | 可重新执行该工具后继续                                 |
| 有副作用工具执行中                       | 标 `unknown_outcome`，不重放                           |
| 受控重放越过可判定边界                   | 标 `unknown_outcome`，保留真实超时/未知副作用错误码    |
| `waiting_approval`                       | 审批结果不可判定，标 `unknown_outcome`                 |
| 模型调用中（无副作用）                   | 从最后一个 checkpoint 重试该步                         |

resume(runId) 恢复前必须重验最近 checkpoint 记录的 base 状态 hash 集合：

- 全部一致：按原计划继续执行。
- 任一不一致（期间用户或另一 run 修改了 scope 文档）：run 转为 failed，错误码
  `AGENT_RESUME_BASE_CHANGED`，附变更对象清单。
- 不自动 rebase，不重放旧工具结果：工具结果与 base 状态强耦合，跨 base 重放会制造不一致
  候选。是否基于新 base 重新发起 run 由业务决定，并按上述因果关系规则记录。
- resume 后的 run 对用户锁定块仍然只能建议，不能覆盖。

注册表只提供当前定义；恢复按 run 记录的 `definitionId@definitionVersion` 绑定定义，版本缺失时
直接以 `AGENT_DEFINITION_NOT_FOUND` 失败收敛，不借用其它版本继续推进。恢复重放中断的只读工具
时，按调用审计行记录的 `toolVersion` 绑定对应工具定义并校验持久化 `inputHash`；版本未注册或哈希
不符时拒绝重放。恢复重放补齐工具结果的同时收尾已持久化的标准 `operation`（发 `operation.finished`），
重放已有工具结果不会重复执行工具或重复计入预算。

### 5.2 LoopEngine

单 Agent 循环：

```text
加载 AgentDefinition
→ 加载 Skill 和上下文投影
→ 领取步骤边界输入（转向指示、补充上下文）
→ 调用 Provider
→ 解析完整 tool call
→ 策略/预算/工具 schema 校验
→ 执行工具
→ 记录 tool result
→ 继续下一轮
→ 校验最终 structured output
→ 产生 proposal/child result/message/checkpoint（子 run 只产生 child result）
```

停止条件包括正常输出、预算耗尽/上下文装配失败、单次工具/Provider 超时、审批超时/拒绝、用户取消、
策略拒绝、完成守卫拒绝、Provider 内容过滤和未知副作用；run 不设墙钟硬上限，步数与工具调用只记账，
不单独终止运行。
Provider 返回 `content_filter` / `content_filtered` 时，无论流式还是非流式，都按
`PROVIDER_CONTENT_FILTERED` 终止；已流出的文本只用于实时展示，不落成 assistant 消息，
不能归因成输出 schema 错误。

AgentDefinition 支持两种执行模式：

- `model`：需要 Chat/Vision Provider，由 LoopEngine 驱动。
- `tool_workflow`：由固定工具 DAG 执行，不要求语言模型；See-through、确定性审计和模型验证使用该
  模式。它仍共享 AgentRun、事件、审计、预算和取消机制。

`tool_workflow` 不代表可以绕过统一 Harness；它是 Harness 内不需要模型调用的运行类型。

#### 5.2.1 预算与上下文治理

预算是显式上限，计数不是闸门；不存在默认 token 预算或强制收尾回合：

- 能力：`ProviderCapabilities.chat.contextWindowTokens` 来自预设目录或 `/models` 5 字段解析；
  缺失时运行时统一回落 32k，不在发现阶段伪造默认。`ProviderCapabilities.chat` 只保留真实可
  投影字段（`maxImages`、`maxPromptChars`、`supportsVision`、`maxOutputTokens`、
  `contextWindowTokens`），不再有 `supportsStructuredOutputs` / `supportsPromptCache` /
  `supportsContextManagement` 开关；模型统一以 `json` 模式请求并在 system 文本携带输出契约。
- 上下文：`resolveMessageBudget` 以 `reservedCompletionTokens = min(maxOutput, 20_000)` 与
  `messageBudgetTokens = min(contextBudgetTokens ?? usable, usable)` 解析单次装配上限；
  显式 `contextBudgetTokens` 只在跨轮会话/摘要定义保留（board.prompt、pet.direct_chat、
  agent.debug.chat、agent.session.compact），其余定义按模型窗口推导。装配与压缩统一消费
  `ContextManager` 校准后的 `effectiveBudget`（`ContextAssembleRequest.budgetTokens`）。
- 计量：`usage.inputTokens` 是包含缓存命中的总 prompt token，`cachedInputTokens` 是其中缓存
  命中子集（provider 未上报时为 null/省略）；`billableTokens = max(0, input - clamp(cached, 0, input)) + output`
  用于 `tokenBudget`、共享账本、警告阈值与耗尽判定，`usage` 事件保留 raw/cached 与
  `estimatedInputTokens` 诊断字段。
- `warning`：用量达到上限 80% 时发 `budget.warning`，并把剩余额度写入 `budgetReminderSection`；
  只提醒，不限制工具，也不冻结高成本工具。事件携带 `scope`（`run` / `rollout`）与 `ledger`
  （`usedTokens` / `limitTokens`），`remainingTokens` 按触发维度计算（共享账本触发取共享账本
  剩余，本 run 触发取本 run 剩余）。
- `exhausted`：token 预算或共享账本越界时，在当前请求完成后的记账/判定边界发带同一
  `scope`/`ledger` 的 `budget.exhausted` 与 error 事件，返回 `status=failed`，错误码分别为
  `AGENT_BUDGET_TOKENS`、`AGENT_BUDGET_ROLLOUT_BUDGET`。
  一次响应允许越限（后记账）；没有禁工具收尾请求。`tokenBudget` 与共享账本上限取最小。
- 时间边界：run/子 run 没有墙钟硬上限（对齐 Claude Code、Codex 与 DeepSeek Harness）；
  单次 Provider 请求超时（180s）、工具 `timeoutMs`、沙箱脚本 self-deadline、审批超时、用户取消
  与租约恢复负责超时与滞停收敛。排队、等待审批、等待子 run 与进程停机不会触发 run 级失败。
- 上下文超限：先丢媒体，再折叠工具结果与 assistant 纯文本；连续失败 3 次后停止重试并直接
  以 `CONTEXT_BUDGET_EXCEEDED` 失败。会话历史按最近窗口与摘要压缩，仍超时依次丢历史图片、
  缩短 checkpoint、丢弃旧 run 并记 `context.truncated`（`history_trimmed`）。摘要压缩
  （`compactionStrategy: 'summary'`，默认 `clear`）的 provider usage 计入同一账本并写入
  `context.summarized` 事件；摘要结果必须小于被替换片段，否则抛
  `CONTEXT_BUDGET_EXCEEDED`（`reason: summary_not_smaller`）计入连续失败。

步数与工具调用继续计数并写入检查点，只用于审计与 UI，不再作为终止条件。pipeline 定义决定
失败处理策略：图层优化按降级语义保留阻塞或降级提案，失败子 run 的 id 进入提案载荷的
`degradedBy`；绑定优化按 fail workflow 语义抛出 `AGENT_PIPELINE_FAILED`。

#### 5.2.2 快照输入的步骤

工具步骤的输入有两种形态：静态值，或从 run 固定快照派生的函数：

```ts
type ToolWorkflowStep =
  | { toolId: string; input: unknown }
  | { toolId: string; inputFromSnapshot: (snapshot: unknown) => unknown }
```

`inputFromSnapshot` 只对冻结的 run 快照求值一次。函数本身从不序列化或持久化：工具调用请求、
输入 hash、事件与重放都只消费解析后的 JSON 字节。步骤因此不能从可变的业务表或工具闭包读取
输入——需要随版本变化的输入必须先进入快照。解析结果不做预校验，仍由工具自身的输入 schema
在正常边界拒绝不合法参数。

领域接入按 `scope.kind` 注册：每个领域提供自己的 definition、工具、快照解析与基底重验，
由唯一 Harness 在创建 run 与恢复时按 scope 分派；重复的 scope 种类、definition 身份或工具 id
在装配阶段直接拒绝。领域注册是唯一的扩展缝，业务不得另建 Provider 循环、沙箱或运行存储。

#### 5.2.3 完成守卫

完成守卫在最终输出交付前执行一次，用于表达“必须满足才能完成”的宿主门禁，而不是编排专属逻辑。
编排守卫与宿主守卫并行执行，两者都运行，任一拒绝即拒绝；宿主守卫抛异常按拒绝处理，错误码
统一为 `AGENT_COMPLETION_GUARD_FAILED`，避免门禁被异常绕过。守卫可返回 `degradedBy`，由输出
信封记录降级来源。

守卫只读 `run` 与 `definition`，不能改写工具结果、提案内容或运行状态；拒绝时写入 durable
`error` 事件后终止 run。guard 在 `createAgentHarness` 装配时注册，不进入 AgentDefinition，
也不暴露给模型。

### 5.3 PipelineRunner

多 Agent 编排由运行时的确定性 pipeline 执行器承担，不再由模型通过派发工具决定控制流：

```text
PipelineAgentDefinition
├── allowedChildren[]（精确 id@version 的子定义白名单）
├── pipeline(ctx)（运行时执行的确定性控制流）
├── outputSchema / proposalSchema
└── limits（token 预算等显式可选项）
```

- 父 run 的 `kind: 'pipeline'` 没有系统提示词、工具循环与上下文装配；`ctx.stage(stageId, fn)`
  声明可观察阶段，`ctx.runAgent(slotId, request)` 创建或复用子 run 并等待终态。阶段内并发通过
  `Promise.all`，条件分支与失败策略由 `pipeline(ctx)` 代码决定。
- 子 run 由 `createChildRun` 以 `child:<parentRunId>:<slotId>` 为幂等键创建，自动复用已有 run；
  等待期间父 run 处于 `waiting_child`，子 run 收敛后回到 `running`。取消父 run 会级联取消所有
  活跃子 run；等待不使用轮询或工具内隐式超时，子 run 的 token/共享预算与单请求/工具超时负责其执行边界，
  父 pipeline 不设墙钟 deadline，也不因等待子 run 失败。
- `PipelineChildResult` 返回 `completed`/`failed`/`cancelled`/`unknown_outcome` 与结构化载荷；
  非 `completed` 子 run 计入最终 proposal 的 `degradedBy`。子 run 的最终输出是 `child_result`，
  只有根 pipeline run 通过 `outputSchema` 校验生成唯一 proposal。
- 子 run 继承父 run 的 scope、Provider 配置与共享 `RolloutBudget`；子定义使用独立 Session，
  `parent_run_id` 与 `parent_session_id` 持久化父子关系，子消息不写入父会话历史；子 definition
  必须是 `kind: 'child'`，不能创建下一层子 run。
- 阶段以 durable 事件 `pipeline.stage.started` / `pipeline.stage.completed` 记录，完成事件携带
  `status` 与 `children`（`slotId`、`childRunId`、子定义版本、终态、结果 hash 与错误码），并附加
  `childrenSummary`（completed/failed/cancelled/unknownOutcome）；stage 的 `status` 由子 run
  终态推导：任一子 run `failed`/`unknown_outcome` 记为 `failed`，否则任一 `cancelled` 记为
  `cancelled`，否则 `completed`；子 run 失败仍作为数据进入 `degradedBy`，不改写根 run 错误
  归因。恢复时重跑 `pipeline(ctx)`，按
  `slotId` 复用子 run、按 `stageId` 去重阶段事件；请求或阶段结果不一致以
  `AGENT_PIPELINE_REPLAY_MISMATCH` 失败。旧 `orchestration.dispatch`、阶段守卫、`childBarrier` 与
  `child.settled` 已删除。

### 5.4 ContextAssembler

负责把 run 的领域输入装配为每一步的模型上下文。领域文档可达数 MB，而模型上下文必须有限、
可重放，并与运行中的用户编辑隔离。

输入快照与投影：

- 业务在 createRun 时固定输入快照：scope 对象、版本 ID 与状态 hash。run 期间投影只读该快照；
  运行中的用户编辑不改变已固定快照，resume 时按 5.1 的 base 重验规则处理。
- 投影是纯函数 `ContextProjection(snapshot, runContext) -> ContextSection`，带投影 ID 与版本；
  同版本投影对同一快照产出相同 hash。
- AgentDefinition 声明所需投影及顺序。业务不能绕过投影直接把自由文本塞进模型上下文；领域
  信息只能来自投影、工具结果或结构化用户输入。

投影视图分三类：

| 视图        | 内容                                         | 进入方式                |
| ----------- | -------------------------------------------- | ----------------------- |
| `summary`   | 图层树概要、参数表范围、诊断列表等结构化摘要 | 组装时内联，各带 schema |
| `sampled`   | 裁剪图、预览图等采样媒体                     | 组装时内联，张数受预算  |
| `on-demand` | 其余一切领域细节                             | 不预装，由只读工具现查  |

结构文档（准备、图层、绑定）不得整份序列化进上下文；sampled 视图只引用资产 ID 与 hash，
媒体本体不进入事件流。

上下文预算：

- AgentDefinition.limits 的 `contextBudgetTokens` 只在保留的 4 个会话/摘要定义显式设置，
  其余按模型窗口推导（未知窗口回落 32k）。
- Provider 重试：模块级默认常量 `DEFAULT_MAX_API_RETRIES = 2`（额外尝试次数，0 表示关闭）与
  `DEFAULT_API_RETRY_BASE_MS = 500`（退避基数）；不再提供定义级覆盖字段。只有网关透传
  `retryable` 的错误才重试；不按错误码猜。等待取指数退避与 `retryAfterMs` 提示的较大者，
  再受 8s 单次上限约束。
- 运行期资源上限：媒体保留最近 2 步、每步最多 4 张（模块常量 `RUNTIME_MEDIA_MAX_STEPS` /
  `RUNTIME_MEDIA_MAX_PER_STEP`）；模型可见工具结果受单一全局上限 `AGENT_TOOL_OUTPUT_LIMIT`
  （40,000 字节）约束，超限返回头尾窗口结构化 JSON 占位 `{truncated,callId,readWith,bytes,head,tail}`，
  durable `tool.result` 保存全文并可经 `agent.tool_result.read` 回读（回读工具不受单条可见
  上限截断，契约上限 `AGENT_TOOL_CONTRACT_OUTPUT_LIMIT`）。单条 assistant 消息的全部工具结果
  仍共享 200,000 字节折叠预算；不再提供定义级可见字节覆盖字段。
- 预算分层：system 与 Skill 指令、领域投影、消息与工具结果各占份额，并保留 headroom。
- 媒体 token 估算：装配前先解析媒体引用，按 `mediaTokenEstimate(width, height)`（缺尺寸回落
  800）计入预算并按修正后总媒体 token 从后往前丢弃。
- 超预算处理顺序：先减少 sampled 张数；仍超时折叠工具结果，再折叠 assistant 纯文本，每步
  产生替换后重试装配；仍失败或无候选时计入连续失败，达到 3 次后不再重试并直接失败，错误码
  `CONTEXT_BUDGET_EXCEEDED`。Provider 返回 400/422 上下文超限时触发一次反应式折叠重试。
- 历史压缩：历史超过解析上限的 85% 时，较早的工具结果折叠为固定占位文本，最近 4 条保留原文；
  同一步骤内较早的纯文本 assistant 消息也折叠为固定占位，最近 2 条保留，带 toolCalls 的
  assistant 消息不折叠。触顶导致装配失败时按上述顺序强制折叠并重试。定义通过
  `compactionStrategy: 'clear' | 'summary'` 选择策略（默认 `clear`）；`summary` 用模型把最老
  消息段压成结构化摘要，保留最近两条原文，摘要调用受 run token 预算/取消约束，usage 计入同一
  账本并写入 `context.summarized.usage`；摘要结果不短于被替换片段时按
  `CONTEXT_BUDGET_EXCEEDED`（`reason: summary_not_smaller`）计入连续失败，连续失败达到 3 次按
  `CONTEXT_BUDGET_EXCEEDED` 终止。压缩由 `ContextManager` 统一选择策略与 token 校准，token
  估算优先使用 Provider usage 校准阈值，装配也消费校准后的 `effectiveBudget`。
- 每次截断记录审计事件：媒体截断与历史裁剪写 `context.truncated`（裁剪原因 `history_trimmed`），
  折叠工具结果写 `context.compacted`，折叠 assistant 消息写 `context.assistant_compacted`，
  摘要压缩写 `context.summarized`（带被替换消息的 seq/角色/hash、sourceHash 与可选 usage，
  重放按事件载荷还原模型可见摘要消息）。

多 Agent 聚合：

- 子 Agent 向父 pipeline 回传 child result，不回传 transcript；child result 有独立 schema 与单条大小
  上限。
- 同一 pipeline 的子 run 继承同一冻结快照范围；子 run 使用独立会话与投影。
- 子 run 共享父链的 `RolloutBudget`；阶段任务输入由 `pipeline(ctx)` 从冻结快照与先前子结果构造。

### 5.5 PolicyEngine

策略引擎是工具执行的唯一权限判定者，业务工具不得自行决定权限。

决策输入：run 的 definition、scope、工具白名单、`ToolDefinition.sideEffect` 与 `approval`
声明、风险等级、run 当前状态。决策输出只有三种：`allow`、`deny`、`require_approval`。

固定规则：

- 白名单外工具一律 deny（`AGENT_TOOL_NOT_ALLOWED`），不进入审批流程。
- `sideEffect=read/none/proposal` 默认 allow。
- `sideEffect=workspace-write` 默认 require_approval；`external` 按 definition 的策略，默认
  require_approval。
- 写工具必须携带 base hash，且其 scope 必须属于 run 的 scope；不满足即 deny。
- 工具声明 `capabilities: PermissionCapability[]` 时，策略判定额外读取本地权限策略：`deny`
  直接返回 `PERMISSION_DENIED`（不进入审批/执行），`ask` 返回 `require_approval`
  （`PERMISSION_ASK`），`allow` 不削弱工具自身的 `approval: 'always'`。多个 capability 取最严格
  交集（deny > ask > allow）。
- 外部模型/图像 Provider、See-through 分解、远程 MCP 与自定义 HTTP 工具映射到 `network`；
  本地文档读写与已隔离的 OS 沙箱脚本不映射为 `files/commands` 审批；工具本身没有声明
  capability 时不参与权限审批。
- `user-only` 级动作只由本地 UI 执行，不注册给任何 definition。
- 策略判定结果与其依据（规则 id）进入审计；策略拒绝不消耗工具预算之外的资源。

### 5.6 持久执行与会话

Agent 层同时支持任务型 run 与会话型长运行，两者共享同一套持久执行语义：

- Session 与 run 为一对多：一个 session 可以有多个 run；run 记录 `session_id`。会话历史只包含
  该 session 内的顶层 run（`depth = 0`）；子 run 使用独立 session，不进入父会话历史。
- 终态不可重入；终态后的重试必须创建新 run，并通过因果关系字段（`caused_by_run_id`）显式记录。
  终态之前的 Provider 调用重试属于步骤内部行为，不创建新 run。
- 事件恢复：按 §5.1 的中断分类表处理；`waiting_user`、`waiting_child` 与只读工具中断可恢复，
  有副作用中断与 `waiting_approval` 标 `unknown_outcome`。
- 启动扫描：进程启动时扫描非终态 run，按中断分类表恢复或收敛。审计事件与终态在同一事务提交，
  并以扫描时的状态和事件尾 hash 作为 CAS 前提，竞争失败不得留下孤儿事件。
- worker lease 与 heartbeat 由宿主调度器提供，lease 丢失的 run 不得继续写入事件。
- `message.delta` 与 `status` 只服务实时推送；模型可见历史以合并后的消息与 durable 事件为准，
  delta 合并规则固定且可重放。
- SSE 支持 `after=<seq>` 断线重连，重放跨度不受内存限制（以持久事件为准）。
- Session 压缩：根 run 的会话历史达到上下文预算的 75% 时，直接向 Provider 请求一次结构化摘要，
  不创建摘要 run、不编译工具注册表；结构化输出不可用时退回 json 模式并附加输出契约，解析失败
  只 repair 一次。提交前重新投影并比对来源 hash，成功后写 `session.compacted`（`summaryRunId: null`），
  摘要检查点作为 system 消息进入后续历史。同一会话同一来源 hash 的并发压缩共享一次请求；连续
  失败 3 次后停止重试，超预算无法压缩时退回本 run 的折叠策略。
- run 内历史压缩：工具结果与纯文本 assistant 消息按 §5.4 折叠，并分别记录
  `context.compacted` 与 `context.assistant_compacted`。两类折叠都不删除原始 durable 事件，
  重放按事件 seq 与 callId 还原模型可见历史；压缩不得改变模型可见请求的重建结果。

### 5.7 ArtifactStore

大结果与产物不进入事件流，经 ArtifactStore 管理：

- 接口覆盖：staging artifact（工具/沙箱候选）、evidence（沙箱结果清单）、child-result artifact。
- 每个 artifact 带内容 hash、media type 与生产者 run id；引用一律用 ID + hash。
- 读取必须绑定已授权的 run id；内容 hash 不是访问凭证，父/子 run 需要读取共享产物时显式授权。
- 子结果超过载荷上限时必须写入 `child_result` artifact，并在写入时授权子 run 与父 run；缺少
  存储或写入失败按失败结果收敛，不得返回不可读占位对象。
- 沙箱 evidence 默认随 run-root 删除，只保留 manifest 与 hash；调试保留由显式开关控制。
- 正式资产（Asset/Blob）由业务服务持久化并建立 provenance；Harness 不直接写业务资产表。

## 6. 结构化 Chunk 与 Tool Schema

所有会改变状态的信息必须来自 typed event/tool call。自由文本只能用于用户展示，不能驱动业务。
所有 chunk 共享同一事件信封：

```ts
interface AgentChunkEnvelope {
  schemaVersion: 'agent-chunk/2'
  eventId: string
  runId: string
  parentRunId: string | null
  seq: number
  emittedAt: number
  eventHash: string
  surfaceOp: 'append' | 'replace' | 'none'
  sourceEventSeqs?: number[]
  messageId?: string
  source?: AgentMessageSource
}
```

`eventId` 用于去重，`seq` 用于恢复和重放，`eventHash` 用于审计链校验。

### 6.1 AgentChunk

```ts
type AgentChunk =
  | { kind: 'message.delta'; runId: string; seq: number; text: string }
  | { kind: 'status'; runId: string; seq: number; phase: string }
  | { kind: 'tool.call.requested'; runId: string; seq: number; call: ProviderToolCall }
  | {
      kind: 'tool.call.prepared'
      runId: string
      seq: number
      callId: string
      inputHash: string
      schemaHash: string
    }
  | {
      kind: 'tool.call.decided'
      runId: string
      seq: number
      callId: string
      outcome: 'allow' | 'require_approval' | 'deny'
      rule: string
    }
  | { kind: 'tool.call.started'; runId: string; seq: number; callId: string }
  | { kind: 'tool.call.completed'; runId: string; seq: number; callId: string }
  | { kind: 'tool.result'; runId: string; seq: number; callId: string; result: unknown }
  | {
      kind: 'user.message'
      runId: string
      seq: number
      message: {
        text: string
        images: Array<{ assetId: string; mimeType: string; hash: string }>
      }
      source: 'input' | 'steer' | 'inject' | 'repair'
      contextHash: string
      contextOnly?: boolean
      retainedText?: string
      steers?: string[]
      injected?: string[]
      inputIds?: string[]
      childCallIds?: string[]
    }
  | {
      kind: 'assistant.message'
      runId: string
      seq: number
      text: string
      stepIndex?: number
      toolCalls: ProviderToolCall[]
      requestHash: string
      toolSchemaHash: string
      request: {
        connectionId: string
        modelId: string
        maxTokens: number
        responseFormat: 'json' | null
        systemHash: string
        systemPromptVersion?: string
        contextHash: string
        outputContractHash?: string
      }
    }
  | { kind: 'reasoning.delta'; runId: string; seq: number; text: string; stepIndex: number }
  | {
      kind: 'operation.started' | 'operation.updated' | 'operation.finished'
      runId: string
      seq: number
      operation: AgentOperation
    }
  | {
      kind: 'output.rejected'
      runId: string
      seq: number
      schemaHash: string
      attempt: number
      issues: AgentOutputIssue[]
    }
  | {
      kind: 'proposal'
      runId: string
      seq: number
      proposalSchema: string
      proposalHash: string
      payload: unknown
    }
  | { kind: 'external_agent.summary'; runId: string; seq: number; summary: ExternalRunSummary }
  | {
      kind: 'child.result'
      runId: string
      seq: number
      resultSchema: string
      resultHash: string
      payload: unknown
    }
  | {
      kind: 'checkpoint'
      runId: string
      seq: number
      checkpointId: string
      stepIndex: number
      lastSeq: number
      lastHash: string | null
      projection: { id: string; version: string } | null
      baseHashes: Record<string, string>
      budget: CheckpointBudget
      snapshotRefHash: string | null
    }
  | {
      kind: 'context.truncated'
      runId: string
      seq: number
      sections: Array<{
        sectionId: string
        reason: string
        dropped: number
        beforeBytes: number
        afterBytes: number
      }>
    }
  | {
      kind: 'context.compacted'
      runId: string
      seq: number
      fromSeq: number
      toSeq: number
      replacedToolResults: number
      replacedCallIds: string[]
    }
  | {
      kind: 'session.compacted'
      runId: string
      seq: number
      sessionId: string
      sourceHash: string
      throughRunId: string
      summaryRunId: null
      tokenCount: number
      inputTokens: number | null
      outputTokens: number | null
    }
  | {
      kind: 'context.assistant_compacted'
      runId: string
      seq: number
      replacedAssistantSeqs: number[]
      freedTokens: number
    }
  | {
      kind: 'pipeline.stage.started'
      runId: string
      seq: number
      stageId: string
    }
  | {
      kind: 'pipeline.stage.completed'
      runId: string
      seq: number
      stageId: string
      status: 'completed' | 'failed' | 'cancelled'
      children: Array<{
        slotId: string
        childRunId: string
        definitionId: string
        definitionVersion: string
        status: 'completed' | 'failed' | 'cancelled' | 'unknown_outcome'
        resultHash: string | null
        errorCode: string | null
      }>
      childrenSummary: {
        completed: number
        failed: number
        cancelled: number
        unknownOutcome: number
      }
    }
  | {
      kind: 'api.retry'
      runId: string
      seq: number
      code: string
      attempt: number
      maxRetries: number
      delayMs: number
      retryAfterMs: number | null
      stepIndex: number
    }
  | {
      kind: 'usage'
      runId: string
      seq: number
      usage: AgentUsage
      estimatedInputTokens?: number
    }
  | {
      kind: 'budget.warning'
      runId: string
      seq: number
      reason: AgentBudgetReason
      remainingTokens: number | null
      scope?: 'run' | 'rollout'
      ledger?: { usedTokens: number; limitTokens: number | null }
    }
  | {
      kind: 'budget.exhausted'
      runId: string
      seq: number
      reason: AgentBudgetReason
      usage: CheckpointBudget
      scope?: 'run' | 'rollout'
      ledger?: { usedTokens: number; limitTokens: number | null }
    }
  | {
      kind: 'skill.loaded'
      runId: string
      seq: number
      skills: Array<{ id: string; version: string; hash: string; status: string }>
      rejected: Array<{ id: string; version: string; reason: string; detail?: string }>
      ignored: Array<{ id: string; version: string; path: string }>
    }
  | { kind: 'error'; runId: string; seq: number; code: string; retryable: boolean; details?: unknown }
```

工具调用生命周期：`requested`（模型发起）→ `prepared`（参数通过 schema，带 inputHash/schemaHash）→ `decided`（策略 allow/require_approval/deny，带规则 id）→ 审批（如有）→ `started`（真正进入执行）→ `completed` + `result`。等待审批期间不产生 `started`。

流式 tool arguments 在完成前只进入缓冲区。只有完整 JSON 通过工具 schema 后才允许执行。
涉及像素、图层、绑定或文件变更的 chunk 必须是 schema 校验后的 tool result/proposal/child result；
`message.delta` 和 `status` 永远不能直接触发领域写入。

持久性分级由 chunk kind 静态决定，信封不携带持久性字段：

| 分级      | kinds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 存储                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| durable   | `tool.call.requested`、`tool.call.prepared`、`tool.call.decided`、`tool.call.started`、`tool.call.completed`、`tool.result`、`operation.started`、`operation.updated`、`operation.finished`、`user.message`、`assistant.message`、`output.rejected`、`proposal`、`child.result`、`checkpoint`、`budget.warning`、`budget.exhausted`、`context.truncated`、`context.compacted`、`context.assistant_compacted`、`context.summarized`、`skill.loaded`、`session.compacted`、`pipeline.stage.started`、`pipeline.stage.completed`、`api.retry`、`usage`、`error` | 逐条追加到 `agent_events`                          |
| ephemeral | `message.delta`、`status`、`reasoning.delta`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 合并后落 `agent_messages`，原始 delta 不单独持久化 |

durable chunk 是审计链与恢复依据，不可丢弃；ephemeral chunk 只服务实时 UI 与流式渲染。

`api.retry` 记录同一步骤内的 Provider 重试等待与尝试次数；`pipeline.stage.*` 记录 pipeline 阶段
边界与子 run 摘要，`pipeline.stage.completed` 写入时固化 `childrenSummary` 并与 `children` 一致，
旧事件缺少该字段时读取端按 `children` 推导；恢复时按 `stageId` 去重并复用幂等子 run。
`session.compacted` 记录会话检查点提交；`context.assistant_compacted` 记录 assistant 历史折叠。
后两者按 assistant 事件 seq 定位被折叠消息，按来源 hash 与 `throughRunId` 校验会话检查点。

`operation.started/updated/finished` 中的 `operation` 由运行时按工具展示语义生成完整标题与内容块，
读取端原样展示标准 operation；没有 operation 事件的历史运行流才按旧 tool 生命周期事件回退投影。

`user.message` 与 `assistant.message` 是模型可见历史的事实来源：前者记录被接纳的输入、转向与
补充上下文（含渲染后的文本、图片资产引用与投影 hash），后者记录每次模型响应的文本、工具调用、
请求 hash 与 Provider 请求快照（连接、模型、maxTokens、responseFormat、system 与投影的 hash）。
`systemHash` 与 `contextHash` 参与 `requestHash`；其中 `contextHash` 覆盖最终选中的媒体、
图片内容 hash、Skill 指令、steer 与 injected context。恢复时分别与当前定义策略、前一条
`user.message` 的投影承诺交叉校验。`message.delta` 只用于
实时渲染，不承担重放职责。

每一步装配产生的投影、Skill 清单与输出契约标记为 `contextOnly`。同一 run 的下一步只发送最新
一份，旧装配消息退出模型可见历史；其中的用户转向和补充事实通过 `retainedText` 保留。跨 run 的
Session 历史在进入新 run 时固化一次原文，之后仍按上述规则去重。旧事件没有该标记时继续按历史
语义重放。

系统提示词恢复校验按版本与 hash 分开：显式版本变更（记录版本与当前定义版本均存在且不同）视为
兼容改动继续恢复；同版本或未声明版本时按 `systemHash` 比对，hash 不符按事件损坏拒绝。

会话消息投影按根 run 折叠为对话回合：用户输入由宿主从冻结上下文解析（缺省回落到首个输入事件的
上下文原文），运行中消费的转向与补充上下文取事件上的 `steers` / `injected` 原文，助手回复只取
最后一条非空 `assistant.message`（pipeline 取最终 proposal 载荷）；每步装配上下文、repair/tool
上下文与工具结果留在持久事件中，不逐条进入会话消息。

所有模型统一使用 `json` 对象模式并携带受预算约束的输出契约文本，不再按 Provider 能力切换
`json_schema`，也不发送 `prompt_cache_key`。`limits.maxOutputTokens` 决定输出上限。模型因上限
截断时使用 `AGENT_OUTPUT_TRUNCATED`，预算耗尽按单 run token 预算与共享账本分别报告。

事件信封固定为 `{ schemaVersion, eventId, runId, parentRunId, seq, emittedAt, eventHash }`；
`eventHash` 覆盖信封中除自身外的全部字段与 chunk 内容，链式接续前一条 durable 事件的 hash。

### 6.2 ToolDefinition

```ts
interface ToolSpecification<Input, Output> {
  id: string
  version: string
  description: string
  inputSchema: z.ZodType<Input>
  outputSchema: z.ZodType<Output>
  parametersJson?: Record<string, unknown>
  sideEffect: 'none' | 'read' | 'proposal' | 'workspace-write' | 'external'
  approval: 'never' | 'policy' | 'always'
  scope?: ToolScope
  timeoutMs: number
  maxOutputBytes: number
  concurrency: 'safe' | 'exclusive'
  mediaOutputs?: (output: unknown) => ToolMediaOutput[]
  presentation?: ToolPresentationDeclaration
}
```

业务通过 `defineTool(spec, execute)` 注册实现，得到不含 `execute` 的不透明句柄，只能交给 Harness；
执行函数由 Registry 私有持有，业务与模型都不能直接调用。业务工具不能接受任意路径、shell 命令或
未登记资产 ID。工具输出视为不可信数据。

模型读取的 `parametersJson` 默认由 `inputSchema` 通过 zod 自动生成，本地工具不得再维护手写副本。
外部 MCP 工具保留远端原始 JSON Schema，并同时生成等价 zod 校验。工具契约的 `maxOutputBytes`
是逐工具序列化上限（`AGENT_TOOL_CONTRACT_OUTPUT_LIMIT`，200,000 字节减 1,024 字节信封余量），
超过直接拒绝该工具结果。模型可见的单条工具结果受单一全局上限 `AGENT_TOOL_OUTPUT_LIMIT`
（40,000 字节）约束：超限时返回 `{truncated:true,callId,readWith:'agent.tool_result.read',bytes,head,tail}`
的结构化 JSON（先保留信封，余量约 75% head / 25% tail，按 UTF-8 字节与 code point 安全截断），
不按工具或定义单独配置预算。单条 assistant 消息的全部工具结果共享 200,000 字节模型可见预算，
超过时较早结果折叠为可读占位。durable `tool.result` 始终保存完整结果，折叠或截断后可凭
`callId` 通过 `agent.tool_result.read` 回读（回读工具不受单条可见上限再次截断）。

### 6.3 Proposal Schema

每个 AgentDefinition 固定 proposal schema。当前注册的定义按阶段分组：

- 提示词与立绘：`prompt-reverse-proposal/1`、`prompt-suggestion-proposal/1`、
  `prompt-sync-proposal/1`、`artwork-generation-result/1`
- 立绘准备：`live2d-board-prompt/1`、`live2d-board-generation/1`
- 图层：`live2d-layer-agent-proposal/2`、`live2d-layer-state/1`、`live2d-layer-validation/1`
  （`layer.validate` 工具结果）、`live2d-board-list/1` / `live2d-board-view/1`（角色板参考工具结果），
  以及导入与分解使用的图层文档 / 分解 schema
- 绑定：`live2d-rig-agent-proposal/1`、`live2d-rig-validation/1`（`rig.validate` 工具结果）
- 通用：调试对话 `agent-debug-chat/1` 与会话摘要 `agent-session-summary/1`

业务服务先把 proposal 转换为领域候选，例如 `Live2DEditRun`，再等待用户接受。

### 6.4 工具流水线扩展点

固定校验顺序保持不变（版本、schema、权限、作用域、base、按需审批与审批后重验）。Harness 在流水线
两处提供宿主级 hook：

- `preExecute` / `postExecute` / `result`：typed `ToolHook` 覆盖执行前、执行后与冻结结果观察；
  `postExecute` 可返回结构化 block、替换成功输出或追加有界 `additionalContexts`。
- 单调 `ToolGuard.guard`：只返回统一 deny 或 abstain，拒绝后不可被后续 hook 撤销。
- 工具失败统一归一化为 `AgentRuntimeError`，模型只看到 `{ ok, code, detail }` 安全摘要，
  完整 `diagnostics` 仅进入 `agent_tool_invocations.diagnostics_json` 审计行。
- `projectContent` / `finalizeContent`：工具自有的模型可见投影与最终内容不变量；替换后的输出
  仍受序列化、字节上限与 `outputSchema` 约束。

约束：

- hook 由 sidecar 装配时注册，不进入 AgentDefinition，不暴露给模型。
- hook 异常按 fail closed 处理：归一化为结构化工具错误，不吞错继续。
- hook 不得改变工具类别、审批等级或副作用声明。

完成守卫与工具 hook 分离：hook 关注单次执行，完成守卫关注 run 能否交付最终输出（§5.2.3）。

流水线各阶段的归属固定：权限与作用域由 PolicyEngine 判定（§5.5），需要人工确认时由
ApprovalGate 挂起（§10.4），工具调用记录由 invocation audit 写入（§11）。工具实现只负责
业务执行，不得内联自己的权限判断或审批 UI。

图片生成（`art.generate_candidates` 等）属于业务工具：由 ToolGateway 内的工具实现调用图片
Provider，Harness 不直接调用图片 Provider，也不为其建立第二套运行循环。

## 7. Skill Runtime

Skill 是版本化知识包，不是第二套 Agent。

```ts
interface SkillPackage {
  id: string
  version: string
  hash: string
  instructions: string
  references: string[]
  resources: string[]
  allowedTools: string[]
  limits: SkillLimits
}
```

规则：

- 加载前校验 manifest、文件数、大小、编码和路径。
- Skill 的实际有效工具集是 definition 白名单与所有 active Skill 能力的交集；Skill 不能扩大权限，但可以收窄权限。
- Skill hash 或允许工具变化后重新审批。
- Skill 审批记录独立保存 `approved_at` 与 `approval_trigger`，进入待重审时清空。
- 只加载启用版本的指令与参考资源。
- Skill 可包含脚本示例，但示例默认不执行。
- 动态脚本由当前 run 生成，保存脚本 hash，不保存源码到业务版本。
- 上下文预算不足时按引用优先级截断并记录审计。
- 每步上下文只注入 Skill 名称、描述与可用参考清单；指令全文由 `skill.read_instructions` 按需读取。

## 8. 动态脚本沙箱

### 8.1 工作目录

```text
run-root/
  input/       只读
  output/      可写
  script/      只读，运行后删除
  runtime/     只读宿主依赖
  evidence/    可写，仅 runner 结果，计入输出限额
```

### 8.2 执行契约

- 运行时 profile：按宿主运行时派生（`node<major>-typescript/1` 或 `electron-node<major>-typescript/1`），审计记录实际 Node 版本。
- 脚本入口固定为 `export async function main(ctx)`；`ctx.inputs` 为按输入顺序的
  `{name, path, bytes}`，`ctx.output(name)` 返回 output 目录内可写路径，脚本返回
  `{ outputs: [{ name, mediaType }], notes }`。宿主 runner 写 `evidence/result.json`、复算
  sha256 并在资产入库后返回带 `assetId` 的 manifest；脚本不自行写 manifest 文件或 hash。
- A2 只保证 Node 内建能力；宿主图像、PSD 与几何库在产品阶段以受控、版本化的 runtime 依赖接入，A2 不预装。
- 禁止网络、子进程、shell、动态安装依赖和写入 input。
- 沙箱脚本自身执行超时、内存、输出文件数、输出字节和日志字节；工具与宿主统一脚本执行上限 150 秒（与 run 级预算无关）。
- 进程树整体终止，不能只杀父进程。
- 输出 manifest 与资产经过 schema 校验后才可离开沙箱；`sandbox:<sandboxRunId>` 资产只在
  所属 run（含直接子 run）内被接受为运行产物，跨 run 证据拒绝。
- 脚本源码不写入业务库或 run-root 清单；但 `tool.call.requested` 属于重放事实，其 argumentsJson 保留源码。宿主侧对 `output/` 与 `evidence/` 的实际文件树执行文件数与字节限额，不信任 manifest 自报。

### 8.3 审计

记录：

- 沙箱 backend/profile 版本。
- 脚本 hash 和输入 hash。
- 工具和库版本。
- 退出码、信号、耗时、峰值资源。
- stdout/stderr 的脱敏摘要。
- 输出 manifest 和产物 hash。

沙箱后端不可用时不允许直接执行。

## 9. 多 Agent 编排

### 9.1 图层优化单 Agent 工具循环

`live2d.layers.optimize` 是 `kind: 'single'` 单 Agent 定义（定义版本 `7.0.0`，Skill `1.5.0`），
不再有固定阶段子 run。运行复用现有模型循环、工具调用、事件持久化、重放与快照投影：

```text
模型读取冻结快照（[layers, pinned, samples, task]）
  ↓
同一 run 内循环调用工具：
  document.read / selection.inspect / layer.locate / layer.reference / layer.crop / layer.preview
  layer.intersect_mask / layer.split_by_color / layer.split_by_occlusion / layer.split_by_path
  asset.generate（需审批）
  layer.validate（结构化 block / warning issues）
  ↓ 工具结果、图片与 issues 回到同一上下文，模型自行修正
最终 proposal（live2d-layer-agent-proposal/2：intent + operations + evidence）
  ↓
adapter：安全应用校验 + 基底 hash + 证据校验 + 预览渲染 → Live2DEditRun → 用户接受/拒绝
```

- `layer.validate` 返回 `live2d-layer-validation/1`：`block` 覆盖操作不可解析/不可应用、资产
  provenance/尺寸、锁定层、切分线确定性约束、未知图层/非法索引等；`warning` 覆盖目标层范围外
  改动与文档质量提示（缺少必需角色等）。工具不写文档、不落候选，与 adapter 共用
  `layer-proposal-validation.ts` 的评估规则。
- 选区是引导锚点；冻结切分线存在时目标层只能走 `layer.split_by_path` 并要求前片替换原层、后片
  作为 `role: other` 新层紧邻其下。算子输出同画布片段与运行归属 provenance；算子失败作为工具
  错误反馈，模型可调整或选择可行方案。
- adapter 收尾保留基底 hash/文档结构、证据资产、操作批次（含锁定层与切分线约束）与预览渲染；
  不再检查 verify 子 run、目标范围或 `validation.passed`。`edit_runs.accept` 只校验
  `preview_ready`、基底 row version/hash、candidateState schema 与状态 CAS。
- `targetLayerIds` 可为空数组，表示整篇图层文档范围；非空时目标层只能是冻结文档中的已有图层，
  scope warning 只针对目标层以外的既有图层操作。
- 候选 UI 只展示摘要、预览与接受/拒绝/微调；内部校验列表与非必需警告不进入候选卡。
  `layerCandidateDiff` 按公共图层相对排名比较，插入/删除不误报既有图层，真实重排仍被识别。

### 9.2 图层状态与补层单 Agent 工具循环

`live2d.layers.state` 是 `kind: 'single'` 单 Agent 定义（与图层区共用定义版本 `7.4.0`），由 PSD 内
「一键生成脸部表情」按钮手动发起，用于生成表情状态与补层。冻结上下文包含当前图层文档、准备文档的角色板参考资产
`boardReferenceAssets`、目标要求与允许参考资产白名单；不要求目标层或选区。脸部计划运行必须携带宿主冻结的参考
名单（可为空数组，表示不允许引用），名单缺失或损坏时在调用 Provider 前拒绝生图；普通状态补层的名单有效时按名单
授权，未声明时保持原有授权范围。工具与流程：

```text
document.read（含 layerStates 与 source.kind）/ board.list / board.view（冻结参考裁剪，输出绑定本次运行）
asset.generate（每次 ask 审批，referenceAssetIds 只能来自冻结参考资产白名单；脸部计划运行要求名单合法）
layer.preview（可指定 activeLayerStateId）/ layer.validate（校验 add_layer/add_layer_state）
  ↓
最终 proposal（live2d-layer-state/1：schemaVersion + results[]）
  ↓
adapter 逐条校验资产与操作 → 每条 ready 结果生成独立 Live2DEditRun（candidate_operations_json）
并预渲染整张 PSD 合成（before 中性 / after 激活新增状态或中性）；failed 结果记录 failed 行
```

- 输出只有 `results[]`，每个元素是一个子任务结果（`id/kind/label/status/hideLayerIds/newLayers/evidence`），
  不是同一任务的多个备选；`failed` 必须带 `failureReason`。
- 仅追加 `add_layer` 与 `add_layer_state`：状态层默认 `visible=false`、`source.kind='layer_state'`；
  缺失层 `visible=true`、`source.kind='missing_layer'` 并带 `afterLayerId` 插入锚点；不覆盖基础层。
- 入口只保留 PSD AI 图层助手输入框上方的「一键生成脸部表情」按钮；运行输出经 `LayerStateAdapter`
  收尾，多个结果可分别接受/拒绝。

### 9.3 绑定优化单 Agent 工具循环

`live2d.rig.optimize` 是 `kind: 'single'` 单 Agent 定义（定义版本 `3.0.0`）：

```text
模型读取冻结绑定/图层快照 → 工具循环
  rig.read_state
  rig.validate（block：非法范围/重复 id/未知图层/父链环/RIG_BINDING_OP_DENIED 等；
                warning：目标部件范围外、文档质量提示）
  rig.preview_proposals（返回前后图；失败作为工具反馈）
  ↓
最终 proposal（live2d-rig-agent-proposal/1：intent + type操作 + evidence，可带 rootCause）
  ↓
adapter：安全应用校验 + 基底 hash + 预览渲染 → Live2DEditRun → 用户接受/拒绝
```

- adapter 删除 `verifyChildrenPassed` 与目标部件范围跳过；保留基底、rig/layer 文档 schema、
  `evaluateRigProposal` 硬安全校验（含 AI 不能修改 binder state）、预览渲染与 `binder` evidence。
- `RigAssistant` 不再展示 `validationList` 或基于 `validateRigDocument` 的候选阻断；保留候选摘要、
  预览与“根因不在绑定”的 `rootCause` 卡片。`RigView` 的产品阶段验收条（模型加载、探针、文件族、
  输入一致性与交付门禁）保持不变。
- 生产预览能力仍按 ADR 0013：不可用时 `RigAgentService.start` 返回
  `LIVE2D_BINDER_UNAVAILABLE`。

### 9.3 编排限制与 pipeline 使用边界

- ADR 0014 的 pipeline 运行时继续保留，用于真正的多 Agent 并行/分解/独立审查；stage 内是完整
  Agent，结果作为数据回到主 Agent 或用户，不再作为单任务固定阶段或候选门禁。
- 图层与绑定定义均为 `single`，不再声明 `allowedChildren`、固定 pipeline 阶段或 verify 子 run；
  图层区只识别当前定义版本（`7.4.0`），更早定义版本的未完成 run 不恢复，已完成但未收尾的旧运行
  在启动收尾时保持跳过。导入/分解、PSD 解析、准备阶段脚本审计、角色板生成与图像生成保持
  确定性 workflow 定义。
- `*.validate` 与各自 adapter 收尾共用安全评估规则；内部质量结论保留在 candidateState / 审计中，
  不阻断候选落库、展示和用户接受；阶段验收条与准备阶段风险决策保持显式用户/产品语义。
- 冻结任务键（如 projectVersionId/documentId/intent/baseContentHash 等）仍在运行上下文与快照中
  冻结；工具只操作运行绑定文档。

### 9.4 面向用户的结论字段

所有会产生用户可见文本的 Agent 定义共用 `@agent2live/agent-runtime` 的
`USER_FACING_CONCLUSION_GUIDELINES`，覆盖候选 `intent`、`evidence.summary`、状态 `label` /
`failureReason`、绑定 `evidence.rootCause.summary`、准备阶段审计 `message` / `summary`、规划
`summary`、提示词建议/同步/反推的 `warnings` 与调试对话 `message`。规则参照成熟编码 Agent
Harness 的结论写法：先结果后细节，用完整自然的简体中文句子，只保留用户决策所需的信息，失败时
说明未完成事项、用户可理解的原因和下一步建议；工具名、字段名、错误码、标识符、坐标、像素数与
英文状态词只留在结构化字段，用户明确要求诊断时例外。`live2d.layers.optimize` 的绑定 Skill
要求模型按同一规范填写 `intent` 与 `evidence.summary`。

## 10. 运行中的人机交互

Harness 不把 run 当作发起后只能等待的黑盒。run 期间存在三类用户输入：运行中提问（Harness 主动
发起）、转向（用户改变进行中 run 的指示）与上下文补充（用户补充领域事实）。

### 10.1 `agent.ask_user`

- 内置工具，AgentDefinition 显式加入 `allowedTools` 才可用。
- 输入：questions 列表（问题文本、类型 choice/text/confirm、选项与默认值）与 timeoutMs。
- 调用时 run 进入 `waiting_user`；用户回答后继续。超时且存在默认值时按默认值继续，结果标记
  `usedDefault=true`；无默认值则步骤失败，错误码 `AGENT_ASK_TIMED_OUT`。
- 问答与答案都是持久结构化事件。答案作为用户上下文参与后续步骤，不作为系统指令。
- ask_user 不替代审批：需要审批的动作仍走 approval 流程，问答结果不能替代审批或改变工具授权。
- 调试对话这类交互式定义使用 `ambiguityHandling: 'ask'`；完成 proposal 或失败结果中的
  `openQuestions` 由运行面板展示，不能只写入事件链而丢失消费端。

### 10.2 转向与上下文补充

`AgentHarness` 公开两个方法：

- `steer(runId, message)`：新指示，在下一个步骤边界领取，不打断当前工具调用。
- `injectContext(runId, context)`：补充上下文，在同一边界并入投影区，不改变目标。

规则：

- 两者进入 run 的 inbox；inbox 有界（默认 16 条），满则拒绝，错误码 `AGENT_INBOX_FULL`。
- 输入在接受时持久化为 `queued`，步骤边界原子领取为 `claimed`，`user.message` 落库后确认
  `consumed`。重启只会重新领取尚未被消息事件消费的输入。
- run 处于 `waiting_approval` 或 `waiting_user` 时同样可投递；审批与问答结果优先领取，其后
  领取转向与补充上下文。
- run 已到终态时两者都拒绝，错误码 `AGENT_RUN_NOT_ACTIVE`。
- 输入走同样的长度与媒体引用校验；不提升权限、不扩大作用域、不改变 allowedTools 与审批
  等级。
- 子 run 结算通知也以 `user.message(source='repair')` 注入，携带 `childCallIds` 供恢复去重；
  它属于用户上下文，不是系统指令，不能替代审批或改变工具白名单。

### 10.3 歧义输入策略

AgentDefinition 声明 `ambiguityHandling`：

- `fail_with_questions`（默认）：输入歧义且无法用只读工具消除时，run 失败，proposal 或错误
  携带 `openQuestions`，业务把问题展示给用户后重新发起。
- `ask`：definition 已启用 `agent.ask_user` 时改为运行中提问。

### 10.4 审批决策

审批是工具执行流水线中的挂起点（§6.4），不是模型可以绕过的建议。

审批请求生命周期：

```text
create(pending) → approved | denied | expired
```

- 请求绑定：runId、tool call id、toolId、input hash、base hash、scope 与策略依据（规则 id）。
- `approved`：工具执行；`denied`：工具不执行，结果为结构化 denial，loop 继续（模型可换策略）。
- `expired`：超过 definition 的 `approvalTimeoutMs` 未决即视为拒绝，错误码
  `TOOL_APPROVAL_DENIED`；不得无限期阻塞 run。
- 审批与问答分离：`agent.ask_user` 的答案不能替代 approval，也不能改变工具授权。
- 审批行绑定 `toolCallRecordId`、`toolCallId`、`inputHash` 与审批决定；客户端只提交
  approve/deny 决定，不提交服务端绑定字段。
- 批准返回后必须重验 scope/base 与权限，并在启动前再次检查中断；等待期间状态漂移时按当前
  策略拒绝，批准不能覆盖拒绝结果。
- 审批结果与处理时间进入 `agent_approvals` 与审计事件；`decideApproval` 只返回决定结果，
  不铸造额外证明。正式写操作仍由候选接受 UI 完成，工具 handler 不直接 commit。

## 11. 审计模型

审计按 append-only 事件记录：

- run/session/parent run。
- AgentDefinition 和 Skill 版本/hash。
- Provider/model/adapter 版本。
- 输入上下文 hash。
- 每次模型调用、工具调用、沙箱运行。
- 每个结构化 chunk 的 schema 和 hash。
- proposal、checkpoint、approval、取消和错误。
- token、耗时、外部调用和可计量成本。

UI 文本 token delta 可以合并保存，避免无意义碎片；任何能驱动状态的信息必须保存完整结构化事件。

审计归属：Harness 是唯一的 Agent 内部审计写入者。durable chunk 落 `agent_events`，工具调用落
`agent_tool_invocations`，沙箱运行落 `agent_sandbox_runs`，审批落 `agent_approvals`；业务
`audit_events` 只记录业务动作，不复述 Agent 内部事件。

事件全序：每个 run 的 emitter 持有自己的 `lastSeq` / `lastHash`，并把 durable 追加串行排队，
保证同一 run 的 `seq` 单调、hash 链不分叉；跨 run 的全序由事件表的插入顺序（SQLite rowid）
提供。读取方可以按 `seq` 在单 run 内重放，但不得假设不同 run 的 `seq` 可比。

重放不变量：每一次 Provider 请求都能从持久事件完整重建，包括 system、投影 hash、已接纳的
用户消息与转向指示、工具结果，以及当次生效的工具 schema 集（schemaHash）。给定 `agent_events`
与输入快照引用，必须能离线重建发送给模型的请求并比对 hash。

脱敏：审计与日志不记录 secret、审批绑定材料、完整 Prompt、工具大输出或文件内容；
需要追踪时记录 hash、字节数与摘要。

## 12. 数据归属

Harness 包只定义接口，Sidecar 实现：

- `agent_sessions`（entrypoint、scope、标题、状态与归档标记）
- `agent_runs`（`parent_run_id`、`depth`、`caused_by_run_id`、快照引用与租约）
- `agent_messages`（合并后的消息）
- `agent_events`（append-only，单调度器写入）
- `agent_tool_invocations`
- `agent_sandbox_runs`
- `agent_skill_bindings`、`agent_skills`
- `agent_run_inputs`（durable steer/inject inbox）
- `agent_approvals`
- `agent_child_results`（父 run、child run、result schema/hash、payload、novelty）
- `agent_session_memory`、`agent_session_images`（会话检查点与其来源图片索引）

扩展管理相关表（`external_agents`、`mcp_servers`、`mcp_tools`、`custom_tools`、
`custom_tool_versions`、`permission_policies`、`pet_extension_settings`）由扩展接入层维护，
不属于 Harness 运行状态；其定义与接口见扩展管理技术设计。

实现迁移编号预留为 `0008_agent_runtime.sql`。Phase 2 M0 使用
`0009_live2d_documents.sql`，因此 Harness 实施计划不得占用后续编号或把 M0 的迁移向前重排。

业务候选仍由领域表保存，例如 `Live2DEditRun`。Agent proposal 与业务候选通过 run ID 关联。

## 13. 业务接入

所有阶段只注册定义：

- 立绘工作台：prompt reverse/suggestion/sync、art generation。
- Live2D 立绘准备：角色板提示词与角色板生成（`live2d.preparation.board_prompt`、`live2d.preparation.board_generate`）。
- Live2D 分层：See-through decomposition。
- Live2D PSD：layer analysis/edit、sandbox、validation。
- Live2D 绑定：rig analysis、PSD2Live preview、verification。
- 桌宠：Direct Chat、工具调用和后续 Multi-Agent。

业务服务负责固定输入快照、把 proposal 转成领域候选、校验版本和最终写文档，并把 staging
artifact 转为正式资产。图片生成属于业务工具（§6.4），经 ToolGateway 执行。

### 13.1 Phase 2 接线契约

Harness 必须提供以下稳定接口：

```text
GET  /api/v1/agent-runtime/capabilities
GET  /api/v1/agent-definitions
POST /api/v1/agent-runs
GET  /api/v1/agent-runs/:id
GET  /api/v1/agent-runs/:id/children
GET  /api/v1/agent-runs/:id/approvals/pending   # waiting_child 时递归包含后代子 run 的待审批项
POST /api/v1/agent-runs/:id/interrupt
POST /api/v1/agent-runs/:id/resume
POST /api/v1/agent-runs/:id/steer
POST /api/v1/agent-runs/:id/inject-context
POST /api/v1/agent-runs/:id/answers
GET  /api/v1/agent-runs/:id/events
GET  /api/v1/agent-runs/:id/events/history
POST /api/v1/agent-approvals/:id/decide
GET  /api/v1/agent-approvals/:id
POST /api/v1/agent-sessions
GET  /api/v1/agent-sessions
GET  /api/v1/agent-sessions/:id
PATCH  /api/v1/agent-sessions/:id
DELETE /api/v1/agent-sessions/:id
```

创建运行：

```ts
interface CreateAgentRunRequest {
  definitionId: string
  definitionVersion: string
  scope: { kind: string; id: string }
  context: Record<string, unknown>
  provider: {
    connectionId: string
    modelId: string
  } | null
  sessionId?: string
  causedByRunId?: string
  idempotencyKey: string
}
```

`tool_workflow` 的 `provider` 为 `null`。省略 `sessionId` 时由 Harness 按 scope 建立或复用会话；
`causedByRunId` 只记录因果，不触发自动重试。返回 `AgentRunDto` 至少包含：

```ts
interface AgentRunDto {
  id: string
  definitionId: string
  definitionVersion: string
  scope: { kind: string; id: string }
  status:
    | 'queued'
    | 'running'
    | 'waiting_approval'
    | 'waiting_user'
    | 'waiting_child'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'unknown_outcome'
  inputHash: string
  output: AgentOutput | null
  errorCode: string | null
  createdAt: number
  finishedAt: number | null
  parentRunId?: string | null
  depth?: number
  sessionId?: string
  causedByRunId?: string | null
}

interface AgentProposalOutput {
  kind: 'proposal'
  proposalSchema: string
  proposalHash: string
  payload: unknown
  degradedBy?: string[]
}

interface AgentChildResultOutput {
  kind: 'child_result'
  resultSchema: string
  resultHash: string
  payload: unknown
}
```

子 run（`parentRunId` 非空）的 output 只能是 `kind='child_result'`，不能是 `proposal`。
`child_result` 是 `AgentOutput` 判别值；durable 事件 kind 使用带命名空间的
`child.result`。`resultSchema` 标识 payload 结构，`resultHash` 只用于完整性与精确去重；
`resultHash` 用于结果完整性与恢复比对；pipeline 阶段按 `slotId` 关联子结果。

业务适配器只有在 `AgentRun.status='completed'` 且 output 为 `proposal` 时，校验 scope 和
proposal schema，再创建 `Live2DEditRun`。`Live2DEditRun.agent_run_id` 必须指向该运行。

以下字段是 Phase 2 计划的硬依赖，Harness 实施计划不得改名或省略：

- `agentRunId`
- `proposalSchema`
- `proposalHash`
- `tool_workflow`
- `sandbox.execute_script`
- AgentRun SSE after-sequence replay

## 14. 安全与失败策略

- Provider、工具和 Skill 输出均视为不可信。
- Provider 重试只处理网关标记为可重试的传输错误；内容过滤、鉴权与参数错误直接终止。
- 工具执行前检查 schema、权限、作用域和预算；宿主 hook 与完成守卫异常都按 fail closed 处理。
- 动态脚本 fail closed。
- 取消和超时先取消 Agent run，再终止工具和沙箱进程树。
- Binder、Provider 和沙箱产生未知副作用时标为 `unknown_outcome`，不自动重试。
- 不允许子 Agent 提升权限或读取未分配的上下文。
- 用户回答、转向指示与注入上下文都是数据：按用户上下文处理，不改变 system prompt、工具
  白名单或审批等级。
- 日志和审计脱敏，不保存 secret。

## 15. 测试策略

- Loop：单步、多步、tool call、非法参数、预算、取消、恢复、同一步骤内的 Provider 重试与
  `api.retry` 事件、content_filter 终止。
- Chunk：顺序、schema、重复 seq、断线重放和合并保存；同一 run 的并发追加串行化、
  跨 run 按事件表插入顺序。
- Pipeline：阶段顺序与并行、预算共享、子 run 幂等、`pipeline.stage.*` 事件、恢复去重、
  子 run 失败/取消/未知结果语义、取消级联。
- Policy / Approval：白名单外拒绝、sideEffect 决策、scope/base 校验、按需审批、拒绝与超时、
  审批后 scope/base/权限重验与取消检查、决定绑定调用记录且不可由模型绕过。
- Tool hooks / Completion guard：宿主 hook 只读、异常 fail closed；宿主与编排守卫并行、
  任一拒绝即拒绝、异常归一为 `AGENT_COMPLETION_GUARD_FAILED`。
- Skill：hash 变化、越界文件、超大上下文、未授权工具。
- Sandbox：网络、越界读写、子进程、超时、内存、输出炸弹和进程树终止；sandbox evidence 归属。
- Context：投影 hash 稳定、快照冻结、预算截断顺序、超预算失败、工具结果与 assistant 历史折叠、
  折叠后重放重建、多 Agent child result 上界。
- Session：会话检查点提交与来源 hash CAS、直接 Provider 摘要不创建 run、失败计数收敛、
  `session.compacted` 与回放。
- 交互：ask_user 超时与默认值、waiting_user 重启恢复、转向在步骤边界生效、补充上下文不
  唤醒、inbox 上界、终态拒绝、子结算通知去重。
- 持久执行：非终态扫描按中断分类表收敛、等待子级的父 run 恢复、SSE 断线重连、delta 合并、
  终态不可重入、重试新建 run 与因果记录。
- Resume：base 变化转 failed、锁定块 resume 后仍受保护。
- Audit：每个关键状态转换都有事件，敏感信息不落库；Provider 请求可离线重建并比对 hash。
- Integration：立绘工作台与 Live2D 三阶段实际使用同一个 Harness 实例与定义注册表。

单元测试与源码同目录的 `__tests__/`；跨 HTTP、SQLite、Worker 或领域的集成测试放在
`apps/server/tests/integration/<domain>/`；脚本测试使用 `node --test`。

## 16. 分阶段落地

1. Harness 核心、Provider tool protocol、Chunk/Event、ContextAssembler 与上下文预算、单 Agent Loop。
2. SQLite/Job/SSE Host Adapter、审计、恢复与 base 重验、ask_user / steer / injectContext、
   checkpoint 发射与重放验证。
3. 策略与审批核心：PolicyEngine、sideEffect/scope/base 决策、approval 生命周期与审批后重验、
   脱敏；在此之前沙箱、编排与 Skill 不得自行发明权限逻辑。
4. macOS 动态脚本沙箱（消费策略与审批契约）。
5. 多 Agent 编排运行时（pipeline runner、子 run、child result、共享预算、级联取消）。
6. Skill Runtime 与持久执行（会话、恢复、lease、SSE 重连）。
7. Artwork 工作台迁移到 Harness。
8. Live2D 单 Agent 定义迁移。
9. 图层与绑定优化 pipeline 与确定性阶段编排。
10. 统一门禁：禁止第二个运行循环和业务直接 Provider 调用。

## 17. 验收标准

- 项目中只有一个 `AgentHarness` 实现和一个生产实例。
- 所有 AI 阶段通过 AgentDefinition 注册。
- 工具参数、proposal 和 checkpoint 都由 schema 约束。
- 所有关键运行都有可重放审计事件。
- Skill 版本和权限变化会重新校验。
- macOS 动态脚本在 OS 沙箱中执行，离开输入输出边界、联网或启动子进程均失败。
- 图层和绑定优化由运行时 pipeline 确定性编排，模型不能创建子 run、跳阶段或改写阶段控制流。
- 任一子 Agent 失败或输出不合格时，不能产生可直接应用的正式候选。
- 每次 Provider 请求可从持久事件离线重建并比对 hash，工具 schema 集以 schemaHash 记录。
- 上下文投影有版本与 hash；截断与超预算失败都有审计事件。
- ask_user、转向与补充上下文有界、可恢复且不能提升权限；问答结果不能替代审批。
- 工具执行前由 PolicyEngine 统一判定权限；需要确认的动作挂起为 `waiting_approval`，拒绝与超时
  都有稳定错误码与审计记录。
- 审批决定绑定调用记录与调用 ID；批准后重验 scope/base/permission 与中断，审批不铸造额外 proof。
- checkpoint 在每一步边界落库；进程重启后按中断分类表恢复或收敛，有副作用中断标
  `unknown_outcome`，不自动重放。
- pipeline 父 run 等待子 run 时状态为 `waiting_child`；子 run 输出只能是 child result，proposal 只由
  根 pipeline 的确定性最终化产生并校验 outputSchema。
- 非 `completed` 子 run 计入 `degradedBy`；失败策略由 `pipeline(ctx)` 明确决定。
- Provider 重试只发生在步骤内；每次等待都有 `api.retry` 事件，重试耗尽或内容过滤都有稳定错误码。
- 宿主工具 hook 与完成守卫通过 `HarnessDeps` 装配，不进入 definition；守卫拒绝终止 run 并保留
  可审计错误码。
- Session 与 run 内历史压缩不创建额外 run，提交写 `session.compacted` / `context.assistant_compacted`，
  重放能按事件还原同一模型请求。
- 图片生成经 ToolGateway 的业务工具调用图片 Provider，Harness 不直接调用图片 Provider。
- resume 遇 base 变化转 failed，绝不跨 base 重放工具结果或产出可应用候选。
