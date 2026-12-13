# ADR 0009: Unified agent runtime

状态：已接受

日期：2026-11-27

## 背景

立绘工作台、Live2D 立绘准备、图层助手和绑定助手都需要调用 AI。若每个业务模块自行创建
Provider、Job、上下文、工具循环和候选校验，会产生多套不一致的运行时，违背应用的统一
Agent Harness、Provider Gateway、Tool Gateway 和 Skill Runtime 设计。

## 决策

全项目只维护一个共享包：

```text
packages/agent-runtime/
```

包名：`@agent2live/agent-runtime`。

核心实现名为 `AgentHarness`。完整设计见
`docs/architecture/2026-11-28-agent-harness.md`。

该包负责：

- Agent Loop、运行图、Agent 创建、恢复、中断和关闭。
- Provider 选择与统一调用边界。
- Tool Gateway、工具权限、工具调用预算和调用审计。
- Skill 加载、版本、hash 和上下文预算。
- 结构化 Chunk、工具调用 schema、proposal、checkpoint 和事件流。
- 单 Agent、Coordinator 动态编排的多 Agent 工作流和受控并行子任务。
- 动态脚本 SandboxManager、资源限制和 fail-closed 策略。
- 多步运行循环、超时、步数和成本限制。
- 结构化结果：`message`、`proposal`、`checkpoint`。
- Agent 事件订阅与取消。
- 运行中问答、转向与上下文补充。

应用中的其他模块只能注册 `AgentDefinition`，不能自行维护第二套 Provider 对话循环或 Job 运行器。

## 业务适配

以下是同一个 `AgentHarness` 上的不同定义：

- 立绘工作台的提示词反转。
- 立绘工作台的提示词修改建议。
- Live2D 立绘准备审计。
- Live2D 分层用立绘生成。
- Live2D 图层修改助手。
- Live2D 绑定修改助手。
- 后续 Direct Chat、Forward、Codex/Claude Agent 和 MCP/Skills。

业务服务负责：

- 构造有权限的上下文快照。
- 注册阶段允许的业务工具。
- 校验 proposal 的业务范围。
- 把用户接受的 proposal 写入领域文档或版本。

## 公共接口

```ts
interface AgentHarness {
  ensureSession(input): Promise<{ session; created: boolean }>
  createSession(input, creationKey): Promise<{ session; created: boolean }>
  listSessions(filter): Promise<AgentSessionSummary[]>
  getSession(sessionId): Promise<AgentSessionDetail | null>
  createRun(input: CreateRunInput): Promise<AgentRunRecord>
  resume(runId: string): Promise<AgentRunRecord>
  interrupt(runId: string): Promise<void>
  steer(runId: string, text: string): Promise<void>
  injectContext(runId: string, text: string): Promise<void>
  answerUser(runId: string, answers): Promise<void>
  decideApproval(approvalId, decision): Promise<{ proofId: string | null }>
  subscribe(runId, afterSeq?, signal?): AsyncIterable<AgentStreamItem>
  awaitTerminal(runId, signal?): Promise<AgentRunRecord>
  close(): Promise<void>
}

interface AgentDefinition {
  id: string
  version: string
  systemPolicy: string
  allowedTools: readonly string[]
  outputSchema: unknown
  limits: {
    maxWallTimeMs: number
    softStopWallTimeRatio?: number
    softStopTokens?: number
    contextBudgetTokens?: number
    maxOutputTokens?: number
    maxApiRetries?: number
    apiRetryBaseMs?: number
    runtimeMediaMaxSteps?: number
    toolResultModelVisibleBytes?: number
    budgetWarningFreezeTools?: boolean
    costBudget?: {
      meter: 'usd' | 'tokens'
      limit: number
    }
  }
}
```

运行预算由 ADR 0011 细化（软收尾与工具调用只记账）；Provider 步骤内重试与内容过滤由 ADR 0012
细化。

运行时不保存 react state、不直接访问 DOM、不直接写数据库，也不接受任意 shell 命令。动态脚本只能由
SandboxManager 在固定运行时 profile 和操作系统沙箱中执行。

## 依赖倒置

`@agent2live/agent-runtime` 只依赖稳定抽象：

- `AgentProviderGateway`
- `AgentToolGateway`
- `AgentSkillStore`
- `AgentRunStore`
- `SandboxBackend`
- `Clock`

Sidecar 提供这些接口的实现。Provider SDK、SQLite、JobEngine、PSD2Live MCP 和业务文档服务不进入
共享包，避免运行时绑定到具体应用层实现。

## 后果

- 当前 PromptReverse、PromptSuggestion 直接调用 Provider 的运行路径需要迁移到统一运行时。
- M1 不再创建 Live2D 专属 AI 运行循环。
- M4、M5 只注册图层和绑定 `AgentDefinition`。
- UI 使用同一个 Agent run API；阶段差异由 definition、工具白名单和 proposal schema 表达。
- 图层优化允许 Agent 生成一次性脚本；脚本只在 `SandboxBackend` 中运行，不进入项目、文档或
  Skill 版本。
- 多 Agent 图形状由 Coordinator 运行中通过结构化编排工具动态决定，配额、深度与预算由
  WorkflowDefinition 约束；模型不能递归创建无上限的子 Agent。
- 若未来引入 Codex/Claude，它们作为 Provider/Adapter 接入同一个运行时，不新增第二套 Agent 服务。
