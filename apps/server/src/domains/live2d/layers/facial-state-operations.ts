import { randomUUID } from 'node:crypto'
import {
  FACIAL_EXPRESSION_ACTION_CATALOG,
  hashCanonical,
  isKnownFacialActionKey,
  type FacialExpressionActionScope,
  type FacialPartBlocker,
  type FacialPartGroupId,
  type FacialPartInventory,
  type LayerOperation,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerStateResult
} from '@agent2live/contracts'
import { facialPartGroupOf } from './facial-parts'

const EYE_GROUPS: readonly FacialPartGroupId[] = ['eyes.left', 'eyes.right', 'eyes.shared']

export interface FacialStateDerivationBlocker {
  code: string
  message: string
  layerIds?: string[]
  groupIds?: FacialPartGroupId[]
}

export interface DeriveFacialStateOperationsInput {
  state: Live2DLayerDocumentState
  inventory: FacialPartInventory
  actionKey: string
  label: string
  result: Live2DLayerStateResult
  source: 'auto' | 'agent'
  referenceAssetIds?: readonly string[] | undefined
}

export interface FacialStateDerivationSuccess {
  ok: true
  operations: LayerOperation[]
  hideLayerIds: string[]
  showLayerIds: string[]
  normalizedNames: string[]
  derivedOperationsHash: string
  groupFingerprint: string
  groupIds: FacialPartGroupId[]
}

export interface FacialStateDerivationFailure {
  ok: false
  blockers: FacialStateDerivationBlocker[]
}

export type FacialStateDerivation = FacialStateDerivationSuccess | FacialStateDerivationFailure

export function facialActionScope(actionKey: string): FacialExpressionActionScope {
  if (isKnownFacialActionKey(actionKey)) {
    return FACIAL_EXPRESSION_ACTION_CATALOG[actionKey].scope
  }
  return 'unspecified'
}

export function facialScopeGroups(scope: FacialExpressionActionScope): FacialPartGroupId[] {
  if (scope === 'eyes') return [...EYE_GROUPS]
  if (scope === 'eye_left') return ['eyes.left']
  if (scope === 'eye_right') return ['eyes.right']
  if (scope === 'mouth') return ['mouth']
  return []
}

function isStateOnly(item: Live2DLayerDocumentItem): boolean {
  return item.source?.kind === 'layer_state'
}

function blockerTouchesScope(blocker: FacialPartBlocker, groups: readonly FacialPartGroupId[]): boolean {
  return blocker.groupIds.some((groupId) => groups.includes(groupId))
}

function scopeBlockers(
  inventory: FacialPartInventory,
  scope: FacialExpressionActionScope,
  groups: readonly FacialPartGroupId[]
): FacialStateDerivationBlocker[] {
  const blockers: FacialStateDerivationBlocker[] = []
  for (const blocker of inventory.blockers) {
    if (!blockerTouchesScope(blocker, groups)) continue
    if (scope === 'eyes' && blocker.code === 'SHARED_EYE_LAYER') continue
    blockers.push({
      code: blocker.code,
      message: blocker.message,
      ...(blocker.layerIds.length === 0 ? {} : { layerIds: [...blocker.layerIds] }),
      ...(blocker.groupIds.length === 0 ? {} : { groupIds: [...blocker.groupIds] })
    })
  }
  if (scope === 'eye_left' || scope === 'eye_right') {
    const shared = facialPartGroupOf(inventory, 'eyes.shared').replaceIds
    if (shared.length > 0) {
      blockers.push({
        code: 'SHARED_EYE_LAYER',
        message: '左右眼存在共用图层，单眼闭合前需要先拆分',
        layerIds: [...shared],
        groupIds: [scope === 'eye_left' ? 'eyes.left' : 'eyes.right']
      })
    }
    const ownGroup = scope === 'eye_left' ? 'eyes.left' : 'eyes.right'
    if (facialPartGroupOf(inventory, ownGroup).replaceIds.length === 0) {
      blockers.push({
        code: 'EYES_MISSING',
        message:
          scope === 'eye_left'
            ? '未找到左眼独立图层，无法生成单眼闭合'
            : '未找到右眼独立图层，无法生成单眼闭合',
        layerIds: [],
        groupIds: [ownGroup]
      })
    }
  }
  return blockers
}

function partRank(name: string): number {
  const lower = name.toLowerCase()
  if (/口腔|inner|cavity/.test(lower)) return 0
  if (/舌|tongue/.test(lower)) return 1
  if (/牙|teeth|tooth/.test(lower)) return 2
  if (/唇|lip|口线/.test(lower)) return 3
  return 4
}

function eyeSideRank(name: string, bbox: readonly number[], centerX: number): number {
  const lower = name.toLowerCase()
  if (/左|left/.test(lower)) return 0
  if (/右|right/.test(lower)) return 1
  const cx = (bbox[0] ?? 0) + ((bbox[2] ?? 0) - (bbox[0] ?? 0)) / 2
  if (cx < centerX) return 0
  if (cx > centerX) return 1
  return 2
}

