import sharp from 'sharp'
import {
  FACIAL_PART_GROUP_IDS,
  hashCanonical,
  type FacialPartBlocker,
  type FacialPartConfirmation,
  type FacialPartGroup,
  type FacialPartGroupId,
  type FacialPartInventory,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'

const ALPHA_OPAQUE = 16

const HOLE_DEFAULT_ALPHA = 0.5

const HOLE_HIDDEN_ALPHA = 0.05

const MAX_HOLE_SAMPLES = 150_000

const PROTECTED_COMPOUND = /眼镜框|眼镜|镜框|镜片|eyeglass(?:es)?|glasses|eyewear|眉毛|刘海/g

const PROTECTED_NAME =
  /眼镜|镜框|镜片|glass(?:es)?|eyewear|眉毛|眉|brow|刘海|前发|bang|头发|后发|发丝|hair|脸部|脸底|面部|脸|face|皮肤|skin|鼻子|鼻|nose|腮红|blush|cheek|耳朵|耳|ear|身体|body|衣服|服装|cloth|arms?|手臂|腿|leg|脖子|neck|下巴|chin/

const EYE_NAME = /眼|瞳|睫|虹膜|瞳孔|eye|iris|pupil|lash|sclera/

const MOUTH_NAME = /嘴|唇|口腔|牙齿|牙|舌|口型|mouth|lip|teeth|tooth|tongue/

const SHARED_EYE_NAME = /眼影|双眼|共用|共享|shared|common|shadow/

const LEFT_NAME = /左|left/

const RIGHT_NAME = /右|right/

const PROTECTED_ROLES: ReadonlySet<string> = new Set([
  'face',
  'hair_front',
  'hair_back',
  'body',
  'clothes',
  'arms',
  'legs'
])

const GROUP_LABELS: Record<FacialPartGroupId, string> = {
  'eyes.left': '左眼',
  'eyes.right': '右眼',
  'eyes.shared': '双眼共用',
  mouth: '嘴部'
}

const EYE_GROUP_IDS: readonly FacialPartGroupId[] = ['eyes.left', 'eyes.right', 'eyes.shared']

export interface FacialPartPixelSource {
  (assetId: string): { bytes: Buffer }
}

export interface AnalyzeFacialPartsInput {
  state: Live2DLayerDocumentState
  openContent: FacialPartPixelSource
  confirmation?: FacialPartConfirmation | null | undefined
}

interface DecodedLayer {
  item: Live2DLayerDocumentItem
  width: number
  height: number
  data: Buffer
  opaqueBBox: [number, number, number, number] | null
}

type LayerKind = 'eye' | 'mouth' | 'protected' | 'unknown' | 'conflict'

interface LayerClassification {
  decoded: DecodedLayer
  kind: LayerKind
  side: 'left' | 'right' | 'shared' | null
  bakedHint: 'eyes' | 'mouth' | null
  clue: string
}

function isStateOnly(item: Live2DLayerDocumentItem): boolean {
  return item.source?.kind === 'layer_state'
}

function isStateOnlyIn(state: Live2DLayerDocumentState, item: Live2DLayerDocumentItem): boolean {
  if (isStateOnly(item)) return true
  return (state.layerStates ?? []).some((layerState) => layerState.showLayerIds.includes(item.id))
}

function baseLayersOf(state: Live2DLayerDocumentState): Live2DLayerDocumentItem[] {
  return state.items.filter((item) => !isStateOnlyIn(state, item))
}

/** 只覆盖基础层结构的指纹，用于判断已保存的部件分组是否仍对应当前图层。 */
export function facialBaseLayersFingerprint(state: Live2DLayerDocumentState): string {
  return hashCanonical({
    canvas: { width: state.width, height: state.height },
    layers: baseLayersOf(state).map((item) => ({
      id: item.id,
      bbox: item.bbox,
      visible: item.visible,
      opacity: item.opacity,
      blendMode: item.blendMode,
      locked: item.locked,
      pixelAssetId: item.pixelAssetId ?? null,
      previewAssetId: item.previewAssetId
    }))
  })
}

async function decodeLayer(
  openContent: FacialPartPixelSource,
  state: Live2DLayerDocumentState,
  item: Live2DLayerDocumentItem
): Promise<DecodedLayer | null> {
  const width = item.bbox[2] - item.bbox[0]
  const height = item.bbox[3] - item.bbox[1]
  if (width <= 0 || height <= 0) return null
  const assetId = item.pixelAssetId ?? item.previewAssetId
  let bytes: Buffer
  try {
    bytes = openContent(assetId).bytes
  } catch {
    return null
  }
  let raw: { data: Buffer; info: { width: number; height: number } }
  try {
    if (item.pixelAssetId !== undefined || state.previewSpace === 'layer') {
      raw = await sharp(bytes, { failOn: 'error' })
        .resize(width, height, { fit: 'fill' })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
    } else {
      const metadata = await sharp(bytes, { failOn: 'error' }).metadata()
      const sourceWidth = metadata.width ?? 0
      const sourceHeight = metadata.height ?? 0
      if (sourceWidth <= 0 || sourceHeight <= 0) return null
      const scaleX = sourceWidth / state.width
      const scaleY = sourceHeight / state.height
      const left = Math.min(sourceWidth - 1, Math.max(0, Math.round(item.bbox[0] * scaleX)))
      const top = Math.min(sourceHeight - 1, Math.max(0, Math.round(item.bbox[1] * scaleY)))
      const cropWidth = Math.min(sourceWidth - left, Math.max(1, Math.round(width * scaleX)))
      const cropHeight = Math.min(sourceHeight - top, Math.max(1, Math.round(height * scaleY)))
      raw = await sharp(bytes, { failOn: 'error' })
        .ensureAlpha()
        .extract({ left, top, width: cropWidth, height: cropHeight })
        .resize(width, height, { fit: 'fill' })
        .raw()
        .toBuffer({ resolveWithObject: true })
    }
  } catch {
    return null
  }
  if (raw.info.width !== width || raw.info.height !== height) return null
  const data = raw.data
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if ((data[(y * width + x) * 4 + 3] ?? 0) < ALPHA_OPAQUE) continue
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  return {
    item,
    width,
    height,
    data,
    opaqueBBox:
      maxX < 0
        ? null
        : [item.bbox[0] + minX, item.bbox[1] + minY, item.bbox[0] + maxX + 1, item.bbox[1] + maxY + 1]
  }
}

function classifyLayer(decoded: DecodedLayer): LayerClassification {
  const name = decoded.item.name
  const lower = name.toLowerCase()
  const role = decoded.item.role
  const protectedName = PROTECTED_NAME.test(lower)
  const protectedRole = PROTECTED_ROLES.has(role)
  const stripped = lower.replace(PROTECTED_COMPOUND, '')
  const eyeHint = EYE_NAME.test(stripped) || role === 'eyes'
  const mouthHint = MOUTH_NAME.test(lower) || role === 'mouth'
  const protectedHint = protectedName || protectedRole
  if (protectedHint && (eyeHint || mouthHint)) {
    return {
      decoded,
      kind: 'conflict',
      side: null,
      bakedHint: eyeHint ? 'eyes' : 'mouth',
      clue: `同时命中保护层与${eyeHint ? '眼部' : '嘴部'}规则`
    }
  }
  if (eyeHint) {
    return {
      decoded,
      kind: 'eye',
      side: null,
      bakedHint: null,
      clue: role === 'eyes' ? '角色为 eyes' : '名称含眼部关键词'
    }
  }
  if (mouthHint) {
    return {
      decoded,
      kind: 'mouth',
      side: null,
      bakedHint: null,
      clue: role === 'mouth' ? '角色为 mouth' : '名称含嘴部关键词'
    }
  }
  if (protectedHint) {
    return { decoded, kind: 'protected', side: null, bakedHint: null, clue: '保护层' }
  }
  return { decoded, kind: 'unknown', side: null, bakedHint: null, clue: '未归属' }
}

function unionBBox(ids: readonly string[], itemById: ReadonlyMap<string, Live2DLayerDocumentItem>) {
  let x0 = Number.POSITIVE_INFINITY
  let y0 = Number.POSITIVE_INFINITY
  let x1 = Number.NEGATIVE_INFINITY
  let y1 = Number.NEGATIVE_INFINITY
  let any = false
  for (const id of ids) {
    const item = itemById.get(id)
    if (item === undefined) continue
    any = true
    x0 = Math.min(x0, item.bbox[0])
    y0 = Math.min(y0, item.bbox[1])
    x1 = Math.max(x1, item.bbox[2])
    y1 = Math.max(y1, item.bbox[3])
  }
  return any ? ([x0, y0, x1, y1] as [number, number, number, number]) : null
}

function bboxIntersects(
  left: readonly [number, number, number, number],
  right: readonly [number, number, number, number]
): boolean {
  return left[0] < right[2] && left[2] > right[0] && left[1] < right[3] && left[3] > right[1]
}

function assignEyeSide(
  classification: LayerClassification,
  centerX: number,
  span: number
): 'left' | 'right' | 'shared' {
  const lower = classification.decoded.item.name.toLowerCase()
  if (SHARED_EYE_NAME.test(lower)) return 'shared'
  if (LEFT_NAME.test(lower)) return 'left'
  if (RIGHT_NAME.test(lower)) return 'right'
  const bbox = classification.decoded.opaqueBBox ?? classification.decoded.item.bbox
  const spansCenter = bbox[0] <= centerX && bbox[2] >= centerX
  const widthShare = span > 0 ? (bbox[2] - bbox[0]) / span : 0
  if (spansCenter && widthShare > 0.6) return 'shared'
  const cx = bbox[0] + (bbox[2] - bbox[0]) / 2
  return cx < centerX ? 'left' : 'right'
}

interface RegionGrid {
  x0: number
  y0: number
  x1: number
  y1: number
  step: number
}

function compositeAlpha(
  layers: readonly DecodedLayer[],
  region: RegionGrid,
  excluded: ReadonlySet<string>
): Float64Array {
  const cols = Math.ceil((region.x1 - region.x0) / region.step)
  const rows = Math.ceil((region.y1 - region.y0) / region.step)
  const out = new Float64Array(cols * rows)
  for (const layer of layers) {
    const item = layer.item
    if (!item.visible || item.opacity <= 0 || isStateOnly(item) || excluded.has(item.id)) continue
    const [bx0, by0, bx1, by1] = item.bbox
    for (let row = 0; row < rows; row += 1) {
      const canvasY = region.y0 + row * region.step
      if (canvasY < by0 || canvasY >= by1) continue
      const localY = canvasY - by0
      if (localY < 0 || localY >= layer.height) continue
      for (let col = 0; col < cols; col += 1) {
        const canvasX = region.x0 + col * region.step
        if (canvasX < bx0 || canvasX >= bx1) continue
        const localX = canvasX - bx0
        if (localX < 0 || localX >= layer.width) continue
        const alpha = layer.data[(localY * layer.width + localX) * 4 + 3] ?? 0
        if (alpha === 0) continue
        const sourceAlpha = (alpha / 255) * item.opacity
        const index = row * cols + col
        out[index] = sourceAlpha + (out[index] ?? 0) * (1 - sourceAlpha)
      }
    }
  }
  return out
}

function coverageHoleCount(
  layers: readonly DecodedLayer[],
  state: Live2DLayerDocumentState,
  replaceIds: readonly string[],
  bbox: readonly [number, number, number, number]
): number {
  const x0 = Math.max(0, Math.min(state.width, bbox[0]))
  const y0 = Math.max(0, Math.min(state.height, bbox[1]))
  const x1 = Math.max(0, Math.min(state.width, bbox[2]))
  const y1 = Math.max(0, Math.min(state.height, bbox[3]))
  if (x1 <= x0 || y1 <= y0) return 0
  const pixels = (x1 - x0) * (y1 - y0)
  const step = Math.max(1, Math.ceil(Math.sqrt(pixels / MAX_HOLE_SAMPLES)))
  const region: RegionGrid = { x0, y0, x1, y1, step }
  const full = compositeAlpha(layers, region, new Set())
  const hidden = compositeAlpha(layers, region, new Set(replaceIds))
  let holes = 0
  for (let index = 0; index < full.length; index += 1) {
    if ((full[index] ?? 0) >= HOLE_DEFAULT_ALPHA && (hidden[index] ?? 0) <= HOLE_HIDDEN_ALPHA) {
      holes += 1
    }
  }
  return holes
}

/** 基础图层归入左眼、右眼、双眼共用、嘴部或保护层，并核对冲突、空洞与未决重叠。 */
export async function analyzeFacialParts(input: AnalyzeFacialPartsInput): Promise<FacialPartInventory> {
  const baseItems = baseLayersOf(input.state)
  const itemById = new Map(baseItems.map((item) => [item.id, item]))
  const decodedLayers: DecodedLayer[] = []
  for (const item of baseItems) {
    const decoded = await decodeLayer(input.openContent, input.state, item)
    if (decoded !== null) decodedLayers.push(decoded)
  }
  const classifications = decodedLayers.map((decoded) => classifyLayer(decoded))
  const eyeClassifications = classifications.filter((entry) => entry.kind === 'eye')
  const eyeUnion = unionBBox(
    eyeClassifications.map((entry) => entry.decoded.item.id),
    itemById
  )
  const eyeCenterX = eyeUnion === null ? input.state.width / 2 : (eyeUnion[0] + eyeUnion[2]) / 2
  const eyeSpan = eyeUnion === null ? 0 : eyeUnion[2] - eyeUnion[0]

  const autoReplace: Record<FacialPartGroupId, string[]> = {
    'eyes.left': [],
    'eyes.right': [],
    'eyes.shared': [],
    mouth: []
  }
  const evidenceByGroup: Record<FacialPartGroupId, string[]> = {
    'eyes.left': [],
    'eyes.right': [],
    'eyes.shared': [],
    mouth: []
  }
  const autoProtected: string[] = []
  const conflictIds: string[] = []
  const conflictHints = new Map<string, 'eyes' | 'mouth'>()
  const unknownLayers: DecodedLayer[] = []
  for (const entry of classifications) {
    const item = entry.decoded.item
    if (entry.kind === 'eye') {
      const side = assignEyeSide(entry, eyeCenterX, eyeSpan)
      entry.side = side
      const groupId: FacialPartGroupId =
        side === 'left' ? 'eyes.left' : side === 'right' ? 'eyes.right' : 'eyes.shared'
      autoReplace[groupId].push(item.id)
      evidenceByGroup[groupId].push(`${item.name}(${item.id}) ${entry.clue}`.slice(0, 200))
      continue
    }
    if (entry.kind === 'mouth') {
      autoReplace.mouth.push(item.id)
      evidenceByGroup.mouth.push(`${item.name}(${item.id}) ${entry.clue}`.slice(0, 200))
      continue
    }
    if (entry.kind === 'protected') {
      autoProtected.push(item.id)
      continue
    }
    if (entry.kind === 'conflict') {
      conflictIds.push(item.id)
      if (entry.bakedHint !== null) conflictHints.set(item.id, entry.bakedHint)
      continue
    }
    if (entry.kind === 'unknown') unknownLayers.push(entry.decoded)
  }
  let replaceByGroup = autoReplace
  let protectedIds = [...autoProtected]
  let unresolvedIds = [...conflictIds]
  const confirmedGroups = new Set<FacialPartGroupId>()
  const blockers: FacialPartBlocker[] = []

  const confirmation = input.confirmation ?? null
  if (confirmation !== null) {
    const baseIds = new Set(baseItems.map((item) => item.id))
    const invalidLayerIds = new Set<string>()
    const requested = new Map<FacialPartGroupId, string[]>()
    const seenAcross = new Set<string>()
    for (const group of confirmation.groups) {
      const ids: string[] = []
      for (const id of group.replaceIds) {
        if (!baseIds.has(id) || ids.includes(id) || seenAcross.has(id)) {
          invalidLayerIds.add(id)
          continue
        }
        ids.push(id)
        seenAcross.add(id)
      }
      requested.set(group.id, ids)
    }
    for (const id of [...(confirmation.protectedIds ?? []), ...(confirmation.unresolvedIds ?? [])]) {
      if (!baseIds.has(id)) invalidLayerIds.add(id)
    }
    if (invalidLayerIds.size > 0) {
      blockers.push({
        code: 'CONFIRMATION_INVALID',
        layerIds: [...invalidLayerIds].slice(0, 256),
        groupIds: confirmation.groups.map((group) => group.id),
        message: '确认的部件分组包含未知或重复的图层，请重新检查'
      })
    } else {
      const nextReplace: Record<FacialPartGroupId, string[]> = { ...autoReplace }
      for (const [groupId, ids] of requested) {
        nextReplace[groupId] = ids
        confirmedGroups.add(groupId)
      }
      replaceByGroup = nextReplace
      const allReplaceIds = new Set(Object.values(replaceByGroup).flat())
      const overlapProtected = (confirmation.protectedIds ?? []).filter((id) => allReplaceIds.has(id))
      if (overlapProtected.length > 0) {
        const groupIds = FACIAL_PART_GROUP_IDS.filter((groupId) =>
          replaceByGroup[groupId].some((id) => overlapProtected.includes(id))
        )
        blockers.push({
          code: 'LAYER_CONFLICT',
          layerIds: overlapProtected,
          groupIds,
          message: '确认的替换图层仍被标记为保护层，请先拆分或修正分组'
        })
      }
      if (confirmation.protectedIds !== undefined) {
        protectedIds = [...new Set(confirmation.protectedIds)].filter((id) => !allReplaceIds.has(id))
      }
      if (confirmation.unresolvedIds !== undefined) {
        unresolvedIds = [...new Set(confirmation.unresolvedIds)].filter((id) => !allReplaceIds.has(id))
      } else {
        unresolvedIds = unresolvedIds.filter((id) => !allReplaceIds.has(id))
      }
    }
  }

  const allReplaceIds = new Set(Object.values(replaceByGroup).flat())
  const groupBboxOf = (groupId: FacialPartGroupId): [number, number, number, number] | null =>
    unionBBox(replaceByGroup[groupId] ?? [], itemById)

  const overlapGroups = new Map<string, Set<FacialPartGroupId>>()
  const markOverlap = (layerId: string, groupId: FacialPartGroupId): void => {
    const existing = overlapGroups.get(layerId) ?? new Set<FacialPartGroupId>()
    existing.add(groupId)
    overlapGroups.set(layerId, existing)
  }

  for (const layer of unknownLayers) {
    const item = layer.item
    if (!item.visible || item.opacity <= 0 || allReplaceIds.has(item.id)) continue
    if (protectedIds.includes(item.id) || unresolvedIds.includes(item.id)) continue
    const touched: FacialPartGroupId[] = []
    const layerBbox = layer.opaqueBBox ?? item.bbox
    for (const groupId of FACIAL_PART_GROUP_IDS) {
      const bbox = groupBboxOf(groupId)
      if (bbox !== null && bboxIntersects(layerBbox, bbox)) touched.push(groupId)
    }
    if (touched.length === 0) continue
    unresolvedIds.push(item.id)
    for (const groupId of touched) markOverlap(item.id, groupId)
    blockers.push({
      code: 'UNRESOLVED_OVERLAP',
      layerIds: [item.id],
      groupIds: touched,
      message: `图层「${item.name}」与目标区域重叠且未归属，请确认分组或拆分`
    })
  }

  for (const layerId of unresolvedIds) {
    if (overlapGroups.has(layerId)) continue
    const item = itemById.get(layerId)
    if (item === undefined) continue
    const hint = conflictHints.get(layerId)
    const touched: FacialPartGroupId[] = []
    const candidates = hint === 'eyes' ? EYE_GROUP_IDS : hint === 'mouth' ? (['mouth'] as const) : null
    if (candidates !== null) {
      for (const groupId of candidates) touched.push(groupId)
    } else {
      for (const groupId of FACIAL_PART_GROUP_IDS) {
        const bbox = groupBboxOf(groupId)
        if (bbox !== null && bboxIntersects(item.bbox, bbox)) touched.push(groupId)
      }
    }
    if (touched.length === 0) continue
    for (const groupId of touched) markOverlap(layerId, groupId)
    blockers.push({
      code: 'LAYER_CONFLICT',
      layerIds: [layerId],
      groupIds: touched,
      message: `图层「${item.name}」同时包含部件与保护区域，需要先拆分`
    })
  }

  const eyeReplaceCount =
    replaceByGroup['eyes.left'].length +
    replaceByGroup['eyes.right'].length +
    replaceByGroup['eyes.shared'].length
  const bakedEyeLayers = [...conflictHints.entries()].filter(([, hint]) => hint === 'eyes').map(([id]) => id)
  const bakedMouthLayers = [...conflictHints.entries()]
    .filter(([, hint]) => hint === 'mouth')
    .map(([id]) => id)
  if (eyeReplaceCount === 0) {
    if (bakedEyeLayers.length > 0) {
      blockers.push({
        code: 'FACE_BAKED',
        layerIds: bakedEyeLayers,
        groupIds: [...EYE_GROUP_IDS],
        message: '眼部与受保护图层合层，底图五官可能已烘焙，请先拆分或补底'
      })
    } else {
      blockers.push({
        code: 'EYES_MISSING',
        layerIds: [],
        groupIds: [...EYE_GROUP_IDS],
        message: '未找到独立的眼部图层，无法生成闭眼状态'
      })
    }
  }
  if (replaceByGroup.mouth.length === 0) {
    if (bakedMouthLayers.length > 0) {
      blockers.push({
        code: 'FACE_BAKED',
        layerIds: bakedMouthLayers,
        groupIds: ['mouth'],
        message: '嘴部与受保护图层合层，底图五官可能已烘焙，请先拆分或补底'
      })
    } else {
      blockers.push({
        code: 'MOUTH_MISSING',
        layerIds: [],
        groupIds: ['mouth'],
        message: '未找到独立的嘴部图层，无法生成张嘴状态'
      })
    }
  }
  if (replaceByGroup['eyes.shared'].length > 0) {
    blockers.push({
      code: 'SHARED_EYE_LAYER',
      layerIds: [...replaceByGroup['eyes.shared']],
      groupIds: ['eyes.left', 'eyes.right'],
      message: '左右眼存在共用图层，单眼闭合前需要先拆分'
    })
  }

  for (const groupId of FACIAL_PART_GROUP_IDS) {
    const replaceIds = replaceByGroup[groupId]
    if (replaceIds.length === 0) continue
    const bbox = groupBboxOf(groupId)
    if (bbox === null) continue
    const holes = coverageHoleCount(decodedLayers, input.state, replaceIds, bbox)
    if (holes > 0) {
      blockers.push({
        code: 'COVERAGE_HOLE',
        layerIds: [...replaceIds],
        groupIds: [groupId],
        message: `隐藏${GROUP_LABELS[groupId]}原图层后会露出透明区域，请先补齐底图`
      })
    }
  }

  const groups: FacialPartGroup[] = FACIAL_PART_GROUP_IDS.map((groupId) => {
    const replaceIds = replaceByGroup[groupId] ?? []
    const bbox = groupBboxOf(groupId)
    const groupProtected = protectedIds.filter((id) => {
      const item = itemById.get(id)
      return bbox !== null && item !== undefined && bboxIntersects(item.bbox, bbox)
    })
    const groupUnresolved = unresolvedIds.filter((id) => {
      const touched = overlapGroups.get(id)
      if (touched !== undefined) return touched.has(groupId)
      if (groupProtected.includes(id)) return true
      const item = itemById.get(id)
      return bbox !== null && item !== undefined && bboxIntersects(item.bbox, bbox)
    })
    const confirmedSource = confirmedGroups.has(groupId) ? 'user' : 'auto'
    return {
      id: groupId,
      replaceIds: [...replaceIds],
      protectedIds: groupProtected,
      unresolvedIds: groupUnresolved,
      evidence: evidenceByGroup[groupId].slice(0, 64),
      confirmedSource,
      fingerprint: hashCanonical({
        id: groupId,
        replaceIds,
        protectedIds: groupProtected,
        unresolvedIds: groupUnresolved,
        confirmedSource
      }),
      bbox
    }
  })

  const baseFingerprint = hashCanonical({
    baseLayers: facialBaseLayersFingerprint(input.state),
    groups: groups.map((group) => group.fingerprint)
  })

  return {
    schemaVersion: 'live2d-facial-parts/1',
    baseFingerprint,
    groups,
    protectedIds: [...new Set(protectedIds)],
    unresolvedIds: [...new Set(unresolvedIds)],
    blockers
  }
}

export function facialPartGroupOf(
  inventory: FacialPartInventory,
  groupId: FacialPartGroupId
): FacialPartGroup {
  const group = inventory.groups.find((candidate) => candidate.id === groupId)
  if (group === undefined) throw new Error(`facial part group is missing: ${groupId}`)
  return group
}
