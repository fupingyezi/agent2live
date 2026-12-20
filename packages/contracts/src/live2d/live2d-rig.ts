import { z } from 'zod'

/** 绑定文档只承载当前可编辑状态；模型构建快照由 ModelBuild 另行冻结。 */
export const LIVE2D_RIG_DOCUMENT_SCHEMA = 'live2d-rig-document/1' as const

/** 数组上限让单份绑定文档的校验与预览保持确定成本。 */
export const LIVE2D_RIG_MAX_PARAMETERS = 256

export const LIVE2D_RIG_MAX_PARTS = 256

export const LIVE2D_RIG_MAX_DEFORMERS = 128

export const LIVE2D_RIG_MAX_VALIDATION_MESSAGES = 512

export const LIVE2D_RIG_VALIDATION_MESSAGE_LENGTH = 200

const rigEntityIdSchema = z.string().min(1).max(64)

const rigHashSchema = z.string().regex(/^[0-9a-f]{64}$/)

const rigValidationMessageSchema = z.string().min(1).max(LIVE2D_RIG_VALIDATION_MESSAGE_LENGTH)

/** 参数范围来自编辑器；min/max/default 三者关系由文档级校验判断，schema 只约束结构。 */
export const live2dRigParameterSchema = z
  .object({
    id: rigEntityIdSchema,
    min: z.number(),
    max: z.number(),
    defaultValue: z.number()
  })
  .strict()

export type Live2DRigParameter = z.infer<typeof live2dRigParameterSchema>

/** 部件引用图层文档的条目 id；parentId 组成绑定树，根部件为 null。 */
export const live2dRigPartSchema = z
  .object({
    id: rigEntityIdSchema,
    layerIds: z.array(rigEntityIdSchema).max(LIVE2D_RIG_MAX_PARAMETERS),
    parentId: rigEntityIdSchema.nullable()
  })
  .strict()

export type Live2DRigPart = z.infer<typeof live2dRigPartSchema>

export const live2dRigValidationSchema = z
  .object({
    passed: z.boolean(),
    blockers: z.array(rigValidationMessageSchema).max(LIVE2D_RIG_MAX_VALIDATION_MESSAGES),
    warnings: z.array(rigValidationMessageSchema).max(LIVE2D_RIG_MAX_VALIDATION_MESSAGES)
  })
  .strict()

export type Live2DRigDocumentValidation = z.infer<typeof live2dRigValidationSchema>

/** 绑定状态只记录所依赖的图层内容 hash；hash 变化后必须重新绑定才能构建。 */
export const live2dRigDocumentStateSchema = z
  .object({
    schema: z.literal(LIVE2D_RIG_DOCUMENT_SCHEMA),
    sourceLayerContentHash: rigHashSchema.nullable(),
    needsRebind: z.boolean(),
    // Only the server can attach a saved project. Its content hash is also the blob key.
    psd2live: z
      .object({ version: z.string().min(1).max(128), sha256: rigHashSchema })
      .strict()
      .optional(),
    binderStateAssetId: z.string().min(1).max(64).nullable(),
    parameters: z.array(live2dRigParameterSchema).max(LIVE2D_RIG_MAX_PARAMETERS),
    parts: z.array(live2dRigPartSchema).max(LIVE2D_RIG_MAX_PARTS),
    deformers: z.array(z.record(z.string(), z.unknown())).max(LIVE2D_RIG_MAX_DEFORMERS),
    physics: z.record(z.string(), z.unknown()).nullable(),
    validation: live2dRigValidationSchema
  })
  .strict()

export type Live2DRigDocumentState = z.infer<typeof live2dRigDocumentStateSchema>

export const RIG_DOCUMENT_ERROR_CODES = ['RIG_REBIND_REQUIRED', 'RIG_LAYER_MISMATCH', 'RIG_INVALID'] as const

export type RigDocumentErrorCode = (typeof RIG_DOCUMENT_ERROR_CODES)[number]

export interface RigDocumentErrorDetails {
  expectedLayerContentHash?: string
  actualLayerContentHash?: string | null
  reason?: string
  blockers?: string[]
}

/** 绑定依赖错误用稳定 code 表达，调用方据此转换为 HTTP 错误或可操作提示。 */
export class RigDocumentError extends Error {
  readonly code: RigDocumentErrorCode

