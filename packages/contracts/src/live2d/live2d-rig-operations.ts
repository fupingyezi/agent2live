import { z } from 'zod'
import {
  LIVE2D_RIG_MAX_DEFORMERS,
  LIVE2D_RIG_MAX_PARAMETERS,
  LIVE2D_RIG_MAX_PARTS,
  live2dRigParameterSchema,
  live2dRigPartSchema,
  validateRigDocument,
  type Live2DRigDocumentState,
  type Live2DRigParameter,
  type Live2DRigPart
} from './live2d-rig'

/** 单次提交的绑定操作数量上限，限制一次撤销单元包含的改动量。 */
export const RIG_OPERATION_BATCH_LIMIT = 100

export const RIG_OPERATION_ACTORS = ['user', 'ai'] as const

export type RigOperationActor = (typeof RIG_OPERATION_ACTORS)[number]

export const RIG_OPERATION_BLOCKER_CODES = [
  'RIG_PARAMETER_NOT_FOUND',
  'RIG_PART_NOT_FOUND',
  'RIG_DUPLICATE_ID',
  'RIG_INVALID_RANGE',
  'RIG_FOREIGN_LAYER',
  'RIG_BINDING_OP_DENIED',
  'OPERATION_UNKNOWN',
  'RIG_INVALID_STATE'
] as const

export type RigOperationBlockerCode = (typeof RIG_OPERATION_BLOCKER_CODES)[number]

const operationEntityIdSchema = z.string().min(1).max(64)

const operationHashSchema = z.string().regex(/^[0-9a-f]{64}$/)

const operationLayerIdSchema = z.string().min(1).max(64)

const operationDeformerSchema = z.record(z.string(), z.unknown())

/** 参数更新只合并声明字段；三个字段都缺省时操作无副作用。 */
export const setRigParameterOperationSchema = z
  .object({
    type: z.literal('set_parameter'),
    parameterId: operationEntityIdSchema,
    min: z.number().optional(),
    max: z.number().optional(),
    defaultValue: z.number().optional()
  })
  .strict()

export const addRigParameterOperationSchema = z
  .object({
    type: z.literal('add_parameter'),
    parameter: live2dRigParameterSchema
  })
  .strict()

export const removeRigParameterOperationSchema = z
  .object({
    type: z.literal('remove_parameter'),
    parameterId: operationEntityIdSchema
  })
  .strict()

/** 部件更新只合并声明字段；parentId 显式 null 表示提升为根部件。 */
export const setRigPartOperationSchema = z
  .object({
    type: z.literal('set_part'),
    partId: operationEntityIdSchema,
    layerIds: z.array(operationLayerIdSchema).max(256).optional(),
    parentId: operationEntityIdSchema.nullable().optional()
  })
  .strict()

export const addRigPartOperationSchema = z
  .object({
    type: z.literal('add_part'),
    part: live2dRigPartSchema
  })
  .strict()

export const removeRigPartOperationSchema = z
  .object({
    type: z.literal('remove_part'),
    partId: operationEntityIdSchema
  })
  .strict()

/** 变形器没有稳定 id，按索引覆盖；索引等于当前长度时追加。 */
export const setRigDeformerOperationSchema = z
  .object({
    type: z.literal('set_deformer'),
    deformerIndex: z.number().int().nonnegative(),
    deformer: operationDeformerSchema
  })
  .strict()

export const setRigPhysicsOperationSchema = z
  .object({
    type: z.literal('set_physics'),
    physics: operationDeformerSchema.nullable()
  })
  .strict()

/**
 * 绑定状态只由用户显式完成：hash 变化或重新绑定都是用户动作，
 * AI 只能建议参数与结构，不能自行把文档标记为已绑定。
 */
export const setRigBinderStateOperationSchema = z
  .object({
    type: z.literal('set_binder_state'),
    needsRebind: z.boolean().optional(),
    sourceLayerContentHash: operationHashSchema.nullable().optional(),
    binderStateAssetId: operationEntityIdSchema.nullable().optional()
  })
  .strict()

