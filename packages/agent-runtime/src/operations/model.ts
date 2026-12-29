import {
  agentOperationKindSchema,
  agentOperationStatusSchema,
  type AgentOperationContentDto,
  type AgentOperationDto,
  type AgentOperationKindDto,
  type AgentOperationStatusDto
} from '@agent2live/contracts'

export const AGENT_OPERATION_KINDS = agentOperationKindSchema.options
export const AGENT_OPERATION_STATUSES = agentOperationStatusSchema.options
export type AgentOperationKind = AgentOperationKindDto
export type AgentOperationStatus = AgentOperationStatusDto
export type AgentOperationContent = AgentOperationContentDto
export type AgentOperationLocation = AgentOperationDto['locations'][number]
export type AgentOperation = Readonly<Omit<AgentOperationDto, 'content' | 'locations'>> & {
  readonly content: readonly AgentOperationContent[]
  readonly locations: readonly AgentOperationLocation[]
}

export type CreateAgentOperationInput = Omit<AgentOperation, 'revision'>
export type AgentOperationPatch = Partial<Omit<AgentOperation, 'id' | 'runId' | 'revision'>>

const TERMINAL_STATUSES = new Set<AgentOperationStatus>(['completed', 'failed', 'cancelled'])

/** 操作创建后只通过 revision 更新；终态不可重新进入运行态。 */
export function createAgentOperation(input: CreateAgentOperationInput): AgentOperation {
  return Object.freeze({ ...input, revision: 0 })
}

/** 每次可见变化递增 revision；patch 不包含身份字段，避免调用方改写稳定 key。 */
export function updateAgentOperation(operation: AgentOperation, patch: AgentOperationPatch): AgentOperation {
  if (
    TERMINAL_STATUSES.has(operation.status) &&
    patch.status !== undefined &&
    patch.status !== operation.status
  ) {
    throw new Error(`AgentOperation ${operation.id} cannot leave terminal status ${operation.status}`)
  }
  return Object.freeze({
    ...operation,
    ...patch,
    revision: operation.revision + 1
  })
}