  readonly details: RigDocumentErrorDetails

  constructor(code: RigDocumentErrorCode, message: string, details: RigDocumentErrorDetails = {}) {
    super(message)
    this.name = 'RigDocumentError'
    this.code = code
    this.details = details
  }
}

/** 新绑定文档尚未确认任何图层依赖，必须先绑定当前图层内容才能构建。 */
export function createLive2DRigDocumentState(): Live2DRigDocumentState {
  return {
    schema: LIVE2D_RIG_DOCUMENT_SCHEMA,
    sourceLayerContentHash: null,
    needsRebind: true,
    binderStateAssetId: null,
    parameters: [],
    parts: [],
    deformers: [],
    physics: null,
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 旧绑定文档只保存过依赖字段；未完成绑定时其 source hash 不构成有效绑定，
 * 统一恢复为完整空文档，损坏的显式 schema 则不自动猜测。
 */
export function normalizeLive2DRigDocumentState(
  value: Record<string, unknown> | null | undefined
): Live2DRigDocumentState | null {
  if (!isPlainObject(value)) return null
  if (Object.hasOwn(value, 'schema')) {
    const parsed = live2dRigDocumentStateSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  }
  const needsRebind = typeof value['needsRebind'] === 'boolean' ? value['needsRebind'] : true
  const sourceLayerContentHash =
    needsRebind === false &&
    typeof value['sourceLayerContentHash'] === 'string' &&
    rigHashSchema.safeParse(value['sourceLayerContentHash']).success
      ? value['sourceLayerContentHash']
      : null
  const binderStateAssetId =
    typeof value['binderStateAssetId'] === 'string' &&
    value['binderStateAssetId'].length > 0 &&
    value['binderStateAssetId'].length <= 64
      ? value['binderStateAssetId']
      : null
  return {
    ...createLive2DRigDocumentState(),
    needsRebind,
    sourceLayerContentHash,
    binderStateAssetId
  }
}

function hasValidRange(parameter: Live2DRigParameter): boolean {
  if (
    !Number.isFinite(parameter.min) ||
    !Number.isFinite(parameter.max) ||
    !Number.isFinite(parameter.defaultValue)
  ) {
    return false
  }
  return parameter.min <= parameter.defaultValue && parameter.defaultValue <= parameter.max
}

/**
 * 文档级校验同时供保存与构建读取使用：图层引用只有在提供图层条目时才能核对，
 * 其余结构问题始终从当前状态重新计算，不沿用持久化的旧结论。
 */
export function validateRigDocument(
  state: Live2DRigDocumentState,
  layerItems?: readonly { id: string }[] | null
): Live2DRigDocumentValidation {
  const blockers: string[] = []
  const warnings: string[] = []
  const pushBlocker = (message: string): void => {
    if (blockers.length >= LIVE2D_RIG_MAX_VALIDATION_MESSAGES) return
    blockers.push(message.slice(0, LIVE2D_RIG_VALIDATION_MESSAGE_LENGTH))
  }
  const pushWarning = (message: string): void => {
    if (warnings.length >= LIVE2D_RIG_MAX_VALIDATION_MESSAGES) return
    warnings.push(message.slice(0, LIVE2D_RIG_VALIDATION_MESSAGE_LENGTH))
  }
  const parameterIds = new Set<string>()
  for (const parameter of state.parameters) {
    if (parameterIds.has(parameter.id)) {
      pushBlocker(`duplicate rig parameter id: ${parameter.id}`)
    }
    parameterIds.add(parameter.id)
    if (!hasValidRange(parameter)) {
      pushBlocker(`rig parameter range is invalid: ${parameter.id}`)
    }
  }

  const partsById = new Map<string, Live2DRigPart>()
  for (const part of state.parts) {
    if (partsById.has(part.id)) {
      pushBlocker(`duplicate rig part id: ${part.id}`)
    } else {
      partsById.set(part.id, part)
    }
    if (part.layerIds.length === 0) pushWarning(`rig part has no layers: ${part.id}`)
    const referencedLayers = new Set<string>()
    for (const layerId of part.layerIds) {
      if (referencedLayers.has(layerId)) {
        pushBlocker(`duplicate layer reference in rig part: ${part.id}/${layerId}`)
      }
      referencedLayers.add(layerId)
    }
  }

  if (layerItems) {
    const knownLayers = new Set(layerItems.map((item) => item.id))
    for (const part of state.parts) {
      for (const layerId of part.layerIds) {
        if (!knownLayers.has(layerId)) {
          pushBlocker(`rig part references unknown layer: ${part.id}/${layerId}`)
        }
      }
    }
  }

  for (const part of state.parts) {
    if (part.parentId !== null && !partsById.has(part.parentId)) {
      pushBlocker(`rig part parent does not exist: ${part.id}/${part.parentId}`)
    }
  }

  for (const part of state.parts) {
    const chain = new Set<string>([part.id])
    let parentId = part.parentId
    while (parentId !== null) {
      if (chain.has(parentId)) {
        pushBlocker(`rig part parent cycle: ${part.id}`)
        break
      }
      chain.add(parentId)
      const parent = partsById.get(parentId)
      if (parent === undefined) break
      parentId = parent.parentId
    }
  }

  for (const [index, deformer] of state.deformers.entries()) {
    if (!isPlainObject(deformer)) pushBlocker(`rig deformer is not an object: ${index}`)
  }
  if (state.physics !== null && !isPlainObject(state.physics)) {
    pushBlocker('rig physics must be an object or null')
  }

  return { passed: blockers.length === 0, blockers, warnings }
}

/**
 * 图层变化只让已有绑定失效；从未完成的绑定继续保持未绑定，
 * 不能把当前图层 hash 伪装成旧绑定依赖。
 */
export function markRigRebindRequired(
  state: Live2DRigDocumentState,
  layerContentHash: string
): Live2DRigDocumentState {
  if (!rigHashSchema.safeParse(layerContentHash).success) {
    throw new RigDocumentError('RIG_INVALID', 'layer content hash must be 64 lowercase hex characters', {
      reason: 'invalid_layer_content_hash'
    })
  }
  const next: Live2DRigDocumentState = {
    ...state,
    needsRebind: true,
    sourceLayerContentHash: state.sourceLayerContentHash
  }
  return { ...next, validation: validateRigDocument(next) }
}

/** 绑定写入只改依赖 hash 与重绑标记；验证结果按新状态重算，不携带旧结论。 */
export function markRigBound(
  state: Live2DRigDocumentState,
  layerContentHash: string
): Live2DRigDocumentState {
  if (!rigHashSchema.safeParse(layerContentHash).success) {
    throw new RigDocumentError('RIG_INVALID', 'layer content hash must be 64 lowercase hex characters', {
      reason: 'invalid_layer_content_hash'
    })
  }
  const bound: Live2DRigDocumentState = {
    ...state,
    sourceLayerContentHash: layerContentHash,
    needsRebind: false
  }
  return { ...bound, validation: validateRigDocument(bound) }
}

/** 构建只接受与当前图层内容完全一致且结构有效的绑定。 */
export function assertRigReadyForBuild(state: Live2DRigDocumentState, layerContentHash: string): void {
  if (!rigHashSchema.safeParse(layerContentHash).success) {
    throw new RigDocumentError('RIG_INVALID', 'layer content hash must be 64 lowercase hex characters', {
      reason: 'invalid_layer_content_hash'
    })
  }
  if (state.needsRebind) {
    throw new RigDocumentError(
      'RIG_REBIND_REQUIRED',
      'rig document must be rebound to the current layer content',
      {
        expectedLayerContentHash: layerContentHash,
        actualLayerContentHash: state.sourceLayerContentHash
      }
    )
  }
  if (state.sourceLayerContentHash === null) {
    throw new RigDocumentError('RIG_INVALID', 'rig document has no layer binding', {
      reason: 'missing_layer_binding'
    })
  }
  if (state.sourceLayerContentHash !== layerContentHash) {
    throw new RigDocumentError(
      'RIG_LAYER_MISMATCH',
      'rig document is bound to a different layer content hash',
      {
        expectedLayerContentHash: layerContentHash,
        actualLayerContentHash: state.sourceLayerContentHash
      }
    )
  }
  const validation = validateRigDocument(state)
  if (!validation.passed) {
    throw new RigDocumentError('RIG_INVALID', 'rig document validation failed', {
      reason: 'validation_failed',
      blockers: validation.blockers
    })
  }
}
