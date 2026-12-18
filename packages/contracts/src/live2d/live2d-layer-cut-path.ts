import { z } from 'zod'
import { hashCanonical } from '../system/hash'

/** 用户手画分界线与目标图层交互的固定边界。 */
export const LAYER_CUT_PATH_LIMITS = {
  minPoints: 2,
  maxPoints: 256
} as const

export const LAYER_CUT_PATH_ERROR_CODES = [
  'CUT_PATH_REQUIRED',
  'CUT_PATH_TARGET_MISMATCH',
  'CUT_PATH_INVALID'
] as const

export type LayerCutPathErrorCode = (typeof LAYER_CUT_PATH_ERROR_CODES)[number]

/** 按用户切分线拆分的固定参数：只做像素归属重分配，不做小连通域修正。 */
export const LAYER_PATH_SPLIT_DEFAULTS = {
  featherRadius: 1
} as const

const CUT_PATH_FRAGMENT_MODEL_REF_PREFIX = 'live2d-layer-cut-path@'

const GEOMETRY_EPSILON = 1e-6

const ORIENTATION_EPSILON = 1e-9

export const layerCutPathPointSchema = z.object({ x: z.number().finite(), y: z.number().finite() }).strict()

export type LayerCutPathPoint = z.infer<typeof layerCutPathPointSchema>

/** 用户权威切分线：文档像素坐标；frontPoint 点选前片一侧，目标层由 targetLayerId 限定。 */
export const live2dLayerCutPathSchema = z
  .object({
    targetLayerId: z.string().min(1).max(64),
    points: z
      .array(layerCutPathPointSchema)
      .min(LAYER_CUT_PATH_LIMITS.minPoints)
      .max(LAYER_CUT_PATH_LIMITS.maxPoints),
    frontPoint: layerCutPathPointSchema
  })
  .strict()

export type Live2DLayerCutPath = z.infer<typeof live2dLayerCutPathSchema>

export type LayerCutPathBbox = readonly [number, number, number, number]

export interface PreparedCutPath {
  /** 文档坐标、规范化后的开放点列（相邻重复点已合并）。 */
  points: readonly LayerCutPathPoint[]
  /** 文档坐标下延伸到目标层 bbox 边界后的简单折线。 */
  extended: readonly LayerCutPathPoint[]
  /** frontPoint 所在侧对应的闭合多边形（含末尾隐式闭合边）。 */
  frontPolygon: readonly LayerCutPathPoint[]
  /** 前片侧相对另一侧的另一条闭合多边形边界；与 frontMask 互补。 */
  backPolygon: readonly LayerCutPathPoint[]
  hash: string
}

export type CutPathPreparation = { ok: true; value: PreparedCutPath } | { ok: false; detail: string }

export interface CutPathFrontMaskResult {
  ok: true
  width: number
  height: number
  /** 1 表示该像素中心在 frontPoint 所在一侧；两侧互补。 */
  frontMask: Uint8Array
  cutPathHash: string
}

export type CutPathFrontMask = CutPathFrontMaskResult | { ok: false; detail: string }

export function cutPathFragmentModelRef(input: {
  width: number
  height: number
  slot: 'a' | 'b'
  cutPathHash: string
}): string {
  return `${CUT_PATH_FRAGMENT_MODEL_REF_PREFIX}${String(input.width)}x${String(input.height)}:${input.slot}:${input.cutPathHash}`
}

export function cutPathHashOf(path: Live2DLayerCutPath): string {
  return hashCanonical({
    targetLayerId: path.targetLayerId,
    points: path.points,
    frontPoint: path.frontPoint
  })
}

function samePoint(left: LayerCutPathPoint, right: LayerCutPathPoint): boolean {
  return Math.abs(left.x - right.x) <= GEOMETRY_EPSILON && Math.abs(left.y - right.y) <= GEOMETRY_EPSILON
}

function cross(left: LayerCutPathPoint, middle: LayerCutPathPoint, right: LayerCutPathPoint): number {
  return (middle.x - left.x) * (right.y - left.y) - (middle.y - left.y) * (right.x - left.x)
}

