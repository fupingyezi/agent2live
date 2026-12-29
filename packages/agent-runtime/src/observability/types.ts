import type { AgentDefinitionLimits } from '../agent/definitions'
import type { AgentRunRecord, PendingApproval, ToolCallRecord } from '../ports/store'
import type { PersistedAgentEvent } from '../events/types'
import type { ToolSideEffect } from '../tools/definition'

/** 预算快照只需要定义里的 token 上限；未配置时按 null 展示。 */
export type ObservabilityLimits = Pick<AgentDefinitionLimits, 'tokenBudget'>

/** 单 run 观测投影的全部输入；事件按 seq 升序，调用与审批行都属于该 run。 */
export interface ObservabilityInput {
  run: AgentRunRecord
  events: readonly PersistedAgentEvent[]
  invocations: readonly ToolCallRecord[]
  approvals: readonly PendingApproval[]
  limits: ObservabilityLimits | null
  sideEffectOf: (toolId: string) => ToolSideEffect | null
}
