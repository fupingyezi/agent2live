import sharp from 'sharp'
import {
  SUITABILITY_CHECK_IDS,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus,
  type TargetRequirements
} from '@agent2live/contracts'
import type { ScriptAuditResult as ToolScriptAuditResult } from '../../agent/tools/live2d-preparation'

/** 脚本审计版本与工具输出 schema 的字面量一致，报告消费方按它识别审计实现。 */
export const SCRIPT_AUDIT_VERSION = 'live2d-script-audit/1'

/** 全部阈值集中冻结：同样的字节与目标永远得到同样的结论，不受时间或环境影响。 */
export const SCRIPT_AUDIT_THRESHOLDS = Object.freeze({
  alphaThreshold: 8,
  maxAnalysisEdge: 1024,
  borderBandRatio: 0.05,
  minComponentAreaRatio: 0.005,
  backgroundDistanceBlocker: 12,
  backgroundDistanceWarning: 30,
  chromaKeyDistance: 12,
  colorQuantizeShift: 3,
  colorShareWarning: 0.98,
  canvasEdgeTolerance: 1,
  canvasBoundsBlockerCoverage: 0.5,
  resolutionPassMin: 1024,
  resolutionWarningMin: 512
})

interface ComponentBox {
  left: number
  top: number
  right: number
  bottom: number
  area: number
}

interface PixelAnalysis {
  originalWidth: number
  originalHeight: number
  width: number
  height: number
  mask: Uint8Array
  foregroundPixels: number
  bbox: ComponentBox | null
  components: ComponentBox[]
  borderRgb: [number, number, number]
  borderAlpha: number
  foregroundRgb: [number, number, number]
  colorShare: number
}

/** 审计结果在工具输出之外保留分析分辨率的掩码与原始坐标 bbox，供宿主复核。 */
export interface ScriptAuditResult {
  schemaVersion: typeof SCRIPT_AUDIT_VERSION
  width: number
  height: number
  checks: SuitabilityCheck[]
  foreground: {
    bbox: [number, number, number, number]
    coverage: number
  }
  metrics: Record<string, number>
  foregroundMask: Uint8Array
  foregroundMaskWidth: number
  foregroundMaskHeight: number
}

/** 直方图按计数取中位：像素值只有 256 档，排序数组在大图上会带来不必要的分配。 */
function medianOf(histogram: Int32Array, total: number): number {
  if (total === 0) return 0
  const target = Math.floor((total + 1) / 2)
  let seen = 0
  for (let value = 0; value < histogram.length; value += 1) {
    seen += histogram[value] ?? 0
    if (seen >= target) return value
  }
  return histogram.length - 1
}

function colorDistance(
  left: readonly [number, number, number],
  right: readonly [number, number, number]
): number {
  const dr = left[0] - right[0]
  const dg = left[1] - right[1]
  const db = left[2] - right[2]
  return Math.sqrt(dr * dr + dg * dg + db * db)
}

/** 四邻域连通域只保留达到最小面积的块，抗锯齿碎片不参与主体计数。 */
function connectedComponents(
  mask: Uint8Array,
  width: number,
  height: number,
  minArea: number
): ComponentBox[] {
  const visited = new Uint8Array(mask.length)
  const stack = new Int32Array(mask.length)
  const components: ComponentBox[] = []
  for (let start = 0; start < mask.length; start += 1) {
    if (mask[start] !== 1 || visited[start] === 1) continue
    let cursor = 0
    stack[cursor] = start
    cursor += 1
    visited[start] = 1
    let area = 0
    let left = width
    let top = height
    let right = -1
    let bottom = -1
    while (cursor > 0) {
      cursor -= 1
      const pixel = stack[cursor] ?? 0
      const x = pixel % width
      const y = (pixel - x) / width
      area += 1
      if (x < left) left = x
      if (y < top) top = y
      if (x > right) right = x
      if (y > bottom) bottom = y
      if (x > 0) {
        const next = pixel - 1
        if (mask[next] === 1 && visited[next] === 0) {
          visited[next] = 1
          stack[cursor] = next
          cursor += 1
        }
      }
      if (x < width - 1) {
        const next = pixel + 1
        if (mask[next] === 1 && visited[next] === 0) {
          visited[next] = 1
          stack[cursor] = next
          cursor += 1
        }
      }
      if (y > 0) {
        const next = pixel - width
        if (mask[next] === 1 && visited[next] === 0) {
          visited[next] = 1
          stack[cursor] = next
          cursor += 1
        }
      }
      if (y < height - 1) {
        const next = pixel + width
        if (mask[next] === 1 && visited[next] === 0) {
          visited[next] = 1
          stack[cursor] = next
          cursor += 1
        }
      }
    }
    if (area >= minArea) components.push({ left, top, right, bottom, area })
  }
  return components
}