function dot(origin: LayerCutPathPoint, first: LayerCutPathPoint, second: LayerCutPathPoint): number {
  return (first.x - origin.x) * (second.x - origin.x) + (first.y - origin.y) * (second.y - origin.y)
}

function pointOnSegment(point: LayerCutPathPoint, start: LayerCutPathPoint, end: LayerCutPathPoint): boolean {
  const withinBox =
    point.x >= Math.min(start.x, end.x) - GEOMETRY_EPSILON &&
    point.x <= Math.max(start.x, end.x) + GEOMETRY_EPSILON &&
    point.y >= Math.min(start.y, end.y) - GEOMETRY_EPSILON &&
    point.y <= Math.max(start.y, end.y) + GEOMETRY_EPSILON
  if (!withinBox) return false
  return Math.abs(cross(start, end, point)) <= ORIENTATION_EPSILON
}

function segmentsTouch(
  firstStart: LayerCutPathPoint,
  firstEnd: LayerCutPathPoint,
  secondStart: LayerCutPathPoint,
  secondEnd: LayerCutPathPoint
): boolean {
  const firstSideStart = cross(firstStart, firstEnd, secondStart)
  const firstSideEnd = cross(firstStart, firstEnd, secondEnd)
  const secondSideStart = cross(secondStart, secondEnd, firstStart)
  const secondSideEnd = cross(secondStart, secondEnd, firstEnd)
  const firstStraddles =
    (firstSideStart > ORIENTATION_EPSILON && firstSideEnd < -ORIENTATION_EPSILON) ||
    (firstSideStart < -ORIENTATION_EPSILON && firstSideEnd > ORIENTATION_EPSILON)
  const secondStraddles =
    (secondSideStart > ORIENTATION_EPSILON && secondSideEnd < -ORIENTATION_EPSILON) ||
    (secondSideStart < -ORIENTATION_EPSILON && secondSideEnd > ORIENTATION_EPSILON)
  if (firstStraddles && secondStraddles) return true
  if (Math.abs(firstSideStart) <= ORIENTATION_EPSILON && pointOnSegment(secondStart, firstStart, firstEnd)) {
    return true
  }
  if (Math.abs(firstSideEnd) <= ORIENTATION_EPSILON && pointOnSegment(secondEnd, firstStart, firstEnd)) {
    return true
  }
  if (
    Math.abs(secondSideStart) <= ORIENTATION_EPSILON &&
    pointOnSegment(firstStart, secondStart, secondEnd)
  ) {
    return true
  }
  return Math.abs(secondSideEnd) <= ORIENTATION_EPSILON && pointOnSegment(firstEnd, secondStart, secondEnd)
}

function withinBbox(point: LayerCutPathPoint, bbox: LayerCutPathBbox): boolean {
  const [minX, minY, maxX, maxY] = bbox
  return (
    point.x >= minX - GEOMETRY_EPSILON &&
    point.x <= maxX + GEOMETRY_EPSILON &&
    point.y >= minY - GEOMETRY_EPSILON &&
    point.y <= maxY + GEOMETRY_EPSILON
  )
}

function strictlyInsideBbox(point: LayerCutPathPoint, bbox: LayerCutPathBbox): boolean {
  const [minX, minY, maxX, maxY] = bbox
  return (
    point.x > minX + GEOMETRY_EPSILON &&
    point.x < maxX - GEOMETRY_EPSILON &&
    point.y > minY + GEOMETRY_EPSILON &&
    point.y < maxY - GEOMETRY_EPSILON
  )
}

function onBboxBoundary(point: LayerCutPathPoint, bbox: LayerCutPathBbox): boolean {
  const [minX, minY, maxX, maxY] = bbox
  if (!withinBbox(point, bbox)) return false
  return (
    Math.abs(point.x - minX) <= GEOMETRY_EPSILON ||
    Math.abs(point.x - maxX) <= GEOMETRY_EPSILON ||
    Math.abs(point.y - minY) <= GEOMETRY_EPSILON ||
    Math.abs(point.y - maxY) <= GEOMETRY_EPSILON
  )
}

