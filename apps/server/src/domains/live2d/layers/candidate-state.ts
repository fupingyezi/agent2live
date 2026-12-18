import {
  applyLayerOperations,
  LayerOperationError,
  validateLayerOperations,
  type LayerOperation,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AgentRuntimeError } from '@agent2live/agent-runtime'

/**
 * 校验与预览工具看到的是候选状态：存储文档只保存基线，替换像素与新增图层尚未落库。
 * 传入候选操作后按 AI 身份套用，未传或空操作时直接返回基线，保持旧调用的语义。
 */
export function candidateLayerState(
  state: Live2DLayerDocumentState,
  operations: readonly LayerOperation[] | undefined,
  toolId: string
): Live2DLayerDocumentState {
  if (operations === undefined || operations.length === 0) return state
  const validation = validateLayerOperations(state, operations, { actor: 'ai' })
  if (!validation.valid) {
    const blocker = validation.blockers[0]
    throw new AgentRuntimeError('LAYER_OPERATION_INVALID', {
      detail: `${toolId} candidate operations are invalid: ${blocker?.message ?? blocker?.code ?? 'UNKNOWN'}`
    })
  }
  try {
    return applyLayerOperations(state, operations, { actor: 'ai' })
  } catch (error) {
    if (error instanceof LayerOperationError) {
      throw new AgentRuntimeError('LAYER_OPERATION_INVALID', {
        detail: `${toolId} candidate operations are invalid: ${error.blockers[0]?.message ?? 'UNKNOWN'}`
      })
    }
    throw error
  }
}
