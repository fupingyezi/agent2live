import type {
  AgentDefinitionLimits,
  AgentRunRecord,
  PersistedAgentEvent,
  PendingApproval,
  ToolCallRecord
} from '../contracts'
import type { ToolSideEffect } from '../tools/definition'

/** 预算快照只需要定义里的三项上限；token 与 USD 未配置时按 null 展示。 */
export type ObservabilityLimits = Pick<
  AgentDefinitionLimits,
  'maxWallTimeMs' | 'tokenBudget' | 'maxBudgetUsd'
>

/** 单 run 观测投影的全部输入；事件按 seq 升序，调用与审批行都属于该 run。 */
export interface ObservabilityInput {
  run: AgentRunRecord
  events: readonly PersistedAgentEvent[]
  invocations: readonly ToolCallRecord[]
  approvals: readonly PendingApproval[]
  limits: ObservabilityLimits | null
  sideEffectOf: (toolId: string) => ToolSideEffect | null
}