export const translateRigAxisSchema = z
  .object({
    type: z.literal('translate_axis'),
    parameterId: operationEntityIdSchema,
    target: z
      .string()
      .regex(/^warp:.+/)
      .max(256),
    value: z.number(),
    delta: z.tuple([z.number().min(-1).max(1), z.number().min(-1).max(1)])
  })
  .strict()

// Bind existing ArtMeshes in canvas space. PSD layer groups and draw order are unchanged.
export const bindRigMeshSchema = z
  .object({
    type: z.literal('bind_mesh'),
    targets: z
      .array(
        z
          .string()
          .max(256)
          .regex(/^mesh:.+$/)
      )
      .min(1)
      .max(128),
    parent: z
      .string()
      .max(256)
      .regex(/^(warp|rotation):.+$/)
  })
  .strict()

// 只指向本轮隔离工程，模型不能指定其它工程的路径、资产或归档哈希。
export const rigOperationSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('psd2live_workspace'),
      poses: z.array(z.record(z.string(), z.number().finite())).min(1).max(4).optional()
    })
    .strict(),
  bindRigMeshSchema,
  translateRigAxisSchema,
  setRigParameterOperationSchema,
  addRigParameterOperationSchema,
  removeRigParameterOperationSchema,
  setRigPartOperationSchema,
  addRigPartOperationSchema,
  removeRigPartOperationSchema,
  setRigDeformerOperationSchema,
  setRigPhysicsOperationSchema,
  setRigBinderStateOperationSchema
])

export const rigOperationsSchema = z.array(rigOperationSchema).max(RIG_OPERATION_BATCH_LIMIT)

export type SetRigParameterOperation = z.infer<typeof setRigParameterOperationSchema>
export type AddRigParameterOperation = z.infer<typeof addRigParameterOperationSchema>
export type RemoveRigParameterOperation = z.infer<typeof removeRigParameterOperationSchema>
export type SetRigPartOperation = z.infer<typeof setRigPartOperationSchema>
export type AddRigPartOperation = z.infer<typeof addRigPartOperationSchema>
export type RemoveRigPartOperation = z.infer<typeof removeRigPartOperationSchema>
export type SetRigDeformerOperation = z.infer<typeof setRigDeformerOperationSchema>
export type SetRigPhysicsOperation = z.infer<typeof setRigPhysicsOperationSchema>
export type SetRigBinderStateOperation = z.infer<typeof setRigBinderStateOperationSchema>

export type RigOperation = z.infer<typeof rigOperationSchema>

export type RigOperations = z.infer<typeof rigOperationsSchema>

export interface RigOperationBlocker {
  code: RigOperationBlockerCode
  message: string
  parameterId?: string
  partId?: string
  layerId?: string
}

export interface RigOperationValidation {
  valid: boolean
  blockers: RigOperationBlocker[]
  warnings: string[]
}

export interface ApplyRigOperationsOptions {
  actor?: RigOperationActor
  /** 已知图层条目；提供后部件引用会被核对，未知图层按 RIG_FOREIGN_LAYER 拒绝。 */
  layerItems?: readonly { id: string }[] | null
}

/** 批量操作被拒绝时携带全部阻塞项，调用方无需重新校验即可展示原因。 */
export class RigOperationError extends Error {
  readonly blockers: RigOperationBlocker[]

  constructor(blockers: RigOperationBlocker[]) {
    super(blockers[0]?.message ?? 'rig operation rejected')
    this.name = 'RigOperationError'
    this.blockers = blockers
  }
}

interface SimulationResult {
  state: Live2DRigDocumentState
  blockers: RigOperationBlocker[]
}

function invalidRange(message: string, field: { parameterId?: string; partId?: string } = {}) {
  return { code: 'RIG_INVALID_RANGE' as const, message, ...field }
}

