import { z } from 'zod'
import {
  LIVE2D_LAYER_STATE_SOURCES,
  PSD_IMPORT_MAX_LAYERS,
  REQUIRED_LAYER_ROLES,
  live2dLayerDocumentItemSchema,
  live2dLayerStateInputSchema,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerStateDefinition
} from './live2d-layers'

/** 单次提交的图层操作数量上限，限制一次撤销单元包含的改动量。 */
export const LAYER_OPERATION_BATCH_LIMIT = 100

export const LAYER_OPERATION_ACTORS = ['user', 'ai'] as const

export type LayerOperationActor = (typeof LAYER_OPERATION_ACTORS)[number]

export const LAYER_OPERATION_BLOCKER_CODES = [
  'LAYER_NOT_FOUND',
  'LAYER_LOCKED',
  'LAYER_DUPLICATE_ID',
  'INVALID_INDEX',
  'ASSET_INVALID',
  'OPERATION_UNKNOWN',
  'LAYER_STATE_INVALID'
] as const

export type LayerOperationBlockerCode = (typeof LAYER_OPERATION_BLOCKER_CODES)[number]

const operationLayerIdSchema = z.string().min(1).max(64)

const operationAssetIdSchema = z.string().min(1).max(64)

const operationNameSchema = z.string().min(1).max(255)

export const renameLayerOperationSchema = z
  .object({
    type: z.literal('rename_layer'),
    layerId: operationLayerIdSchema,
    name: operationNameSchema
  })
  .strict()

export const setVisibilityOperationSchema = z
  .object({
    type: z.literal('set_visibility'),
    layerId: operationLayerIdSchema,
    visible: z.boolean()
  })
  .strict()

export const setLockedOperationSchema = z
  .object({
    type: z.literal('set_locked'),
    layerId: operationLayerIdSchema,
    locked: z.boolean()
  })
  .strict()

export const setOpacityOperationSchema = z
  .object({
    type: z.literal('set_opacity'),
    layerId: operationLayerIdSchema,
    opacity: z.number().min(0).max(1)
  })
  .strict()

export const reorderLayerOperationSchema = z
  .object({
    type: z.literal('reorder_layer'),
    layerId: operationLayerIdSchema,
    toIndex: z.number().int().min(0)
  })
  .strict()

export const removeLayerOperationSchema = z
  .object({
    type: z.literal('remove_layer'),
    layerId: operationLayerIdSchema
  })
  .strict()

/** 新增图层直接携带完整图层条目；id、角色、包围盒与混合模式在此一次校验。 */
export const addLayerOperationSchema = z
  .object({
    type: z.literal('add_layer'),
    layer: live2dLayerDocumentItemSchema,
    /** 指定插入位置时放在该基础层之后；缺省追加到顶层。 */
    afterLayerId: operationLayerIdSchema.optional()
  })
  .strict()

/** 新增图层状态只声明显隐关系；来源与 editRunId 由宿主接受候选时补全。 */
export const addLayerStateOperationSchema = z
  .object({
    type: z.literal('add_layer_state'),
    state: live2dLayerStateInputSchema
      .extend({
        source: z.enum(LIVE2D_LAYER_STATE_SOURCES).optional(),
        editRunId: operationLayerIdSchema.optional()
      })
      .strict()
  })
  .strict()

/**
 * 像素替换声明资产尺寸，使纯函数也能核对资产与图层包围盒是否兼容。
 * 可选的预览资产让图层缩略图与像素同步替换；缺省时保留原预览。
 */
export const replaceLayerPixelsOperationSchema = z
  .object({
    type: z.literal('replace_layer_pixels'),
    layerId: operationLayerIdSchema,
    assetId: operationAssetIdSchema,
    previewAssetId: operationAssetIdSchema.optional(),
    width: z.number().int().positive(),
    height: z.number().int().positive()
  })
  .strict()

/** 选区结果是原图层尺寸的 mask 资产；null 表示清除当前选区。 */
export const setSelectionResultOperationSchema = z
  .object({
    type: z.literal('set_selection_result'),
    layerId: operationLayerIdSchema,
    maskAssetId: operationAssetIdSchema.nullable()
  })
  .strict()