/** 区间重叠即同一行或同一列；合并后的段数就是前景占用的行数或列数。 */
function bandCount(boxes: readonly ComponentBox[], axis: 'row' | 'column'): number {
  const intervals = boxes
    .map((box) => (axis === 'row' ? [box.top, box.bottom] : [box.left, box.right]))
    .sort((left, right) => left[0]! - right[0]! || left[1]! - right[1]!)
  let count = 0
  let end = Number.NEGATIVE_INFINITY
  for (const [start, finish] of intervals) {
    if (start! > end) {
      count += 1
      end = finish!
    } else if (finish! > end) {
      end = finish!
    }
  }
  return count
}

/** 前景 bbox 内部若有一整行或一整列没有前景像素，排版就被空白条带切开。 */
function hasSeparator(mask: Uint8Array, width: number, box: ComponentBox): boolean {
  if (box.right - box.left < 2 || box.bottom - box.top < 2) return false
  for (let y = box.top + 1; y < box.bottom; y += 1) {
    let found = false
    for (let x = box.left; x <= box.right; x += 1) {
      if (mask[y * width + x] === 1) {
        found = true
        break
      }
    }
    if (!found) return true
  }
  for (let x = box.left + 1; x < box.right; x += 1) {
    let found = false
    for (let y = box.top; y <= box.bottom; y += 1) {
      if (mask[y * width + x] === 1) {
        found = true
        break
      }
    }
    if (!found) return true
  }
  return false
}

/**
 * 长边超过上限时等比缩小后再统计，保证大图上的检查成本有界；
 * 边界、颜色和连通域统计都在分析分辨率上完成，bbox 再换算回原始像素。
 * 原始尺寸取自动旋转后的显示尺寸，与后续 rotate 后的像素坐标系保持一致。
 * 边框不透明时以前景与背景色的距离代替 alpha 作为前景判据，避免整幅画布都被当成主体。
 */
