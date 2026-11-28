export type DispatchNodeType =
  | 'agent'
  | 'external_agent'
  | 'tool'
  | 'sandbox'
  | 'validator'
  | 'approval'
  | 'join'

export interface WorkflowDefinition {
  name: string
  nodeQuotas: Partial<Record<DispatchNodeType, number>>
  maxDepth: number
  maxNodes: number
  maxConcurrentReadOnly: number
}

export interface DispatchState {
  dispatched: Partial<Record<DispatchNodeType, number>>
  depth: number
  activeReadOnly: number
  activeWrite: number
  duplicateAnalysisResults: number
}

export interface DispatchRequest {
  type: DispatchNodeType
  writesCandidate: boolean
}

export type DispatchDecision = { ok: true } | { ok: false; code: string }

export function checkDispatch(
  workflow: WorkflowDefinition,
  request: DispatchRequest,
  state: DispatchState
): DispatchDecision {
  // 校验顺序固定：节点类型 → 单类配额 → 总节点数 → 深度 → 并发 → 冗余分析。
  // 先命中的规则直接返回，顺序本身是契约的一部分。
  const quota = workflow.nodeQuotas[request.type]
  if (quota === undefined || quota <= 0) {
    return { ok: false, code: 'AGENT_DISPATCH_NODE_NOT_ALLOWED' }
  }
  const used = state.dispatched[request.type] ?? 0
  if (used >= quota) return { ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' }
  const total = Object.values(state.dispatched).reduce((sum, value) => sum + (value ?? 0), 0)
  if (total >= workflow.maxNodes) return { ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' }
  if (state.depth + 1 > workflow.maxDepth) return { ok: false, code: 'AGENT_DISPATCH_DEPTH_EXCEEDED' }
  if (request.writesCandidate) {
    if (state.activeWrite >= 1) return { ok: false, code: 'AGENT_DISPATCH_CONCURRENCY_EXCEEDED' }
  } else if (state.activeReadOnly >= workflow.maxConcurrentReadOnly) {
    return { ok: false, code: 'AGENT_DISPATCH_CONCURRENCY_EXCEEDED' }
  }
  const isAnalysis = request.type === 'agent' && !request.writesCandidate
  if (isAnalysis && state.duplicateAnalysisResults >= 2) {
    return { ok: false, code: 'AGENT_DISPATCH_REDUNDANT' }
  }
  return { ok: true }
}