export const layerOperationSchema = z.discriminatedUnion('type', [
  renameLayerOperationSchema,
  setVisibilityOperationSchema,
  setLockedOperationSchema,
  setOpacityOperationSchema,
  reorderLayerOperationSchema,
  removeLayerOperationSchema,
  addLayerOperationSchema,
  addLayerStateOperationSchema,
  replaceLayerPixelsOperationSchema,
  setSelectionResultOperationSchema
])

export const layerOperationsSchema = z.array(layerOperationSchema).min(1).max(LAYER_OPERATION_BATCH_LIMIT)

export type RenameLayerOperation = z.infer<typeof renameLayerOperationSchema>
export type SetVisibilityOperation = z.infer<typeof setVisibilityOperationSchema>
export type SetLockedOperation = z.infer<typeof setLockedOperationSchema>
export type SetOpacityOperation = z.infer<typeof setOpacityOperationSchema>
export type ReorderLayerOperation = z.infer<typeof reorderLayerOperationSchema>
export type RemoveLayerOperation = z.infer<typeof removeLayerOperationSchema>
export type AddLayerOperation = z.infer<typeof addLayerOperationSchema>
export type AddLayerStateOperation = z.infer<typeof addLayerStateOperationSchema>
export type ReplaceLayerPixelsOperation = z.infer<typeof replaceLayerPixelsOperationSchema>
export type SetSelectionResultOperation = z.infer<typeof setSelectionResultOperationSchema>

export type LayerOperation = z.infer<typeof layerOperationSchema>

export type LayerOperations = z.infer<typeof layerOperationsSchema>

export interface LayerOperationBlocker {
  code: LayerOperationBlockerCode
  layerId?: string
  message: string
}

export interface LayerOperationValidation {
  valid: boolean
  blockers: LayerOperationBlocker[]
  warnings: string[]
}

export interface ApplyLayerOperationsOptions {
  actor?: LayerOperationActor
}

/** 批量操作被拒绝时携带全部阻塞项，调用方无需重新校验即可展示原因。 */
export class LayerOperationError extends Error {
  readonly blockers: LayerOperationBlocker[]

  constructor(blockers: LayerOperationBlocker[]) {
    super(blockers[0]?.message ?? 'layer operation rejected')
    this.name = 'LayerOperationError'
    this.blockers = blockers
  }
}

interface SimulationResult {
  state: Live2DLayerDocumentState
  blockers: LayerOperationBlocker[]
}

function hasPathSeparator(name: string): boolean {
  return name.includes('/') || name.includes('\\') || name.includes('\0')
}

/** 图层文档的校验结果由条目事实重新计算，避免沿用编辑前的旧结论。 */
function validationForItems(
  items: readonly Live2DLayerDocumentItem[],
  layerStates?: readonly Live2DLayerStateDefinition[]
): Live2DLayerDocumentState['validation'] {
  const blockers: string[] = []
  const warnings: string[] = []
  const stateLayerIds = new Set((layerStates ?? []).flatMap((state) => state.showLayerIds))
  const baseItems = items.filter((item) => item.source?.kind !== 'layer_state' && !stateLayerIds.has(item.id))
  const roles = new Set(baseItems.map((item) => item.role))
  for (const role of REQUIRED_LAYER_ROLES) {
    if (!roles.has(role)) blockers.push(`missing required layer role: ${role}`)
  }
  for (const item of items) {
    if (hasPathSeparator(item.name)) {
      blockers.push(`layer name contains a path separator: ${item.id}`)
    }
    if (item.role === 'other' && !stateLayerIds.has(item.id) && item.source?.kind !== 'layer_state') {
      warnings.push(`layer has no semantic role: ${item.id}`)
    }
  }
  return { passed: blockers.length === 0, blockers, warnings }
}

