import {
  LAYER_ROLES,
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  REQUIRED_LAYER_ROLES,
  live2dLayerDocumentStateSchema,
  type Live2DLayerDocumentSourceKind,
  type Live2DLayerPreviewSpace,
  type Live2DLayerRole,
  type PsdAssetDto
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { PsdBounds } from './psd-parser'
import { guessLayerRoles } from './psd-limits'

/** 候选构造只消费解析事实与已落库的预览资产引用，不在此处重新解码 PSD。 */
export interface LayerCandidatePsdLayer {
  id: string
  name: string
  visible: boolean
  opacity: number
  blendMode: string
  bounds: PsdBounds
  roleGuesses: readonly string[]
  previewAssetId: string
  pixelAssetId?: string
}

export interface LayerCandidatePsd {
  width: number
  height: number
  /** 图层预览资产的坐标空间；缺省按是否携带原生像素推断。 */
  previewSpace?: Live2DLayerPreviewSpace
  layers: readonly LayerCandidatePsdLayer[]
}

export interface CreateLayerDocumentCandidateInput {
  parsedPsd: LayerCandidatePsd
  sourceKind: Live2DLayerDocumentSourceKind
  sourceAssetId: string
}

const DOCUMENT_ROLES: ReadonlySet<string> = new Set(LAYER_ROLES)

function isDocumentRole(value: string): value is Live2DLayerRole {
  return DOCUMENT_ROLES.has(value)
}

function documentRoleGuesses(guesses: readonly string[]): Live2DLayerRole[] {
  const roles: Live2DLayerRole[] = []
  for (const guess of guesses) {
    if (!isDocumentRole(guess) || guess === 'other' || roles.includes(guess)) continue
    roles.push(guess)
  }
  return roles
}

function hasPathSeparator(name: string): boolean {
  return name.includes('/') || name.includes('\\') || name.includes('\0')
}

/**
 * 图层文档的 items 统一自下而上：索引 0 是最底层，末尾是最顶层。
 * PSD 存储与 ag-psd 的 children 都按自下而上排列，See-through 输出同样自下而上，
 * 因此解析结果原样进入文档，任何再次反转都会把底面与顶面调换。
 * 角色仍按解析顺序的首次猜测分配，重复猜测不会覆盖既有角色，缺失的必需角色转为阻塞项。
 */
export function createLayerDocumentCandidate(
  input: CreateLayerDocumentCandidateInput
): Record<string, unknown> {
  const assigned = new Set<Live2DLayerRole>()
  const blockers: string[] = []
  const warnings: string[] = []
  const duplicateWarned = new Set<Live2DLayerRole>()
  // 预览坐标空间必须显式记录：新解析链路同时产出图层尺寸预览与原生像素，
  // 只有整篇文档尺寸的旧元数据保持 document 空间，不能叠加图层原点。
  const previewSpace: Live2DLayerPreviewSpace =
    input.parsedPsd.previewSpace ??
    (input.parsedPsd.layers.some((layer) => layer.pixelAssetId !== undefined) ? 'layer' : 'document')
  const items = input.parsedPsd.layers.map((layer) => {
    if (hasPathSeparator(layer.name)) {
      blockers.push(`layer name contains a path separator: ${layer.id}`)
    }
    const guesses = documentRoleGuesses(layer.roleGuesses)
    let role: Live2DLayerRole = 'other'
    const available = guesses.find((guess) => !assigned.has(guess))
    if (available !== undefined) {
      role = available
      assigned.add(available)
    } else if (guesses.length > 0) {
      for (const guess of guesses) {
        if (duplicateWarned.has(guess)) continue
        duplicateWarned.add(guess)
        warnings.push(`duplicate layer role candidate ignored: ${guess}`)
      }
    } else {
      warnings.push(`layer has no semantic role: ${layer.id}`)
    }
    return {
      id: layer.id,
      name: layer.name,
      role,
      bbox: [layer.bounds.left, layer.bounds.top, layer.bounds.right, layer.bounds.bottom],
      visible: layer.visible,
      opacity: layer.opacity,
      blendMode: layer.blendMode,
      previewAssetId: layer.previewAssetId,
      ...(layer.pixelAssetId === undefined ? {} : { pixelAssetId: layer.pixelAssetId }),
      locked: false
    }
  })
  for (const required of REQUIRED_LAYER_ROLES) {
    if (!assigned.has(required)) blockers.push(`missing required layer role: ${required}`)
  }
  return {
    schema: LIVE2D_LAYER_DOCUMENT_SCHEMA,
    sourceKind: input.sourceKind,
    width: input.parsedPsd.width,
    height: input.parsedPsd.height,
    bindingReadyPsdAssetId: input.sourceAssetId,
    previewSpace,
    items,
    layerStates: [],
    validation: { passed: blockers.length === 0, blockers, warnings }
  }
}

/** 已入库 PSD 的元数据已经包含预览资产引用，只需补回按名字可重算的角色猜测。 */
export function layerCandidatePsdFromAsset(asset: PsdAssetDto): LayerCandidatePsd {
  const layerSpacePreviews =
    asset.metadata.parserVersion !== undefined ||
    asset.metadata.layers.some((layer) => layer.pixelAssetId !== undefined)
  return {
    width: asset.width,
    height: asset.height,
    previewSpace: layerSpacePreviews ? 'layer' : 'document',
    layers: asset.metadata.layers.map((layer) => {
      if (layer.previewAssetId === undefined) {
        throw new AppError('LIVE2D_PSD_INVALID', {
          reasons: ['PSD layer preview asset is missing']
        })
      }
      return {
        id: layer.id,
        name: layer.name,
        visible: layer.visible,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        bounds: {
          left: layer.left,
          top: layer.top,
          right: layer.right,
          bottom: layer.bottom
        },
        roleGuesses: guessLayerRoles(layer.name),
        previewAssetId: layer.previewAssetId,
        ...(layer.pixelAssetId === undefined ? {} : { pixelAssetId: layer.pixelAssetId })
      }
    })
  }
}

/** 当前图层文档引用的预览资产；状态不是图层文档时返回空集合。 */
export function layerDocumentPreviewAssetIds(state: Record<string, unknown>): string[] {
  const parsed = live2dLayerDocumentStateSchema.safeParse(state)
  if (!parsed.success) return []
  return [...new Set(parsed.data.items.map((item) => item.previewAssetId))]
}