async function analyzePixels(assetBytes: Buffer): Promise<PixelAnalysis> {
  const metadata = await sharp(assetBytes, { failOn: 'error' }).metadata()
  const originalWidth = metadata.autoOrient?.width ?? metadata.width ?? 0
  const originalHeight = metadata.autoOrient?.height ?? metadata.height ?? 0
  if (originalWidth < 1 || originalHeight < 1) {
    throw new Error('script audit requires an image with positive dimensions')
  }
  const longEdge = Math.max(originalWidth, originalHeight)
  const scale =
    longEdge > SCRIPT_AUDIT_THRESHOLDS.maxAnalysisEdge
      ? SCRIPT_AUDIT_THRESHOLDS.maxAnalysisEdge / longEdge
      : 1
  const width = Math.max(1, Math.round(originalWidth * scale))
  const height = Math.max(1, Math.round(originalHeight * scale))
  const { data, info } = await sharp(assetBytes, { failOn: 'error' })
    .rotate()
    .ensureAlpha()
    .resize(width, height, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  if (info.channels !== 4 || info.width !== width || info.height !== height) {
    throw new Error('script audit requires RGBA pixels at the analysis size')
  }
  const bandX = Math.max(1, Math.round(width * SCRIPT_AUDIT_THRESHOLDS.borderBandRatio))
  const bandY = Math.max(1, Math.round(height * SCRIPT_AUDIT_THRESHOLDS.borderBandRatio))
  const borderRed = new Int32Array(256)
  const borderGreen = new Int32Array(256)
  const borderBlue = new Int32Array(256)
  const borderAlpha = new Int32Array(256)
  let borderCount = 0
  for (let y = 0; y < height; y += 1) {
    const borderRow = y < bandY || y >= height - bandY
    for (let x = 0; x < width; x += 1) {
      if (!borderRow && x >= bandX && x < width - bandX) continue
      const offset = (y * width + x) * 4
      const red = data[offset] ?? 0
      const green = data[offset + 1] ?? 0
      const blue = data[offset + 2] ?? 0
      const alpha = data[offset + 3] ?? 0
      borderRed[red] = (borderRed[red] ?? 0) + 1
      borderGreen[green] = (borderGreen[green] ?? 0) + 1
      borderBlue[blue] = (borderBlue[blue] ?? 0) + 1
      borderAlpha[alpha] = (borderAlpha[alpha] ?? 0) + 1
      borderCount += 1
    }
  }
  const borderRgb: [number, number, number] = [
    medianOf(borderRed, borderCount),
    medianOf(borderGreen, borderCount),
    medianOf(borderBlue, borderCount)
  ]
  const borderAlphaMedian = medianOf(borderAlpha, borderCount)
  const opaqueBackground = borderAlphaMedian > SCRIPT_AUDIT_THRESHOLDS.alphaThreshold
  const chromaKeyDistanceSquared = SCRIPT_AUDIT_THRESHOLDS.chromaKeyDistance ** 2
  const foregroundRed = new Int32Array(256)
  const foregroundGreen = new Int32Array(256)
  const foregroundBlue = new Int32Array(256)
  const quantized = new Int32Array(1 << 15)
  const mask = new Uint8Array(width * height)
  let foregroundPixels = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  let largestQuantized = 0
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixel = y * width + x
      const offset = pixel * 4
      const alpha = data[offset + 3] ?? 0
      if (alpha <= SCRIPT_AUDIT_THRESHOLDS.alphaThreshold) continue
      const red = data[offset] ?? 0
      const green = data[offset + 1] ?? 0
      const blue = data[offset + 2] ?? 0
      if (opaqueBackground) {
        const dr = red - borderRgb[0]
        const dg = green - borderRgb[1]
        const db = blue - borderRgb[2]
        if (dr * dr + dg * dg + db * db <= chromaKeyDistanceSquared) continue
      }
      mask[pixel] = 1
      foregroundPixels += 1
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      foregroundRed[red] = (foregroundRed[red] ?? 0) + 1
      foregroundGreen[green] = (foregroundGreen[green] ?? 0) + 1
      foregroundBlue[blue] = (foregroundBlue[blue] ?? 0) + 1
      const shift = SCRIPT_AUDIT_THRESHOLDS.colorQuantizeShift
      const key = ((red >> shift) << 10) | ((green >> shift) << 5) | (blue >> shift)
      const next = (quantized[key] ?? 0) + 1
      quantized[key] = next
      if (next > largestQuantized) largestQuantized = next
    }
  }
  const minArea = Math.max(1, Math.ceil(width * height * SCRIPT_AUDIT_THRESHOLDS.minComponentAreaRatio))
  const components = connectedComponents(mask, width, height, minArea)
  return {
    originalWidth,
    originalHeight,
    width,
    height,
    mask,
    foregroundPixels,
    bbox:
      foregroundPixels > 0
        ? { left: minX, top: minY, right: maxX, bottom: maxY, area: foregroundPixels }
        : null,
    components,
    borderRgb,
    borderAlpha: borderAlphaMedian,
    foregroundRgb: [
      medianOf(foregroundRed, foregroundPixels),
      medianOf(foregroundGreen, foregroundPixels),
      medianOf(foregroundBlue, foregroundPixels)
    ],
    colorShare: foregroundPixels > 0 ? largestQuantized / foregroundPixels : 0
  }
}