function parseFailureBlocker(error: z.ZodError): LayerOperationBlocker {
  const malformedAsset = error.issues.some((issue) =>
    issue.path.some((segment) => typeof segment === 'string' && segment.toLowerCase().endsWith('assetid'))
  )
  if (malformedAsset) {
    return { code: 'ASSET_INVALID', message: 'layer operation asset reference is malformed' }
  }
  return { code: 'OPERATION_UNKNOWN', message: 'layer operation is not recognized' }
}

function layerNotFound(layerId: string): LayerOperationBlocker {
  return { code: 'LAYER_NOT_FOUND', layerId, message: `layer is not in the document: ${layerId}` }
}

function layerLocked(layerId: string): LayerOperationBlocker {
  return { code: 'LAYER_LOCKED', layerId, message: `layer is locked: ${layerId}` }
}

function lastLayerBlocker(layerId: string): LayerOperationBlocker {
  return {
    code: 'INVALID_INDEX',
    layerId,
    message: 'layer document must keep at least one layer'
  }
}

/** 删除图层时同步清理状态定义里的引用；只显示该层的状态随图层一起消失。 */
function pruneLayerStateReferences(
  layerStates: Live2DLayerStateDefinition[] | undefined,
  layerId: string
): Live2DLayerStateDefinition[] | undefined {
  if (layerStates === undefined) return undefined
  const pruned = layerStates.flatMap((state) => {
    if (!state.showLayerIds.includes(layerId) && !state.hideLayerIds.includes(layerId)) return [state]
    const showLayerIds = state.showLayerIds.filter((id) => id !== layerId)
    if (showLayerIds.length === 0) return []
    return [{ ...state, showLayerIds, hideLayerIds: state.hideLayerIds.filter((id) => id !== layerId) }]
  })
  return pruned.length === 0 ? undefined : pruned
}