function hasValidParameterRange(parameter: Live2DRigParameter): boolean {
  if (
    !Number.isFinite(parameter.min) ||
    !Number.isFinite(parameter.max) ||
    !Number.isFinite(parameter.defaultValue)
  ) {
    return false
  }
  return parameter.min <= parameter.defaultValue && parameter.defaultValue <= parameter.max
}

function hashLayerItems(layerItems: readonly { id: string }[] | null | undefined): Set<string> | null {
  return layerItems === null || layerItems === undefined ? null : new Set(layerItems.map((item) => item.id))
}

function foreignLayerBlocker(partId: string, layerId: string): RigOperationBlocker {
  return {
    code: 'RIG_FOREIGN_LAYER',
    partId,
    layerId,
    message: `rig part references a layer outside the document: ${partId}/${layerId}`
  }
}

/** 部件图层引用必须唯一，且在所有已知图层条目内。 */
function layerReferenceBlockers(
  partId: string,
  layerIds: readonly string[],
  knownLayers: Set<string> | null
): RigOperationBlocker[] {
  const blockers: RigOperationBlocker[] = []
  const seen = new Set<string>()
  for (const layerId of layerIds) {
    if (seen.has(layerId)) {
      blockers.push({
        code: 'RIG_DUPLICATE_ID',
        partId,
        layerId,
        message: `rig part references the same layer twice: ${partId}/${layerId}`
      })
    }
    seen.add(layerId)
    if (knownLayers !== null && !knownLayers.has(layerId)) {
      blockers.push(foreignLayerBlocker(partId, layerId))
    }
  }
  return blockers
}

/** 父链遍历遇到待设置的祖先即为环；没有父链时不会成环。 */
function wouldCreateCycle(parts: readonly Live2DRigPart[], partId: string, parentId: string): boolean {
  const byId = new Map(parts.map((part) => [part.id, part]))
  const seen = new Set<string>()
  let current: string | null = parentId
  while (current !== null) {
    if (current === partId) return true
    if (seen.has(current)) return false
    seen.add(current)
    current = byId.get(current)?.parentId ?? null
  }
  return false
}

function validationBlocker(message: string): RigOperationBlocker {
  if (message.includes('duplicate')) return { code: 'RIG_DUPLICATE_ID', message }
  if (message.includes('range is invalid')) return invalidRange(message)
  if (message.includes('references unknown layer')) return { code: 'RIG_FOREIGN_LAYER', message }
  if (message.includes('parent does not exist')) return { code: 'RIG_PART_NOT_FOUND', message }
  return { code: 'RIG_INVALID_STATE', message }
}