function suitabilityCheck(
  id: SuitabilityCheckId,
  status: SuitabilityCheckStatus,
  message: string,
  confidence?: number
): SuitabilityCheck {
  return confidence === undefined ? { id, status, message } : { id, status, message, confidence }
}

function canvasBoundsCheck(
  analysis: PixelAnalysis,
  bbox: readonly [number, number, number, number],
  coverage: number
): SuitabilityCheck {
  if (analysis.foregroundPixels === 0) {
    return suitabilityCheck('canvas.bounds', 'warning', '未检测到前景像素，无法确认主体是否超出画布。', 0.9)
  }
  const tolerance = SCRIPT_AUDIT_THRESHOLDS.canvasEdgeTolerance
  const touches =
    bbox[0] < tolerance ||
    bbox[1] < tolerance ||
    bbox[2] >= analysis.originalWidth - tolerance ||
    bbox[3] >= analysis.originalHeight - tolerance
  if (!touches) {
    return suitabilityCheck('canvas.bounds', 'pass', '主体完整位于画布内，分层裁切不会丢失边缘。', 0.9)
  }
  if (coverage > SCRIPT_AUDIT_THRESHOLDS.canvasBoundsBlockerCoverage) {
    return suitabilityCheck(
      'canvas.bounds',
      'blocker',
      '主体紧贴画布边缘且覆盖超过一半画布，无法拆分出完整的分层素材。',
      0.95
    )
  }
  return suitabilityCheck(
    'canvas.bounds',
    'warning',
    '主体边缘紧贴画布边界，分层后可能被裁切，需要重新导出留出空白。',
    0.9
  )
}

function resolutionCheck(analysis: PixelAnalysis): SuitabilityCheck {
  const shortest = Math.min(analysis.originalWidth, analysis.originalHeight)
  const size = `${analysis.originalWidth}x${analysis.originalHeight}`
  if (shortest >= SCRIPT_AUDIT_THRESHOLDS.resolutionPassMin) {
    return suitabilityCheck(
      'resolution.min',
      'pass',
      `分辨率 ${size} 满足 ${SCRIPT_AUDIT_THRESHOLDS.resolutionPassMin} 像素短边下限。`,
      1
    )
  }
  if (shortest >= SCRIPT_AUDIT_THRESHOLDS.resolutionWarningMin) {
    return suitabilityCheck(
      'resolution.min',
      'warning',
      `分辨率 ${size} 低于建议的 ${SCRIPT_AUDIT_THRESHOLDS.resolutionPassMin} 像素短边，细节可能不足。`,
      1
    )
  }
  return suitabilityCheck(
    'resolution.min',
    'blocker',
    `分辨率 ${size} 低于 ${SCRIPT_AUDIT_THRESHOLDS.resolutionWarningMin} 像素短边，无法作为分层来源。`,
    1
  )
}

