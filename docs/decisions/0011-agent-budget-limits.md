# ADR 0011: Agent 预算上限与耗尽中止

状态：已接受（2026-12-07，2026-12-16 修订）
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

| 层          | 机制                                                                                                                                                                                                                                                                                          | 触发与结果                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 模型能力    | `ProviderCapabilities.chat.contextWindowTokens`；预设模型目录 + `/models` 5 字段兼容解析，缺失不造默认                                                                                                                                                                                        | 模型选定                                                                                                                          |
| 上下文预算  | `resolveMessageBudget`：`reservedCompletionTokens = min(effectiveMaxOutput, 20_000)`，`messageBudgetTokens = min(contextBudgetTokens ?? usable, usable)`；无窗口能力时回落 32k                                                                                                                | 单次装配上限                                                                                                                      |
| 提醒        | 达到上限 80% 发 `budget.warning` 并注入 `budgetReminderSection` 剩余额度                                                                                                                                                                                                                      | 只提醒，不限制工具                                                                                                                |
| 轻裁剪/压缩 | assembler 逐段丢媒体；工具结果与 assistant 纯文本强制折叠；自动压缩阈值比例 0.85；连续失败达到 3 次熔断；会话摘要 75% 触发、最近窗口 20%，仍超时依次丢历史图片、缩短 checkpoint、丢弃旧 run 并记 `context.truncated`（`history_trimmed`）；Provider 返回上下文超限（400/422）时反应式压缩重试 | 装配/请求边界；仍不可装配才 `CONTEXT_BUDGET_EXCEEDED` 失败                                                                        |
| 预算耗尽    | `tokenBudget`、`maxBudgetUsd`、工作流共享预算（`RolloutBudget`，`limitTokens()` 供子 run 继承）与 `maxWallTimeMs`                                                                                                                                                                             | 到达记账/判定边界发 `budget.exhausted`，返回 `status=failed` 与 `AGENT_BUDGET_TOKENS/USD/ROLLOUT_BUDGET/WALLTIME`；无强制收尾回合 |
| 结构        | 子 Agent 深度、节点数、只读并发配额                                                                                                                                                                                                                                                           | 拒绝派发；前置阶段有在途子 run 时先等待收敛，同 session/定义版本/scope 的先前根 run 仅继承阶段完成证据                            |
| 时间        | 单次 Provider/工具超时、审批超时、取消、租约丢失                                                                                                                                                                                                                                              | 直接终止                                                                                                                          |

- 预算为显式 opt-in：不设默认 token 预算；未配置 `tokenBudget`/`maxBudgetUsd` 且无账本上限的定义不做该维度判定，仍受 `maxWallTimeMs` 兜底。
- 步数与工具调用继续写入检查点与事件，只用于审计与 UI，不作为终止条件。
- `warning` 只注入提醒文本，不改变工具可见性；工具冻结开关已删除。
- 预算耗尽与墙钟越界都在当前请求完成后的下一个记账/判定边界中止，允许一次响应越过上限（与 Codex 后记账一致）。
- 输出信封的 `degradedBy` 只来自 `childFailurePolicy: continue_degraded` 的失败子 run 清单，不再写入 `budget:<reason>`。
- 预算与上下文事件进入追加事件日志（`budget.warning`、`budget.exhausted`、`context.truncated`、`context.compacted`、`context.assistant_compacted`），可随 run 重放核对；检查点持久化 `consecutiveCompactionFailures` 供恢复后继续熔断计数。

## 影响

- 复杂任务的下限从「整单失败」变为先裁剪/压缩/收尾失败边界，但预算耗尽时不再伪造带降级标记的成功输出，而是按明确预算错误码中止。
- 未配置预算的定义需要按成本目标显式声明 `tokenBudget` / `maxBudgetUsd`；共享账本按工作流累计，子 run 继承父链上限。
- 旧运行记录中的历史软收尾事件与旧检查点字段不再由新代码生成；读取旧数据时未知字段按空记录忽略。
- 降级结果可能证据不完整，必须显式标记、可审计、可拒绝；不得静默当作完整结果。