function simulate(
  baseState: Live2DRigDocumentState,
  operations: readonly unknown[],
  options: ApplyRigOperationsOptions
): SimulationResult {
  const actor = options.actor ?? 'user'
  const knownLayers = hashLayerItems(options.layerItems)
  let parameters = baseState.parameters.map((parameter) => ({ ...parameter }))
  let parts = baseState.parts.map((part) => ({ ...part, layerIds: [...part.layerIds] }))
  const deformers = baseState.deformers.map((deformer) => ({ ...deformer }))
  let physics = baseState.physics
  let needsRebind = baseState.needsRebind
  let sourceLayerContentHash = baseState.sourceLayerContentHash
  let binderStateAssetId = baseState.binderStateAssetId
  const blockers: RigOperationBlocker[] = []

  for (const raw of operations) {
    const parsed = rigOperationSchema.safeParse(raw)
    if (!parsed.success) {
      blockers.push({ code: 'OPERATION_UNKNOWN', message: 'rig operation is not recognized' })
      continue
    }
    const operation = parsed.data
    if (operation.type === 'set_binder_state') {
      if (actor === 'ai') {
        blockers.push({
          code: 'RIG_BINDING_OP_DENIED',
          message: 'AI cannot change the rig binding state'
        })
        continue
      }
      if (operation.needsRebind !== undefined) needsRebind = operation.needsRebind
      if (operation.sourceLayerContentHash !== undefined) {
        sourceLayerContentHash = operation.sourceLayerContentHash
      }
      if (operation.binderStateAssetId !== undefined) {
        binderStateAssetId = operation.binderStateAssetId
      }
      continue
    }

    switch (operation.type) {
      case 'add_parameter': {
        const parameter = operation.parameter
        if (parameters.some((current) => current.id === parameter.id)) {
          blockers.push({
            code: 'RIG_DUPLICATE_ID',
            parameterId: parameter.id,
            message: `rig parameter id already exists: ${parameter.id}`
          })
          break
        }
        if (parameters.length >= LIVE2D_RIG_MAX_PARAMETERS) {
          blockers.push(invalidRange(`rig document cannot exceed ${LIVE2D_RIG_MAX_PARAMETERS} parameters`))
          break
        }
        if (!hasValidParameterRange(parameter)) {
          blockers.push(
            invalidRange(`rig parameter range is invalid: ${parameter.id}`, { parameterId: parameter.id })
          )
          break
        }
        parameters = [...parameters, { ...parameter }]
        break
      }
      case 'set_parameter': {
        const index = parameters.findIndex((parameter) => parameter.id === operation.parameterId)
        const current = parameters[index]
        if (current === undefined) {
          blockers.push({
            code: 'RIG_PARAMETER_NOT_FOUND',
            parameterId: operation.parameterId,
            message: `rig parameter is not in the document: ${operation.parameterId}`
          })
          break
        }
        const updated: Live2DRigParameter = {
          id: current.id,
          min: operation.min ?? current.min,
          max: operation.max ?? current.max,
          defaultValue: operation.defaultValue ?? current.defaultValue
        }
        if (!hasValidParameterRange(updated)) {
          blockers.push(
            invalidRange(`rig parameter range is invalid: ${operation.parameterId}`, {
              parameterId: operation.parameterId
            })
          )
          break
        }
        parameters = parameters.map((parameter, position) => (position === index ? updated : parameter))
        break
      }
      case 'remove_parameter': {
        if (!parameters.some((parameter) => parameter.id === operation.parameterId)) {
          blockers.push({
            code: 'RIG_PARAMETER_NOT_FOUND',
            parameterId: operation.parameterId,
            message: `rig parameter is not in the document: ${operation.parameterId}`
          })
          break
        }
        parameters = parameters.filter((parameter) => parameter.id !== operation.parameterId)
        break
      }
      case 'add_part': {
        const part = operation.part
        if (parts.some((current) => current.id === part.id)) {
          blockers.push({
            code: 'RIG_DUPLICATE_ID',
            partId: part.id,
            message: `rig part id already exists: ${part.id}`
          })
          break
        }
        if (parts.length >= LIVE2D_RIG_MAX_PARTS) {
          blockers.push(invalidRange(`rig document cannot exceed ${LIVE2D_RIG_MAX_PARTS} parts`))
          break
        }
        if (part.parentId !== null && !parts.some((current) => current.id === part.parentId)) {
          blockers.push({
            code: 'RIG_PART_NOT_FOUND',
            partId: part.id,
            message: `rig part parent does not exist: ${part.id}/${part.parentId}`
          })
          break
        }
        const layerBlockers = layerReferenceBlockers(part.id, part.layerIds, knownLayers)
        if (layerBlockers.length > 0) {
          blockers.push(...layerBlockers)
          break
        }
        parts = [...parts, { ...part, layerIds: [...part.layerIds] }]
        break
      }
      case 'set_part': {
        const index = parts.findIndex((part) => part.id === operation.partId)
        const current = parts[index]
        if (current === undefined) {
          blockers.push({
            code: 'RIG_PART_NOT_FOUND',
            partId: operation.partId,
            message: `rig part is not in the document: ${operation.partId}`
          })
          break
        }
        const layerIds = operation.layerIds ?? current.layerIds
        if (operation.layerIds !== undefined) {
          const layerBlockers = layerReferenceBlockers(operation.partId, layerIds, knownLayers)
          if (layerBlockers.length > 0) {
            blockers.push(...layerBlockers)
            break
          }
        }
        const parentId = operation.parentId === undefined ? current.parentId : operation.parentId
        if (parentId !== null && !parts.some((part) => part.id === parentId)) {
          blockers.push({
            code: 'RIG_PART_NOT_FOUND',
            partId: operation.partId,
            message: `rig part parent does not exist: ${operation.partId}/${parentId}`
          })
          break
        }
        if (parentId !== null && wouldCreateCycle(parts, operation.partId, parentId)) {
          blockers.push({
            code: 'RIG_INVALID_STATE',
            partId: operation.partId,
            message: `rig part parent cycle: ${operation.partId}`
          })
          break
        }
        const updated: Live2DRigPart = { id: current.id, layerIds: [...layerIds], parentId }
        parts = parts.map((part, position) => (position === index ? updated : part))
        break
      }
      case 'remove_part': {
        if (!parts.some((part) => part.id === operation.partId)) {
          blockers.push({
            code: 'RIG_PART_NOT_FOUND',
            partId: operation.partId,
            message: `rig part is not in the document: ${operation.partId}`
          })
          break
        }
        if (parts.some((part) => part.parentId === operation.partId)) {
          blockers.push({
            code: 'RIG_INVALID_STATE',
            partId: operation.partId,
            message: `rig part is still a parent of other parts: ${operation.partId}`
          })
          break
        }
        parts = parts.filter((part) => part.id !== operation.partId)
        break
      }
      case 'psd2live_workspace': {
        if (!baseState.psd2live || operations.length !== 1 || actor !== 'ai')
          blockers.push(invalidRange('A workspace preview requires one bound project'))
        break
      }
      case 'bind_mesh': {
        if (!baseState.psd2live || !deformers.some((d) => d['target'] === operation.parent))
          blockers.push(invalidRange('bind_mesh requires an existing PSD2Live deformer'))
        break
      }
      case 'translate_axis': {
        validateAxisTranslation(operation, baseState, parameters, blockers)
        break
      }
      case 'set_deformer': {
        replaceDeformer(operation, deformers, blockers)
        break
      }
      case 'set_physics': {
        physics = operation.physics === null ? null : { ...operation.physics }
        break
      }
    }
  }

  const next: Live2DRigDocumentState = {
    ...baseState,
    sourceLayerContentHash,
    needsRebind,
    binderStateAssetId,
    parameters,
    parts,
    deformers,
    physics,
    validation: { passed: true, blockers: [], warnings: [] }
  }
  const validation = validateRigDocument(next, options.layerItems ?? null)
  next.validation = validation
  if (blockers.length === 0 && !validation.passed) {
    blockers.push(...validation.blockers.map(validationBlocker))
  }
  return { state: next, blockers }
}

