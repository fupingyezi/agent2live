import type { AgentChildTerminalStatus } from '../events/chunks'
import type { AgentRunRecord } from '../ports/store'
import type { PersistedAgentEvent } from '../events/types'
import type {
  PipelineAgentDefinition,
  PipelineChildDelivery,
  PipelineChildResult
} from '../agent/definitions'
import type { RolloutBudget } from '../budget/rollout-budget'
import type { ChunkEmitter } from '../events/emitter'
import type { Clock } from '../ports/runtime'
import type { CompletionGuardResult, LoopOutcome } from '../loop/engine'

/** 子 run 只接收冻结任务与上下文；slotId 在一个 pipeline 内唯一并形成幂等键。 */
export interface PipelineChildRunInput {
  parentRunId: string
  slotId: string
  definitionId: string
  definitionVersion: string
  task: string
  context: Record<string, unknown>
  label: string
  delivery: PipelineChildDelivery
}

/** 宿主执行子 run 的最小接口：启动/复用、等待终态与取消。 */
export interface PipelineChildRuntime {
  runChild(
    input: PipelineChildRunInput,
    signal: AbortSignal,
    onStarted?: (childRunId: string) => void
  ): Promise<PipelineChildResult>
  cancelChildren(childRunIds: readonly string[]): Promise<void>
}

export interface PipelineRunInput {
  run: AgentRunRecord
  definition: PipelineAgentDefinition
  snapshot: unknown
  emitter: ChunkEmitter
  clock: Clock
  signal: AbortSignal
  existingEvents: readonly PersistedAgentEvent[]
  childRuntime: PipelineChildRuntime
  host?: Readonly<Record<string, unknown>>
  rolloutBudget?: RolloutBudget
  completionGuard?: () => Promise<CompletionGuardResult>
}

export type PipelineRunResult = LoopOutcome

export type PipelineChildStatus = AgentChildTerminalStatus
