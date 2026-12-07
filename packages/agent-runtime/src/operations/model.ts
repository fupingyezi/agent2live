export const AGENT_OPERATION_KINDS = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'delegate',
  'other'
] as const

export type AgentOperationKind = (typeof AGENT_OPERATION_KINDS)[number]

export const AGENT_OPERATION_STATUSES = [
  'streaming-input',
  'pending',
  'running',
  'waiting-approval',
  'waiting-user',
  'completed',
  'failed',
  'cancelled'
] as const

export type AgentOperationStatus = (typeof AGENT_OPERATION_STATUSES)[number]

export type AgentOperationContent =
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
  | { type: 'image'; assetId: string | null; mimeType: string | null; filename: string | null }
  | { type: 'file'; assetId: string | null; mimeType: string | null; filename: string | null }

export interface AgentOperationLocation {
  path: string
  line: number | null
  column: number | null
}

export interface AgentOperation {
  readonly id: string
  readonly runId: string
  readonly turnIndex: number
  readonly stepIndex: number
  readonly parentOperationId: string | null
  readonly kind: AgentOperationKind
  readonly status: AgentOperationStatus
  readonly title: string
  readonly subtitle: string | null
  readonly content: readonly AgentOperationContent[]
  readonly locations: readonly AgentOperationLocation[]
  readonly revision: number
  readonly startedAt: number | null
  readonly endedAt: number | null
  readonly errorCode: string | null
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