function normalizeCutPathPoints(
  points: readonly LayerCutPathPoint[],
  bbox: LayerCutPathBbox
): LayerCutPathPoint[] | string {
  const [minX, minY, maxX, maxY] = bbox
  if (!(maxX > minX) || !(maxY > minY)) return 'layer bbox must have positive size'
  for (const point of points) {
    if (!withinBbox(point, bbox)) return 'cut path point is outside the target layer bounds'
  }
  const normalized: LayerCutPathPoint[] = []
  for (const point of points) {
    const previous = normalized.at(-1)
    if (previous !== undefined && samePoint(previous, point)) continue
    normalized.push({
      x: Math.min(maxX, Math.max(minX, point.x)),
      y: Math.min(maxY, Math.max(minY, point.y))
    })
  }
  if (normalized.length < LAYER_CUT_PATH_LIMITS.minPoints) {
    return 'cut path needs at least two distinct points'
  }
  if (normalized.length > LAYER_CUT_PATH_LIMITS.maxPoints) {
    return 'cut path has too many points'
  }
  if (samePoint(normalized[0]!, normalized.at(-1)!)) {
    return 'cut path must be an open line, not a closed loop'
  }
  return normalized
}

function segmentFoldBack(
  start: LayerCutPathPoint,
  end: LayerCutPathPoint,
  nextEnd: LayerCutPathPoint
): boolean {
  const collinear = Math.abs(cross(start, end, nextEnd)) <= ORIENTATION_EPSILON
  return collinear && dot(end, start, nextEnd) > ORIENTATION_EPSILON
}

/** 相邻段只允许共享端点；反向折返会在端点之外重叠。 */
function nextSegmentConflict(
  points: readonly LayerCutPathPoint[],
  index: number,
  start: LayerCutPathPoint,
  end: LayerCutPathPoint
): string | null {
  for (let other = index + 1; other < points.length - 1; other += 1) {
    const nextStart = points[other]!
    const nextEnd = points[other + 1]!
    if (other === index + 1) {
      if (segmentFoldBack(start, end, nextEnd)) return 'cut path folds back over itself'
      continue
    }
    if (segmentsTouch(start, end, nextStart, nextEnd)) return 'cut path intersects itself'
  }
  return null
}

function polylineConflict(points: readonly LayerCutPathPoint[], index: number): string | null {
  const start = points[index]!
  const end = points[index + 1]!
  if (samePoint(start, end)) return 'cut path has a zero-length segment'
  return nextSegmentConflict(points, index, start, end)
}

function assertSimplePolyline(points: readonly LayerCutPathPoint[]): string | null {
  for (let index = 0; index < points.length - 1; index += 1) {
    const conflict = polylineConflict(points, index)
    if (conflict !== null) return conflict
  }
  return null
}

function extendRayToBbox(
  point: LayerCutPathPoint,
  awayFrom: LayerCutPathPoint,
  bbox: LayerCutPathBbox
): LayerCutPathPoint | null {
  const rawX = point.x - awayFrom.x
  const rawY = point.y - awayFrom.y
  const length = Math.hypot(rawX, rawY)
  if (length <= GEOMETRY_EPSILON) return null
  const directionX = rawX / length
  const directionY = rawY / length
  const [minX, minY, maxX, maxY] = bbox
  let exit = Number.POSITIVE_INFINITY
  if (directionX > GEOMETRY_EPSILON) exit = Math.min(exit, (maxX - point.x) / directionX)
  else if (directionX < -GEOMETRY_EPSILON) exit = Math.min(exit, (minX - point.x) / directionX)
  if (directionY > GEOMETRY_EPSILON) exit = Math.min(exit, (maxY - point.y) / directionY)
  else if (directionY < -GEOMETRY_EPSILON) exit = Math.min(exit, (minY - point.y) / directionY)
  if (!Number.isFinite(exit)) return null
  const safeExit = Math.max(0, exit)
  const hit = {
    x: Math.min(maxX, Math.max(minX, point.x + directionX * safeExit)),
    y: Math.min(maxY, Math.max(minY, point.y + directionY * safeExit))
  }
  return onBboxBoundary(hit, bbox) ? hit : null
}