function simulate(
  baseState: Live2DLayerDocumentState,
  operations: readonly unknown[],
  options: ApplyLayerOperationsOptions
): SimulationResult {
  const actor = options.actor ?? 'user'
  let items: Live2DLayerDocumentItem[] = [...baseState.items]
  let layerStates: Live2DLayerStateDefinition[] | undefined =
    baseState.layerStates === undefined ? undefined : [...baseState.layerStates]
  const blockers: LayerOperationBlocker[] = []

  for (const raw of operations) {
    const parsed = layerOperationSchema.safeParse(raw)
    if (!parsed.success) {
      blockers.push(parseFailureBlocker(parsed.error))
      continue
    }
    const operation = parsed.data
    if (operation.type === 'add_layer') {
      if (items.some((item) => item.id === operation.layer.id)) {
        blockers.push({
          code: 'LAYER_DUPLICATE_ID',
          layerId: operation.layer.id,
          message: `layer id already exists: ${operation.layer.id}`
        })
      } else if (items.length >= PSD_IMPORT_MAX_LAYERS) {
        blockers.push({
          code: 'INVALID_INDEX',
          message: `layer document cannot exceed ${PSD_IMPORT_MAX_LAYERS} layers`
        })
      } else if (operation.afterLayerId !== undefined) {
        const afterIndex = items.findIndex((item) => item.id === operation.afterLayerId)
        if (afterIndex === -1) {
          blockers.push(layerNotFound(operation.afterLayerId))
        } else {
          items.splice(afterIndex + 1, 0, operation.layer)
        }
      } else {
        items.push(operation.layer)
      }
      continue
    }
    if (operation.type === 'add_layer_state') {
      const state = operation.state
      const currentStates = layerStates ?? []
      if (currentStates.some((candidate) => candidate.id === state.id)) {
        blockers.push({
          code: 'LAYER_STATE_INVALID',
          layerId: state.id,
          message: `layer state id already exists: ${state.id}`
        })
        continue
      }
      const known = new Set(items.map((item) => item.id))
      const hidden = new Set(state.hideLayerIds)
      const missing = [...state.showLayerIds, ...state.hideLayerIds].filter((layerId) => !known.has(layerId))
      if (missing.length > 0) {
        blockers.push({
          code: 'LAYER_STATE_INVALID',
          layerId: state.id,
          message: `layer state references missing layers: ${missing.join(', ')}`
        })
        continue
      }
      const stateOnlyHidden = state.hideLayerIds.filter(
        (layerId) => items.find((item) => item.id === layerId)?.source?.kind === 'layer_state'
      )
      if (stateOnlyHidden.length > 0) {
        blockers.push({
          code: 'LAYER_STATE_INVALID',
          layerId: state.id,
          message: `layer state cannot hide state-only layers: ${stateOnlyHidden.join(', ')}`
        })
        continue
      }
      const overlap = state.showLayerIds.filter((layerId) => hidden.has(layerId))
      if (overlap.length > 0) {
        blockers.push({
          code: 'LAYER_STATE_INVALID',
          layerId: state.id,
          message: `layer state shows and hides the same layers: ${overlap.join(', ')}`
        })
        continue
      }
      layerStates = [
        ...currentStates,
        {
          id: state.id,
          label: state.label,
          showLayerIds: state.showLayerIds,
          hideLayerIds: state.hideLayerIds,
          source: state.source ?? 'manual',
          editRunId: state.editRunId ?? 'pending'
        }
      ]
      continue
    }

    const index = items.findIndex((item) => item.id === operation.layerId)
    const current = items[index]
    if (current === undefined) {
      blockers.push(layerNotFound(operation.layerId))
      continue
    }
    if (actor === 'ai' && current.locked) {
      blockers.push(layerLocked(operation.layerId))
      continue
    }

    switch (operation.type) {
      case 'rename_layer':
        items[index] = { ...current, name: operation.name }
        break
      case 'set_visibility':
        items[index] = { ...current, visible: operation.visible }
        break
      case 'set_locked':
        items[index] = { ...current, locked: operation.locked }
        break
      case 'set_opacity':
        items[index] = { ...current, opacity: operation.opacity }
        break
      case 'reorder_layer': {
        if (operation.toIndex >= items.length) {
          blockers.push({
            code: 'INVALID_INDEX',
            layerId: operation.layerId,
            message: `reorder target is outside the layer list: ${operation.toIndex}`
          })
          break
        }
        const reordered = items.filter((_, position) => position !== index)
        reordered.splice(operation.toIndex, 0, current)
        items = reordered
        break
      }
      case 'remove_layer': {
        if (items.length === 1) {
          blockers.push(lastLayerBlocker(operation.layerId))
          break
        }
        items = items.filter((_, position) => position !== index)
        layerStates = pruneLayerStateReferences(layerStates, operation.layerId)
        break
      }
      case 'replace_layer_pixels': {
        const width = current.bbox[2] - current.bbox[0]
        const height = current.bbox[3] - current.bbox[1]
        if (operation.width !== width || operation.height !== height) {
          blockers.push({
            code: 'ASSET_INVALID',
            layerId: operation.layerId,
            message: `pixel asset size ${operation.width}x${operation.height} does not match layer size ${width}x${height}`
          })
          break
        }
        items[index] = {
          ...current,
          pixelAssetId: operation.assetId,
          ...(operation.previewAssetId === undefined ? {} : { previewAssetId: operation.previewAssetId })
        }
        break
      }
      case 'set_selection_result':
        items[index] = { ...current, selectionMaskAssetId: operation.maskAssetId }
        break
    }
  }

  return {
    state: {
      ...baseState,
      items,
      ...(layerStates === undefined ? { layerStates: undefined } : { layerStates }),
      validation: validationForItems(items, layerStates)
    },
    blockers
  }
}

export function validateLayerOperations(
  baseState: Live2DLayerDocumentState,
  operations: readonly unknown[],
  options: ApplyLayerOperationsOptions = {}
): LayerOperationValidation {
  const result = simulate(baseState, operations, options)
  return { valid: result.blockers.length === 0, blockers: result.blockers, warnings: [] }
}

export function applyLayerOperations(
  baseState: Live2DLayerDocumentState,
  operations: readonly unknown[],
  options: ApplyLayerOperationsOptions = {}
): Live2DLayerDocumentState {
  const result = simulate(baseState, operations, options)
  if (result.blockers.length > 0) throw new LayerOperationError(result.blockers)
  return result.state
}
