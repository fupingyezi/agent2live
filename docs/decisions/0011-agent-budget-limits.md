# ADR 0011: Agent 预算上限与耗尽中止

状态：已接受（2026-12-07，2026-12-18 修订，2026-12-18 移除 run 级墙钟维度）
日期：2026-12-07

## 背景

Harness 早期把预算实现为 `maxSteps` 与 `maxToolCalls` 两组硬闸门，一旦越过直接终止 run，
复杂任务会在第 5 次工具调用等位置被误杀。随后引入的软收尾方案又暴露出新问题：固定 200k
默认 token 线与工作流 500k token 预算并行竞争、预算到线后仍用「禁工具收尾回合」强制模型
输出、预算失败被映射成输出 schema 错误，缺乏模型上下文窗口与成本边界的一致来源。

对照 Claude Code、DeepSeek harness 与 Codex：上下文治理统一走「模型窗口能力 → 提醒 →
裁剪/压缩 → 不可恢复失败」；预算各家不同——Codex 用跨 root/subagent 共享的 rollout token
账本与记账边界软中止，Claude Code 用会话级 `maxBudgetUsd`（硬错误结果）与 goal `tokenBudget`
（提示级 wrap-up），DeepSeek harness 没有 token 成本账本。本决策采用「显式预算 + 共享账本 +
提醒 + 耗尽中止」，不把提示级 wrap-up 复制成引擎强制层。

## 决策

预算与上下文按以下分层治理：

| 层          | 机制                                                                                                                                                                                                                                                                                                           | 触发与结果                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 模型能力    | `ProviderCapabilities.chat.contextWindowTokens`；预设模型目录 + `/models` 5 字段兼容解析，缺失不造默认                                                                                                                                                                                                         | 模型选定                                                                                                                                   |
| 上下文预算  | `resolveMessageBudget`：`reservedCompletionTokens = min(effectiveMaxOutput, 20_000)`，`messageBudgetTokens = min(contextBudgetTokens ?? usable, usable)`；无窗口能力时回落 32k。显式 `contextBudgetTokens` 只在跨轮会话/摘要定义保留（board.prompt、pet.direct_chat、agent.debug.chat、agent.session.compact） | 单次装配上限                                                                                                                               |
| 提醒        | 用量（billable tokens）达到上限 80% 发 `budget.warning` 并注入 `budgetReminderSection` 剩余额度；载荷带 `scope`（run/rollout）与 `ledger`（usedTokens/limitTokens）                                                                                                                                            | 只提醒，不限制工具                                                                                                                         |
| 轻裁剪/压缩 | assembler 逐段丢媒体；工具结果与 assistant 纯文本强制折叠；自动压缩阈值比例 0.85；连续失败达到 3 次熔断；会话摘要 75% 触发、最近窗口 20%，仍超时依次丢历史图片、缩短 checkpoint、丢弃旧 run 并记 `context.truncated`（`history_trimmed`）；Provider 返回上下文超限（400/422）时反应式压缩重试                  | 装配/请求边界；仍不可装配才 `CONTEXT_BUDGET_EXCEEDED` 失败                                                                                 |
| 预算耗尽    | `tokenBudget` 与工作流共享预算（`RolloutBudget`，`limitTokens()` 供子 run 继承）；token 账本按 billable 口径累计                                                                                                                                                                                               | 到达记账/判定边界发带 `scope`/`ledger` 的 `budget.exhausted`，返回 `status=failed` 与 `AGENT_BUDGET_TOKENS/ROLLOUT_BUDGET`；无强制收尾回合 |
| 时间        | 不设 run/子 run 级墙钟硬上限（对齐 Claude Code、Codex 与 DeepSeek Harness）；时间边界只由单次 Provider 请求超时（180s）、工具 `timeoutMs`、沙箱脚本 self-deadline、审批超时、用户取消与租约恢复承担                                                                                                            | 单次请求、工具、脚本或审批超时直接终止对应调用；run 不因排队、审批等待、子 run 等待、进程停机或耗时较长而失败                              |