export function validateRigOperations(
  baseState: Live2DRigDocumentState,
  operations: readonly unknown[],
  options: ApplyRigOperationsOptions = {}
): RigOperationValidation {
  const result = simulate(baseState, operations, options)
  return { valid: result.blockers.length === 0, blockers: result.blockers, warnings: [] }
}

export function applyRigOperations(
  baseState: Live2DRigDocumentState,
  operations: readonly unknown[],
  options: ApplyRigOperationsOptions = {}
): Live2DRigDocumentState {
  const result = simulate(baseState, operations, options)
  if (result.blockers.length > 0) throw new RigOperationError(result.blockers)
  return result.state
}

/** 绑定助手运行只冻结用户意图、目标部件与发起时可见的文档版本；目标部件为空表示整篇绑定文档。 */
export const startLive2DRigAgentRunInputSchema = z
  .object({
    intent: z.string().min(1).max(4000),
    targetPartIds: z.array(z.string().min(1).max(64)).max(256),
    expectedDocumentRowVersion: z.number().int().positive(),
    sessionId: z.string().min(1).max(64).optional(),
    causedByRunId: z.string().min(1).max(64).optional(),
    model: z
      .object({ connectionId: z.string().min(1).max(64), modelId: z.string().min(1).max(128) })
      .strict()
      .optional()
  })
  .strict()

