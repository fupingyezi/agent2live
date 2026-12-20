import {
  RigOperationError,
  applyRigOperations,
  rigOperationsSchema,
  type Live2DRigDocumentState,
  type RigOperation,
  type RigValidateIssue
} from '@agent2live/contracts'

export interface RigProposalFacts {
  documentId: string
  targetPartIds: string[]
  state: Live2DRigDocumentState
  layerItems: readonly { id: string }[]
}

export interface RigProposalEvaluationInput {
  operations: unknown
  facts: RigProposalFacts
}

export interface RigProposalEvaluation {
  issues: RigValidateIssue[]
  candidateState: Live2DRigDocumentState | null
}

const MAX_ISSUES = 64

const MAX_MESSAGE_LENGTH = 500

function block(code: string, message: string, refs: Partial<RigValidateIssue> = {}): RigValidateIssue {
  return { severity: 'block', code, message: message.slice(0, MAX_MESSAGE_LENGTH), ...refs }
}

function warning(code: string, message: string, refs: Partial<RigValidateIssue> = {}): RigValidateIssue {
  return { severity: 'warning', code, message: message.slice(0, MAX_MESSAGE_LENGTH), ...refs }
}

function referencedPartIds(operations: readonly RigOperation[]): string[] {
  const ids: string[] = []
  for (const operation of operations) {
    switch (operation.type) {
      case 'set_part':
      case 'remove_part':
        ids.push(operation.partId)
        break
      case 'add_part':
        if (operation.part.parentId !== null) ids.push(operation.part.parentId)
        break
      default:
        break
    }
  }
  return [...new Set(ids)]
}

function introducedPartIds(operations: readonly RigOperation[]): Set<string> {
  const ids = new Set<string>()
  for (const operation of operations) {
    if (operation.type === 'add_part') ids.add(operation.part.id)
  }
  return ids
}

function scopeWarnings(
  operations: readonly RigOperation[],
  targetPartIds: readonly string[]
): RigValidateIssue[] {
  const targets = new Set(targetPartIds)
  if (targets.size === 0) return []
  const introduced = introducedPartIds(operations)
  return referencedPartIds(operations)
    .filter((partId) => !targets.has(partId) && !introduced.has(partId))
    .map((partId) =>
      warning('TARGET_OUT_OF_SCOPE', `operation touches a part outside targetPartIds: ${partId}`, { partId })
    )
}

function blockerIssue(blocker: {
  code: string
  message: string
  partId?: string
  parameterId?: string
  layerId?: string
}): RigValidateIssue {
  return block(blocker.code, blocker.message, {
    ...(blocker.partId === undefined ? {} : { partId: blocker.partId }),
    ...(blocker.parameterId === undefined ? {} : { parameterId: blocker.parameterId }),
    ...(blocker.layerId === undefined ? {} : { layerId: blocker.layerId })
  })
}

function applyOperationsErrorIssue(error: unknown): RigValidateIssue[] {
  if (error instanceof RigOperationError) return error.blockers.map(blockerIssue)
  if (error instanceof Error) return [block('OPERATION_REJECTED', error.message)]
  return [block('OPERATION_REJECTED', 'rig proposal validation failed')]
}

function applyOperations(input: RigProposalEvaluationInput, operations: readonly RigOperation[]) {
  try {
    const candidateState = applyRigOperations(input.facts.state, operations, {
      actor: 'ai',
      layerItems: input.facts.layerItems
    })
    return {
      candidateState,
      issues: candidateState.validation.warnings.map((entry) => warning('DOCUMENT_VALIDATION_WARNING', entry))
    }
  } catch (error) {
    return { candidateState: null, issues: applyOperationsErrorIssue(error) }
  }
}

/**
 * 绑定提案评估：可应用性问题为 block，目标部件范围与文档质量提示为 warning。
 * 工具校验与收尾共用这套判定，避免两边规则漂移。
 */
export function evaluateRigProposal(input: RigProposalEvaluationInput): RigProposalEvaluation {
  if (Array.isArray(input.operations) && input.operations.length === 0) {
    return { issues: [block('OPERATIONS_EMPTY', 'rig operations are empty')], candidateState: null }
  }
  const parsed = rigOperationsSchema.safeParse(input.operations)
  if (!parsed.success) {
    return { issues: [block('OPERATIONS_INVALID', 'rig operations are invalid')], candidateState: null }
  }
  const operations = parsed.data
  if (input.facts.state.psd2live) {
    const unsupported = operations.find(
      (op) =>
        !['add_parameter', 'set_parameter', 'translate_axis', 'bind_mesh', 'psd2live_workspace'].includes(
          op.type
        )
    )
    if (unsupported)
      return {
        issues: [
          block(
            'UNSUPPORTED_OPERATION',
            'Use the MCP workspace for this edit instead of a shortcut: ' + unsupported.type
          )
        ],
        candidateState: null
      }
  }
  const applied = applyOperations(input, operations)
  const issues = [...scopeWarnings(operations, input.facts.targetPartIds), ...applied.issues]
  return { issues: issues.slice(0, MAX_ISSUES), candidateState: applied.candidateState }
}
