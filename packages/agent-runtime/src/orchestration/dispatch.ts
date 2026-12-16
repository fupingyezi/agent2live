import type { DispatchNodeType, WorkflowDefinition } from '../contracts'

export type { DispatchNodeType, WorkflowDefinition } from '../contracts'

export interface DispatchState {
  dispatched: Partial<Record<DispatchNodeType, number>>
  dispatchedByDefinition: Record<string, number>
  /** 按定义统计在途子 run 数；用于判断阶段顺序拒绝是否应等待而非重试。 */
  activeByDefinition: Record<string, number>
  /** 按定义统计已收敛的子 run 数；阶段前置只认完成结果而不是派发意图。 */
  completedByDefinition: Record<string, number>
  depth: number
  activeReadOnly: number
  activeWrite: number
  duplicateAnalysisResults: number
}

export interface DispatchRequest {
  type: DispatchNodeType
  writesCandidate: boolean
  definitionId?: string
}

export type DispatchDecision = { ok: true } | { ok: false; code: string; waitForDefinitionIds?: string[] }

/** 阶段前置未满足时返回拒绝；前置阶段有在途子 run 时附带需要等待的定义。 */
function stageOrderFailure(
  stages: NonNullable<WorkflowDefinition['stages']>,
  stageIndex: number,
  state: DispatchState
): DispatchDecision | null {
  for (const prior of stages.slice(0, stageIndex)) {
    if ((state.completedByDefinition[prior.definitionId] ?? 0) >= prior.minCount) continue
    const pending = (state.activeByDefinition[prior.definitionId] ?? 0) > 0
    return {
      ok: false,
      code: 'AGENT_DISPATCH_STAGE_ORDER',
      ...(pending ? { waitForDefinitionIds: [prior.definitionId] } : {})
    }
  }
  return null
}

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
  if (workflow.stages) {
    if (request.definitionId === undefined) {
      return { ok: false, code: 'AGENT_DISPATCH_STAGE_NOT_ALLOWED' }
    }
    const stageIndex = workflow.stages.findIndex((stage) => stage.definitionId === request.definitionId)
    const stage = workflow.stages[stageIndex]
    if (!stage) return { ok: false, code: 'AGENT_DISPATCH_STAGE_NOT_ALLOWED' }
    // 阶段声明的节点类型同时是派发白名单：同一 definition 不能换一种节点类型绕过阶段。
    if (stage.nodeType !== undefined && request.type !== stage.nodeType) {
      return { ok: false, code: 'AGENT_DISPATCH_STAGE_NOT_ALLOWED' }
    }
    if ((state.dispatchedByDefinition[stage.definitionId] ?? 0) >= stage.maxCount) {
      return { ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' }
    }
    const stageOrder = stageOrderFailure(workflow.stages, stageIndex, state)
    if (stageOrder !== null) return stageOrder
  }
  return { ok: true }
}