function backgroundSeparabilityCheck(analysis: PixelAnalysis, backgroundDistance: number): SuitabilityCheck {
  if (analysis.foregroundPixels === 0) {
    return suitabilityCheck(
      'background.separability',
      'blocker',
      '未检测到前景像素，无法判断背景与主体的可分离性。',
      0.95
    )
  }
  if (analysis.borderAlpha <= SCRIPT_AUDIT_THRESHOLDS.alphaThreshold) {
    return suitabilityCheck(
      'background.separability',
      'pass',
      '画布边缘为透明背景，主体可以与背景分离。',
      0.9
    )
  }
  if (backgroundDistance < SCRIPT_AUDIT_THRESHOLDS.backgroundDistanceBlocker) {
    return suitabilityCheck(
      'background.separability',
      'blocker',
      `背景与主体颜色距离仅 ${backgroundDistance.toFixed(1)}，无法可靠分离前景。`,
      0.85
    )
  }
  if (backgroundDistance < SCRIPT_AUDIT_THRESHOLDS.backgroundDistanceWarning) {
    return suitabilityCheck(
      'background.separability',
      'warning',
      `背景与主体颜色距离 ${backgroundDistance.toFixed(1)}，抠图边缘可能出现残留。`,
      0.85
    )
  }
  return suitabilityCheck('background.separability', 'pass', '背景与主体颜色具有足够距离，可以分离。', 0.85)
}

function colorSeparationCheck(analysis: PixelAnalysis): SuitabilityCheck {
  if (analysis.foregroundPixels === 0) {
    return suitabilityCheck('color.separation', 'not_applicable', '没有前景像素，无法评估主体颜色区分度。')
  }
  if (analysis.colorShare > SCRIPT_AUDIT_THRESHOLDS.colorShareWarning) {
    return suitabilityCheck(
      'color.separation',
      'warning',
      `主体 ${(analysis.colorShare * 100).toFixed(1)}% 的像素集中在同一个量化颜色，分层后颜色区分度不足。`,
      0.85
    )
  }
  return suitabilityCheck(
    'color.separation',
    'pass',
    '主体颜色分布具有足够区分度，可以按颜色拆分区域。',
    0.85
  )
}

function subjectCountCheck(componentCount: number): SuitabilityCheck {
  if (componentCount === 0) {
    return suitabilityCheck('subject.count', 'blocker', '未检测到独立主体，无法进行分层准备。', 0.9)
  }
  if (componentCount === 1) {
    return suitabilityCheck('subject.count', 'pass', '检测到 1 个独立主体。', 0.9)
  }
  if (componentCount <= 4) {
    return suitabilityCheck(
      'subject.count',
      'warning',
      `检测到 ${componentCount} 个独立主体，需要确认只有一个角色。`,
      0.9
    )
  }
  return suitabilityCheck(
    'subject.count',
    'blocker',
    `检测到 ${componentCount} 个独立主体，画面更像素材拼贴而不是单个角色。`,
    0.9
  )
}

function layoutMontageCheck(
  analysis: PixelAnalysis,
  rows: number,
  columns: number,
  separator: boolean
): SuitabilityCheck {
  if (analysis.components.length >= 2 && (rows >= 2 || columns >= 2 || separator)) {
    return suitabilityCheck(
      'layout.montage',
      'blocker',
      `前景包含 ${analysis.components.length} 个互不连通区域，无法排除拼版排版，不能作为单一立绘使用。`,
      0.85
    )
  }
  return suitabilityCheck('layout.montage', 'pass', '未检测到多格排版或贯穿前景的空白分隔带。', 0.85)
}

/**
 * 逐项检查严格按固定 id 顺序输出；像素只能回答几何、颜色和连通性问题，
 * 依赖语义的检查一律返回 not_applicable，交给视觉审计补充。
 */