function perimeterLength(bbox: LayerCutPathBbox): number {
  const [minX, minY, maxX, maxY] = bbox
  return 2 * (maxX - minX + (maxY - minY))
}

function perimeterPosition(point: LayerCutPathPoint, bbox: LayerCutPathBbox): number {
  const [minX, minY, maxX, maxY] = bbox
  const width = maxX - minX
  const height = maxY - minY
  const perimeter = 2 * (width + height)
  let position: number
  if (Math.abs(point.y - minY) <= GEOMETRY_EPSILON) {
    position = point.x - minX
  } else if (Math.abs(point.x - maxX) <= GEOMETRY_EPSILON) {
    position = width + (point.y - minY)
  } else if (Math.abs(point.y - maxY) <= GEOMETRY_EPSILON) {
    position = width + height + (maxX - point.x)
  } else {
    position = 2 * width + height + (maxY - point.y)
  }
  const wrapped = ((position % perimeter) + perimeter) % perimeter
  return perimeter - wrapped <= GEOMETRY_EPSILON ? 0 : wrapped
}

function pointAtPerimeter(position: number, bbox: LayerCutPathBbox): LayerCutPathPoint {
  const [minX, minY, maxX, maxY] = bbox
  const width = maxX - minX
  const height = maxY - minY
  const perimeter = 2 * (width + height)
  const wrapped = ((position % perimeter) + perimeter) % perimeter
  if (wrapped <= width) return { x: minX + wrapped, y: minY }
  if (wrapped <= width + height) return { x: maxX, y: minY + (wrapped - width) }
  if (wrapped <= 2 * width + height) {
    return { x: maxX - (wrapped - width - height), y: maxY }
  }
  return { x: minX, y: maxY - (wrapped - 2 * width - height) }
}

function positiveMod(value: number, modulus: number): number {
  return ((value % modulus) + modulus) % modulus
}

function boundaryArc(
  from: LayerCutPathPoint,
  to: LayerCutPathPoint,
  bbox: LayerCutPathBbox,
  direction: 1 | -1
): LayerCutPathPoint[] {
  const [minX, minY, maxX, maxY] = bbox
  const width = maxX - minX
  const height = maxY - minY
  const perimeter = perimeterLength(bbox)
  const start = perimeterPosition(from, bbox)
  const end = perimeterPosition(to, bbox)
  const distance = direction === 1 ? positiveMod(end - start, perimeter) : positiveMod(start - end, perimeter)
  const cornerDistances = [0, width, width + height, 2 * width + height]
    .map((corner) =>
      direction === 1 ? positiveMod(corner - start, perimeter) : positiveMod(start - corner, perimeter)
    )
    .filter(
      (cornerDistance) => cornerDistance > GEOMETRY_EPSILON && cornerDistance < distance - GEOMETRY_EPSILON
    )
    .sort((left, right) => left - right)
  const arc: LayerCutPathPoint[] = [{ ...from }]
  for (const cornerDistance of cornerDistances) {
    arc.push(pointAtPerimeter(start + direction * cornerDistance, bbox))
  }
  arc.push({ ...to })
  return arc
}

function pointInPolygon(point: LayerCutPathPoint, polygon: readonly LayerCutPathPoint[]): boolean {
  let inside = false
  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index]!
    const end = polygon[(index + 1) % polygon.length]!
    if (pointOnSegment(point, start, end)) return false
    const crosses =
      start.y > point.y !== end.y > point.y &&
      point.x < ((end.x - start.x) * (point.y - start.y)) / (end.y - start.y) + start.x
    if (crosses) inside = !inside
  }
  return inside
}

function polygonTouchesPoint(point: LayerCutPathPoint, polygon: readonly LayerCutPathPoint[]): boolean {
  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index]!
    const end = polygon[(index + 1) % polygon.length]!
    if (pointOnSegment(point, start, end)) return true
  }
  return false
}

function closedPolygon(
  extended: readonly LayerCutPathPoint[],
  arc: readonly LayerCutPathPoint[]
): LayerCutPathPoint[] {
  return [...extended, ...arc.slice(1, -1)]
}