export type StartLive2DRigAgentRunInput = z.infer<typeof startLive2DRigAgentRunInputSchema>

export const LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA = 'live2d-rig-agent-proposal/1'

const proposalAssetIdSchema = z.string().min(1).max(64)

const rigLayerRootCauseSchema = z.union([
  z.literal('layers'),
  z
    .object({
      stage: z.literal('layers'),
      layerIds: z.array(proposalAssetIdSchema).max(256).optional(),
      summary: z.string().min(1).max(1000).optional(),
      region: z.string().min(1).max(200).optional()
    })
    .strict()
])

/** 绑定提案只携带类型化操作与可核对证据；预览资产由宿主收尾阶段重新渲染并登记。 */
export const live2dRigAgentProposalSchema = z
  .object({
    intent: z.string().min(1).max(4000),
    operations: rigOperationsSchema,
    evidence: z
      .object({
        summary: z.string().min(1).max(2000),
        previewAssetIds: z.array(proposalAssetIdSchema).max(16).optional(),
        binderEvidence: z.record(z.string(), z.unknown()).optional(),
        rootCause: rigLayerRootCauseSchema.optional()
      })
      .strict()
  })
  .strict()

export type Live2DRigAgentProposal = z.infer<typeof live2dRigAgentProposalSchema>

export const RIG_VALIDATE_TOOL_ID = 'rig.validate'

export const rigValidateInputSchema = z
  .object({
    documentId: operationEntityIdSchema,
    operations: rigOperationsSchema
  })
  .strict()

export type RigValidateInput = z.infer<typeof rigValidateInputSchema>

export const rigValidateIssueSchema = z
  .object({
    severity: z.enum(['block', 'warning']),
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(500),
    partId: operationEntityIdSchema.optional(),
    parameterId: operationEntityIdSchema.optional(),
    layerId: operationEntityIdSchema.optional()
  })
  .strict()

export type RigValidateIssue = z.infer<typeof rigValidateIssueSchema>

export const rigValidateResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-rig-validation/1'),
    documentId: operationEntityIdSchema,
    ok: z.boolean(),
    issues: z.array(rigValidateIssueSchema).max(64)
  })
  .strict()

export type RigValidateResult = z.infer<typeof rigValidateResultSchema>

function validateAxisTranslation(
  operation: z.infer<typeof translateRigAxisSchema>,
  baseState: Live2DRigDocumentState,
  parameters: Live2DRigParameter[],
  blockers: RigOperationBlocker[]
) {
  const deformers = baseState.deformers
  const axis = parameters.find((item) => item.id === operation.parameterId)
  if (!baseState.psd2live || !deformers.some((item) => item['target'] === operation.target)) {
    blockers.push(invalidRange('translate_axis requires an existing PSD2Live warp target'))
  } else if (
    !axis ||
    operation.value < axis.min ||
    operation.value > axis.max ||
    operation.value === axis.defaultValue ||
    operation.delta.every((value) => value === 0)
  ) {
    blockers.push(
      invalidRange('translate_axis requires a non-default in-range parameter value and nonzero delta')
    )
  }
}

function replaceDeformer(
  operation: z.infer<typeof setRigDeformerOperationSchema>,
  deformers: Live2DRigDocumentState['deformers'],
  blockers: RigOperationBlocker[]
) {
  if (operation.deformerIndex > deformers.length) {
    blockers.push(invalidRange(`rig deformer index is outside the list: ${operation.deformerIndex}`))
    return
  }
  if (operation.deformerIndex === deformers.length && deformers.length >= LIVE2D_RIG_MAX_DEFORMERS) {
    blockers.push(invalidRange(`rig document cannot exceed ${LIVE2D_RIG_MAX_DEFORMERS} deformers`))
    return
  }

  deformers[operation.deformerIndex] = { ...operation.deformer }
}