export async function runScriptAudit(input: {
  assetBytes: Buffer
  target: TargetRequirements
}): Promise<ScriptAuditResult> {
  const analysis = await analyzePixels(input.assetBytes)
  const scaleX = analysis.originalWidth / analysis.width
  const scaleY = analysis.originalHeight / analysis.height
  const coverage = analysis.foregroundPixels / (analysis.width * analysis.height)
  const bbox: [number, number, number, number] = analysis.bbox
    ? [
        Math.floor(analysis.bbox.left * scaleX),
        Math.floor(analysis.bbox.top * scaleY),
        Math.min(analysis.originalWidth - 1, Math.ceil((analysis.bbox.right + 1) * scaleX) - 1),
        Math.min(analysis.originalHeight - 1, Math.ceil((analysis.bbox.bottom + 1) * scaleY) - 1)
      ]
    : [0, 0, 0, 0]
  const backgroundDistance =
    analysis.foregroundPixels > 0 ? colorDistance(analysis.borderRgb, analysis.foregroundRgb) : 0
  const largestComponent = analysis.components.reduce(
    (largest, component) => (component.area > largest ? component.area : largest),
    0
  )
  const largestComponentShare =
    analysis.foregroundPixels > 0 ? largestComponent / analysis.foregroundPixels : 0
  const rows = bandCount(analysis.components, 'row')
  const columns = bandCount(analysis.components, 'column')
  const separator = analysis.bbox ? hasSeparator(analysis.mask, analysis.width, analysis.bbox) : false
  const checkById: Record<SuitabilityCheckId, SuitabilityCheck> = {
    'canvas.bounds': canvasBoundsCheck(analysis, bbox, coverage),
    'resolution.min': resolutionCheck(analysis),
    'background.separability': backgroundSeparabilityCheck(analysis, backgroundDistance),
    'color.separation': colorSeparationCheck(analysis),
    'subject.count': subjectCountCheck(analysis.components.length),
    'layout.montage': layoutMontageCheck(analysis, rows, columns, separator),
    'pose.occlusion': suitabilityCheck(
      'pose.occlusion',
      'not_applicable',
      '像素审计无法判断肢体遮挡关系，需要视觉审计确认。'
    ),
    'body.range':
      input.target.requireHands || input.target.requireFeet
        ? suitabilityCheck(
            'body.range',
            'needs_user',
            '目标要求手部或脚部完整呈现，需要用户确认主体是否包含这些部位。',
            1
          )
        : suitabilityCheck('body.range', 'pass', '目标未要求手部或脚部，无需额外确认肢体范围。', 1),
    'expression.info': suitabilityCheck(
      'expression.info',
      'not_applicable',
      '像素审计无法识别表情信息，需要视觉审计确认。'
    ),
    'text.presence': suitabilityCheck(
      'text.presence',
      'not_applicable',
      '像素审计无法可靠识别文字，需要视觉审计确认。'
    ),
    'props.risk': suitabilityCheck(
      'props.risk',
      'not_applicable',
      '像素审计无法判断道具风险，需要视觉审计确认。'
    ),
    'identity.anchors': suitabilityCheck(
      'identity.anchors',
      'not_applicable',
      '像素审计无法提取身份锚点，需要视觉审计确认。'
    )
  }
  return {
    schemaVersion: SCRIPT_AUDIT_VERSION,
    width: analysis.originalWidth,
    height: analysis.originalHeight,
    checks: SUITABILITY_CHECK_IDS.map((id) => checkById[id]),
    foreground: { bbox, coverage },
    metrics: {
      width: analysis.originalWidth,
      height: analysis.originalHeight,
      alphaCoverage: coverage,
      foregroundPixels: analysis.foregroundPixels,
      componentCount: analysis.components.length,
      largestComponentShare,
      bboxWidth: analysis.bbox ? bbox[2] - bbox[0] + 1 : 0,
      bboxHeight: analysis.bbox ? bbox[3] - bbox[1] + 1 : 0,
      backgroundDistance,
      colorShare: analysis.colorShare
    },
    foregroundMask: analysis.mask,
    foregroundMaskWidth: analysis.width,
    foregroundMaskHeight: analysis.height
  }
}

/** 工具输出只保留可序列化子集，分析掩码留在宿主侧，不进入模型上下文。 */
export function toScriptAuditToolResult(result: ScriptAuditResult): ToolScriptAuditResult {
  return {
    schemaVersion: result.schemaVersion,
    width: result.width,
    height: result.height,
    checks: result.checks,
    foreground: {
      bbox: result.foreground.bbox,
      coverage: result.foreground.coverage
    },
    metrics: result.metrics
  }
}