function extendNormalizedPath(
  normalized: readonly LayerCutPathPoint[],
  bbox: LayerCutPathBbox
):
  | { ok: true; extended: LayerCutPathPoint[]; start: LayerCutPathPoint; end: LayerCutPathPoint }
  | { ok: false; detail: string } {
  const startExtension = extendRayToBbox(normalized[0]!, normalized[1]!, bbox)
  if (startExtension === null) return { ok: false, detail: 'cut path start cannot extend to layer boundary' }
  const endExtension = extendRayToBbox(normalized.at(-1)!, normalized.at(-2)!, bbox)
  if (endExtension === null) return { ok: false, detail: 'cut path end cannot extend to layer boundary' }
  if (samePoint(startExtension, endExtension)) {
    return { ok: false, detail: 'cut path extensions meet at the same boundary point' }
  }
  const extended: LayerCutPathPoint[] = []
  const pushExtended = (point: LayerCutPathPoint): void => {
    const previous = extended.at(-1)
    if (previous !== undefined && samePoint(previous, point)) return
    extended.push(point)
  }
  pushExtended(startExtension)
  for (const point of normalized) pushExtended(point)
  pushExtended(endExtension)
  for (let index = 1; index < extended.length - 1; index += 1) {
    if (!strictlyInsideBbox(extended[index]!, bbox)) {
      return { ok: false, detail: 'cut path touches the layer boundary inside the line' }
    }
  }
  const conflict = assertSimplePolyline(extended)
  if (conflict !== null) return { ok: false, detail: conflict }
  return { ok: true, extended, start: startExtension, end: endExtension }
}

function resolveCutPathPolygons(
  frontPoint: LayerCutPathPoint,
  extended: readonly LayerCutPathPoint[],
  startExtension: LayerCutPathPoint,
  endExtension: LayerCutPathPoint,
  bbox: LayerCutPathBbox
):
  | { ok: true; frontPolygon: LayerCutPathPoint[]; backPolygon: LayerCutPathPoint[] }
  | { ok: false; detail: string } {
  if (!strictlyInsideBbox(frontPoint, bbox)) {
    return { ok: false, detail: 'front point must be strictly inside the target layer bounds' }
  }
  const firstPolygon = closedPolygon(extended, boundaryArc(endExtension, startExtension, bbox, 1))
  const secondPolygon = closedPolygon(extended, boundaryArc(endExtension, startExtension, bbox, -1))
  if (polygonTouchesPoint(frontPoint, firstPolygon) || polygonTouchesPoint(frontPoint, secondPolygon)) {
    return { ok: false, detail: 'front point must not lie on the cut path' }
  }
  const inFirst = pointInPolygon(frontPoint, firstPolygon)
  if (inFirst === pointInPolygon(frontPoint, secondPolygon)) {
    return { ok: false, detail: 'front point does not resolve to one cut side' }
  }
  return {
    ok: true,
    frontPolygon: inFirst ? firstPolygon : secondPolygon,
    backPolygon: inFirst ? secondPolygon : firstPolygon
  }
}

interface CutPathShape {
  normalized: LayerCutPathPoint[]
  extended: LayerCutPathPoint[]
  frontPolygon: LayerCutPathPoint[]
  backPolygon: LayerCutPathPoint[]
}

type CutPathShapeResult = { ok: true; shape: CutPathShape } | { ok: false; detail: string }

function prepareCutPathShape(path: Live2DLayerCutPath, bbox: LayerCutPathBbox): CutPathShapeResult {
  const normalized = normalizeCutPathPoints(path.points, bbox)
  if (typeof normalized === 'string') return { ok: false, detail: normalized }
  const simple = assertSimplePolyline(normalized)
  if (simple !== null) return { ok: false, detail: simple }
  const extension = extendNormalizedPath(normalized, bbox)
  if (!extension.ok) return extension
  const polygons = resolveCutPathPolygons(
    path.frontPoint,
    extension.extended,
    extension.start,
    extension.end,
    bbox
  )
  if (!polygons.ok) return polygons
  return {
    ok: true,
    shape: {
      normalized,
      extended: extension.extended,
      frontPolygon: polygons.frontPolygon,
      backPolygon: polygons.backPolygon
    }
  }
}