function normalizeLayerName(
  actionLabel: string,
  layerName: string,
  scope: FacialExpressionActionScope
): string {
  const trimmed = layerName.trim()
  if (trimmed.startsWith(`${actionLabel}·`) && trimmed.length > actionLabel.length + 1) {
    return trimmed.slice(0, 255)
  }
  let remainder = trimmed
  if (remainder === actionLabel) {
    remainder = ''
  } else if (remainder.startsWith(actionLabel)) {
    remainder = remainder
      .slice(actionLabel.length)
      .replace(/^[·:：\-\s]+/u, '')
      .trim()
  }
  if (remainder.length === 0) remainder = scope === 'mouth' ? '唇线' : '眼线'
  return `${actionLabel}·${remainder}`.slice(0, 255)
}

export function isBackgroundFacialLayer(item: Live2DLayerDocumentItem): boolean {
  if (item.role === 'face' || item.role === 'body') return true
  return /脸部|脸底|脸部底层|face|skin|皮肤|身体|body|底图/u.test(item.name.toLowerCase())
}

/**
 * 宿主按已核验分组补全隐藏集合与绘制位置，模型只提供新层像素与建议 hideLayerIds。
 * 返回的 operations 是候选落库、预览与最终接受共用的唯一操作集合。
 */
export function deriveFacialStateOperations(input: DeriveFacialStateOperationsInput): FacialStateDerivation {
  const scope = facialActionScope(input.actionKey)
  const groups = facialScopeGroups(scope)
  if (groups.length === 0) {
    return {
      ok: false,
      blockers: [{ code: 'UNSUPPORTED_ACTION', message: '该动作范围未明确，不能自动生成图层状态' }]
    }
  }
  if (input.result.kind !== 'add_layer_state') {
    return {
      ok: false,
      blockers: [{ code: 'RESULT_KIND_INVALID', message: '脸部表情动作只能新增图层状态，不能补基础图层' }]
    }
  }
  const blockers = scopeBlockers(input.inventory, scope, groups)
  if (blockers.length > 0) return { ok: false, blockers }

  const stateById = new Map(input.state.items.map((item) => [item.id, item]))
  const replaceIds = new Set<string>()
  for (const groupId of groups) {
    for (const layerId of facialPartGroupOf(input.inventory, groupId).replaceIds) {
      const item = stateById.get(layerId)
      if (item === undefined || isStateOnly(item)) continue
      replaceIds.add(layerId)
    }
  }
  if (replaceIds.size === 0) {
    return {
      ok: false,
      blockers: [
        {
          code: 'PARTS_MISSING',
          message: scope === 'mouth' ? '未找到可替换的嘴部图层' : '未找到可替换的眼部图层'
        }
      ]
    }
  }
  const protectedIds = new Set(input.inventory.protectedIds)
  for (const layerId of input.result.hideLayerIds ?? []) {
    const item = stateById.get(layerId)
    if (item === undefined) {
      return {
        ok: false,
        blockers: [
          { code: 'HIDE_UNKNOWN_LAYER', message: '模型请求隐藏文档中不存在的图层', layerIds: [layerId] }
        ]
      }
    }
    if (isStateOnly(item)) {
      return {
        ok: false,
        blockers: [{ code: 'HIDE_STATE_LAYER', message: '模型请求隐藏状态专用图层', layerIds: [layerId] }]
      }
    }
    if (protectedIds.has(layerId)) {
      return {
        ok: false,
        blockers: [
          { code: 'HIDE_OUT_OF_SCOPE', message: `不能隐藏保护图层：${item.name}`, layerIds: [layerId] }
        ]
      }
    }
    if (!replaceIds.has(layerId)) {
      return {
        ok: false,
        blockers: [
          {
            code: 'HIDE_OUT_OF_SCOPE',
            message: `隐藏范围超出该动作的替换图层：${item.name}`,
            layerIds: [layerId]
          }
        ]
      }
    }
  }

  const rawLayers = input.result.newLayers ?? []
  if (rawLayers.length === 0) {
    return {
      ok: false,
      blockers: [{ code: 'NEW_LAYERS_MISSING', message: '缺少动作所需的新图层像素' }]
    }
  }
  for (const layer of rawLayers) {
    if (layer.bbox[2] <= layer.bbox[0] || layer.bbox[3] <= layer.bbox[1]) {
      return {
        ok: false,
        blockers: [{ code: 'LAYER_BBOX_INVALID', message: '新图层包围盒尺寸无效' }]
      }
    }
  }

  const hideLayerIds = input.state.items.filter((item) => replaceIds.has(item.id)).map((item) => item.id)

  const indexById = new Map(input.state.items.map((item, index) => [item.id, index]))
  let groupTopIndex = -1
  for (const layerId of hideLayerIds) {
    const index = indexById.get(layerId) ?? -1
    if (index > groupTopIndex) groupTopIndex = index
  }
  if (groupTopIndex < 0) {
    return {
      ok: false,
      blockers: [{ code: 'PARTS_MISSING', message: '替换图层不在当前文档中' }]
    }
  }

  let faceBaseIndex = -1
  for (let index = 0; index < groupTopIndex; index += 1) {
    const item = input.state.items[index]
    if (item === undefined || isStateOnly(item)) continue
    if (protectedIds.has(item.id) && isBackgroundFacialLayer(item)) faceBaseIndex = index
  }
  if (faceBaseIndex < 0) {
    for (let index = 0; index < groupTopIndex; index += 1) {
      const item = input.state.items[index]
      if (item === undefined || isStateOnly(item)) continue
      if (item.role === 'face') faceBaseIndex = index
    }
  }
  if (faceBaseIndex < 0) {
    return {
      ok: false,
      blockers: [{ code: 'NO_FACE_BASE', message: '目标图层下方缺少脸部底层，无法安全放置新的表情层' }]
    }
  }

  const protectedGroupIds = new Set<string>()
  for (const groupId of groups) {
    for (const layerId of facialPartGroupOf(input.inventory, groupId).protectedIds) {
      protectedGroupIds.add(layerId)
    }
  }
  for (const layerId of protectedGroupIds) {
    const item = stateById.get(layerId)
    if (item === undefined || isBackgroundFacialLayer(item)) continue
    const index = indexById.get(layerId) ?? -1
    if (index >= 0 && index < groupTopIndex) {
      return {
        ok: false,
        blockers: [
          {
            code: 'NO_SAFE_ORDER',
            message: `遮挡图层「${item.name}」位于目标图层下方，无法安全插入`,
            layerIds: [layerId]
          }
        ]
      }
    }
  }

  let centerX = input.state.width / 2
  if (scope === 'eyes' || scope === 'eye_left' || scope === 'eye_right') {
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    for (const groupId of EYE_GROUPS) {
      for (const layerId of facialPartGroupOf(input.inventory, groupId).replaceIds) {
        const item = stateById.get(layerId)
        if (item === undefined) continue
        minX = Math.min(minX, item.bbox[0])
        maxX = Math.max(maxX, item.bbox[2])
      }
    }
    if (Number.isFinite(minX) && Number.isFinite(maxX)) centerX = (minX + maxX) / 2
  }

  const sortedLayers = rawLayers
    .map((layer, index) => ({ layer, index }))
    .sort((left, right) => {
      if (scope === 'mouth') {
        const rankDiff = partRank(left.layer.name) - partRank(right.layer.name)
        if (rankDiff !== 0) return rankDiff
        return left.index - right.index
      }
      const rankDiff =
        eyeSideRank(left.layer.name, left.layer.bbox, centerX) -
        eyeSideRank(right.layer.name, right.layer.bbox, centerX)
      if (rankDiff !== 0) return rankDiff
      return left.index - right.index
    })
    .map((entry) => entry.layer)

  const operations: LayerOperation[] = []
  const showLayerIds: string[] = []
  const normalizedNames: string[] = []
  let anchorId = input.state.items[groupTopIndex]!.id
  for (const newLayer of sortedLayers) {
    const layerId = `lyr_${randomUUID().replace(/-/g, '')}`
    showLayerIds.push(layerId)
    const name = normalizeLayerName(input.label, newLayer.name, scope)
    normalizedNames.push(name)
    const layer: Live2DLayerDocumentItem = {
      id: layerId,
      name,
      role: newLayer.role,
      bbox: [newLayer.bbox[0], newLayer.bbox[1], newLayer.bbox[2], newLayer.bbox[3]],
      visible: false,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: newLayer.previewAssetId,
      pixelAssetId: newLayer.pixelAssetId,
      locked: false,
      source: {
        kind: 'layer_state',
        ...(input.referenceAssetIds === undefined || input.referenceAssetIds.length === 0
          ? {}
          : { referenceAssetIds: [...new Set(input.referenceAssetIds)].slice(0, 16) })
      }
    }
    operations.push({ type: 'add_layer', layer, afterLayerId: anchorId })
    anchorId = layerId
  }
  operations.push({
    type: 'add_layer_state',
    state: {
      id: input.actionKey,
      label: input.label,
      showLayerIds,
      hideLayerIds,
      source: input.source
    }
  })

  return {
    ok: true,
    operations,
    hideLayerIds,
    showLayerIds,
    normalizedNames,
    derivedOperationsHash: hashCanonical(operations),
    groupFingerprint: input.inventory.baseFingerprint,
    groupIds: groups
  }
}

/** 把派生阻塞项收敛成一条用户可读原因，供任务结果与候选失败说明复用。 */
export function facialBlockerMessage(blockers: readonly FacialStateDerivationBlocker[]): string {
  return blockers
    .map((blocker) => blocker.message)
    .filter((message) => message.length > 0)
    .join('；')
    .slice(0, 500)
}