- 预算为显式 opt-in：不设默认 token 预算；未配置 `tokenBudget` 且无账本上限的定义不做 token 维度判定，也不以墙钟兜底。
- USD 预算维度已删除：网关无成本源（`costUsd` 永远为 null），`maxBudgetUsd`/`costUsd`/`AGENT_BUDGET_USD` 与观测字段从契约、运行时和 UI 移除；未来有真实计价源时再按 ADR 引入。
- 计量口径：`usage.inputTokens` 为包含缓存命中的总 prompt token，`cachedInputTokens` 为其中缓存命中子集；`billableTokens = max(0, input - clamp(cached, 0, input)) + output`，用于 `tokenBudget`、共享账本、警告阈值与耗尽判定；`usage` 事件保留 raw 与 cached 供观测。
- 预算状态/通知载荷携带 `scope` 与 `ledger`：`remainingTokens` 按触发维度计算（共享账本触发取共享账本剩余，本 run 触发取本 run 剩余）。
- 摘要压缩（`compactionStrategy: 'summary'`）的 provider usage 计入同一账本，并写入 `context.summarized` 事件的 `usage` 字段；摘要结果必须小于被替换片段，否则按 `CONTEXT_BUDGET_EXCEEDED`（`reason: summary_not_smaller`）计入连续失败。
- 定义级无效开关已删除：`maxOutputContinuations`、`maxApiRetries`、`apiRetryBaseMs`、`runtimeMediaMaxSteps`、`toolResultModelVisibleBytes`、`maxBudgetUsd`；Provider 能力开关 `supportsStructuredOutputs`、`supportsPromptCache`、`supportsContextManagement` 与 `provider-native` 压缩策略已删除，模型统一使用 `json` 输出模式 + 输出契约文本。`toolResultModelVisibleBytes` 删除后由全局 `AGENT_TOOL_OUTPUT_LIMIT`（40,000 字节）统一约束模型可见工具结果，超限返回头尾 JSON 占位并保留 durable `tool.result` 与 `agent.tool_result.read` 回读。
- `pipeline.stage.completed` 保留 `status` 契约并附加 `childrenSummary`（completed/failed/cancelled/unknownOutcome）；stage 的 `status` 由子 run 终态推导（任一失败或结果未知为 `failed`，否则任一取消为 `cancelled`，否则 `completed`），子 run 失败仍作为数据进入 `degradedBy`，不改写根 run 的错误归因。
- Provider 调用审计表 `provider_invocations` 记录 `cached_input_units`，供离线核对缓存命中口径。
- 步数与工具调用继续写入检查点与事件，只用于审计与 UI，不作为终止条件。
- `warning` 只注入提醒文本，不改变工具可见性；工具冻结开关已删除。
- 预算耗尽在当前请求完成后的下一个记账/判定边界中止，允许一次响应越过上限（与 Codex 后记账一致）。
- 墙钟维度已彻底删除：`AgentDefinitionLimits.maxWallTimeMs`、`wall_time` 原因、`remainingWallTimeMs` 事件字段、`AGENT_BUDGET_WALLTIME` 错误码与观测/调试 DTO 的墙钟上限均不再存在；旧事件多出的字段在读取时按未知字段忽略。排队、等待审批、等待子 run、进程重启停机与慢 Provider 都不再消耗或触发 run 级失败。最终化 watcher 不再按定义墙钟设置 deadline，只等待 run 终态或缺失。
- 输出信封的 `degradedBy` 只来自 pipeline 中终态不是 `completed` 的子 run 清单，不再写入 `budget:<reason>`。
- 预算与上下文事件进入追加事件日志（`budget.warning`、`budget.exhausted`、`context.truncated`、`context.compacted`、`context.assistant_compacted`），可随 run 重放核对；检查点持久化 `consecutiveCompactionFailures` 供恢复后继续熔断计数。

## 影响

- 复杂任务的下限从「整单失败」变为先裁剪/压缩/收尾失败边界，但预算耗尽时不再伪造带降级标记的成功输出，而是按明确预算错误码中止。
- 未配置预算的定义需要按成本目标显式声明 `tokenBudget`；共享账本按工作流累计，子 run 继承父链上限。
- 旧运行记录中的历史软收尾事件与旧检查点字段不再由新代码生成；读取旧数据时未知字段按空记录忽略。
- 降级结果可能证据不完整，必须显式标记、可审计、可拒绝；不得静默当作完整结果。