/** 校验并规范化用户切分线，把开放端点沿首末段延长到目标层 bbox 边界并确定前片多边形。 */
export function prepareCutPath(path: Live2DLayerCutPath, bbox: LayerCutPathBbox): CutPathPreparation {
  const shape = prepareCutPathShape(path, bbox)
  if (!shape.ok) return shape
  return {
    ok: true,
    value: {
      points: shape.shape.normalized,
      extended: shape.shape.extended,
      frontPolygon: shape.shape.frontPolygon,
      backPolygon: shape.shape.backPolygon,
      hash: cutPathHashOf({ ...path, points: shape.shape.normalized })
    }
  }
}

function fillPolygonMask(
  polygon: readonly LayerCutPathPoint[],
  bbox: LayerCutPathBbox,
  width: number,
  height: number
): Uint8Array {
  const mask = new Uint8Array(width * height)
  const [minX, minY] = bbox
  const crossings: number[] = []
  for (let row = 0; row < height; row += 1) {
    const scanY = minY + row + 0.5
    crossings.length = 0
    for (let index = 0; index < polygon.length; index += 1) {
      const start = polygon[index]!
      const end = polygon[(index + 1) % polygon.length]!
      if (start.y === end.y) continue
      const lower = Math.min(start.y, end.y)
      const upper = Math.max(start.y, end.y)
      if (scanY < lower || scanY >= upper) continue
      crossings.push(start.x + ((scanY - start.y) * (end.x - start.x)) / (end.y - start.y))
    }
    crossings.sort((left, right) => left - right)
    const rowOffset = row * width
    for (let pair = 0; pair + 1 < crossings.length; pair += 2) {
      const from = Math.max(0, Math.ceil((crossings[pair] ?? 0) - minX - 0.5))
      const to = Math.min(width, Math.ceil((crossings[pair + 1] ?? 0) - minX - 0.5))
      for (let column = from; column < to; column += 1) mask[rowOffset + column] = 1
    }
  }
  return mask
}

export interface CutPathFrontMaskGeometryResult {
  ok: true
  width: number
  height: number
  /** 1 表示该像素中心在 frontPoint 所在一侧；两侧互补。 */
  frontMask: Uint8Array
}

export type CutPathFrontMaskGeometry = CutPathFrontMaskGeometryResult | { ok: false; detail: string }

function frontMaskGeometryOf(
  frontPolygon: readonly LayerCutPathPoint[],
  bbox: LayerCutPathBbox
): CutPathFrontMaskGeometry {
  const [minX, minY, maxX, maxY] = bbox
  if (
    !Number.isInteger(minX) ||
    !Number.isInteger(minY) ||
    !Number.isInteger(maxX) ||
    !Number.isInteger(maxY)
  ) {
    return { ok: false, detail: 'layer bbox must use integer coordinates' }
  }
  const width = maxX - minX
  const height = maxY - minY
  return { ok: true, width, height, frontMask: fillPolygonMask(frontPolygon, bbox, width, height) }
}

/** 渲染端使用的前片侧 mask：只做几何计算，不依赖 Node 哈希能力。 */
export function cutPathFrontMaskGeometry(input: {
  path: Live2DLayerCutPath
  bbox: LayerCutPathBbox
}): CutPathFrontMaskGeometry {
  const shape = prepareCutPathShape(input.path, input.bbox)
  if (!shape.ok) return { ok: false, detail: shape.detail }
  return frontMaskGeometryOf(shape.shape.frontPolygon, input.bbox)
}

/** 生成目标层 bbox 尺寸的前片侧 mask：像素中心落在前片多边形内为 1。 */
export function cutPathFrontMask(input: {
  path: Live2DLayerCutPath
  bbox: LayerCutPathBbox
}): CutPathFrontMask {
  const prepared = prepareCutPath(input.path, input.bbox)
  if (!prepared.ok) return { ok: false, detail: prepared.detail }
  const geometry = frontMaskGeometryOf(prepared.value.frontPolygon, input.bbox)
  if (!geometry.ok) return geometry
  return { ...geometry, cutPathHash: prepared.value.hash }
}
