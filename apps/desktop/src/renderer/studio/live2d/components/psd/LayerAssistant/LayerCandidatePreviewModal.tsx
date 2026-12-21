import React from 'react'
import { Button, Modal, Thumbnail } from '@agent2live/ui-kit'
import type { Live2DLayerDocumentState } from '@agent2live/contracts'
import { sanitizeAgentContent } from '@renderer/shared'
import { useAssetUrl } from '@studio/hooks'
import type { Live2DEditRunDto } from '../../../api/types'
import {
  cssTokenColor,
  isLayerStateCandidate,
  layerCandidateComparison,
  layerStateCandidateInfo,
  type LayerCandidateComparison
} from '../../../views/PsdView/psd-view'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerCandidatePreviewModalProps {
  open: boolean
  candidate: Live2DEditRunDto | null
  currentState: Live2DLayerDocumentState
  onClose(): void
}

interface CandidatePreviewProps {
  assetId: string | null
  label: string
}

interface LayerComparisonSectionProps {
  candidate: Live2DEditRunDto
  comparison: LayerCandidateComparison
}

interface CandidatePairSectionProps {
  candidate: Live2DEditRunDto
  wholeCanvasPreview: boolean
}

interface CandidatePreviewView {
  title: string
  description: string
  layerComparison: LayerCandidateComparison | null
  pair: { wholeCanvasPreview: boolean } | null
  locateAssetId: string | null
  hasPreview: boolean
}

/** 候选摘要只展示服务端给的自然语言结论，过滤掉内部标记。 */
export function candidateEvidenceSummary(candidate: Live2DEditRunDto): string | null {
  const summary = candidate.evidence.summary
  if (typeof summary !== 'string') return null
  const value = sanitizeAgentContent(summary)
  return value.length > 0 ? value : null
}

/** 候选标题优先使用状态名，其余候选统一称为改动预览。 */
export function candidatePreviewTitle(candidate: Live2DEditRunDto): string {
  const info = layerStateCandidateInfo(candidate)
  return info?.label ?? '改动预览'
}

const CandidatePreview: React.FC<CandidatePreviewProps> = ({ assetId, label }) => {
  const { url } = useAssetUrl(assetId)
  return (
    <figure className={styles.preview}>
      <span className={styles.previewFrame}>
        {url ? <Thumbnail src={url} alt={label} /> : <span className={styles.muted}>无预览</span>}
      </span>
      <figcaption className={styles.caption}>{label}</figcaption>
    </figure>
  )
}

/** 单个像素的 RGBA 差超过该值才算变化；低于它的差异多来自压缩噪声。 */
const DIFF_CHANNEL_THRESHOLD = 24

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('image load failed'))
    image.src = url
  })
}

/** 只在差异区域外缘描边，避免整片涂色盖住修改后的内容。 */
function markChangedBoundaries(
  context: CanvasRenderingContext2D,
  differs: Uint8Array,
  width: number,
  height: number
): void {
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x
      if (differs[index] === 0) continue
      const boundary =
        differs[index - 1] === 0 ||
        differs[index + 1] === 0 ||
        differs[index - width] === 0 ||
        differs[index + width] === 0
      if (boundary) context.fillRect(x - 1, y - 1, 2, 2)
    }
  }
}

/**
 * 在「修改后」上描出差异区域：只画边界不涂内部，用户能同时看到改了什么和改到哪。
 * 两张图由同一预览服务生成、尺寸一致；读取失败（如尺寸不符）时返回 null 由调用方回退。
 */
async function markDifferences(beforeUrl: string, afterUrl: string): Promise<string | null> {
  const [before, after] = await Promise.all([loadImage(beforeUrl), loadImage(afterUrl)])
  const width = after.naturalWidth
  const height = after.naturalHeight
  if (width === 0 || height === 0) return null
  if (before.naturalWidth !== width || before.naturalHeight !== height) return null
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  const scratch = document.createElement('canvas')
  scratch.width = width
  scratch.height = height
  const scratchContext = scratch.getContext('2d')
  if (!context || !scratchContext) return null
  context.drawImage(after, 0, 0)
  scratchContext.drawImage(before, 0, 0)
  const afterPixels = context.getImageData(0, 0, width, height)
  const beforePixels = scratchContext.getImageData(0, 0, width, height)
  const differs = new Uint8Array(width * height)
  for (let index = 0; index < differs.length; index += 1) {
    const offset = index * 4
    const delta =
      Math.abs((afterPixels.data[offset] ?? 0) - (beforePixels.data[offset] ?? 0)) +
      Math.abs((afterPixels.data[offset + 1] ?? 0) - (beforePixels.data[offset + 1] ?? 0)) +
      Math.abs((afterPixels.data[offset + 2] ?? 0) - (beforePixels.data[offset + 2] ?? 0)) +
      Math.abs((afterPixels.data[offset + 3] ?? 0) - (beforePixels.data[offset + 3] ?? 0))
    if (delta > DIFF_CHANNEL_THRESHOLD) differs[index] = 1
  }
  context.fillStyle = cssTokenColor(document.documentElement, '--a2l-color-danger')
  context.globalAlpha = 0.9
  markChangedBoundaries(context, differs, width, height)
  return canvas.toDataURL('image/png')
}

/** 差异描边叠在修改后图上；失败时直接显示原图，不额外提示。 */
const DiffPreview: React.FC<{ beforeAssetId: string | null; afterAssetId: string | null }> = ({
  beforeAssetId,
  afterAssetId
}) => {
  const before = useAssetUrl(beforeAssetId)
  const after = useAssetUrl(afterAssetId)
  const [marked, setMarked] = React.useState<string | null>(null)
  React.useEffect(() => {
    setMarked(null)
    if (before.url === null || after.url === null) return
    let cancelled = false
    void markDifferences(before.url, after.url)
      .then((result) => {
        if (!cancelled) setMarked(result)
      })
      .catch(() => {
        if (!cancelled) setMarked(null)
      })
    return () => {
      cancelled = true
    }
  }, [before.url, after.url])
  const source = marked ?? after.url
  return (
    <figure className={styles.preview}>
      <span className={styles.previewFrame}>
        {source ? <Thumbnail src={source} alt="修改后" /> : <span className={styles.muted}>无预览</span>}
      </span>
      <figcaption className={styles.caption}>修改后</figcaption>
    </figure>
  )
}

/** 定位图来自候选证据；旧候选没有这个字段时整行不渲染。 */
function locateAssetIdOf(candidate: Live2DEditRunDto): string | null {
  const value = candidate.evidence.locateAssetId
  return typeof value === 'string' && value.length > 0 ? value : null
}

const LayerComparisonSection: React.FC<LayerComparisonSectionProps> = ({ candidate, comparison }) => (
  <>
    <section className={styles.layerComparison} aria-label="图层对比" data-testid="layer-comparison">
      <div className={styles.comparisonGroup}>
        <span className={styles.comparisonHeading}>原图层</span>
        <div className={styles.comparisonThumbs}>
          {comparison.originals.map((thumb) => (
            <CandidatePreview key={thumb.key} assetId={thumb.assetId} label={thumb.label} />
          ))}
        </div>
      </div>
      <span className={styles.comparisonArrow} aria-hidden="true">
        →
      </span>
      <div className={styles.comparisonGroup}>
        <span className={styles.comparisonHeading}>产物图层</span>
        <div className={styles.comparisonThumbs}>
          {comparison.products.map((thumb) => (
            <CandidatePreview key={thumb.key} assetId={thumb.assetId} label={thumb.label} />
          ))}
        </div>
      </div>
    </section>
    {comparison.removed.length === 0 ? null : (
      <p className={styles.muted}>移除图层：{comparison.removed.join('、')}</p>
    )}
    <section aria-label="整体效果">
      <div className={styles.comparison}>
        <CandidatePreview assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" />
        <DiffPreview
          beforeAssetId={candidate.beforeAssetIds[0] ?? null}
          afterAssetId={candidate.afterAssetIds[0] ?? null}
        />
      </div>
    </section>
  </>
)

const CandidatePairSection: React.FC<CandidatePairSectionProps> = ({ candidate, wholeCanvasPreview }) => {
  const afterAssetId = candidate.afterAssetIds[0]
  if (afterAssetId === undefined) return null
  return (
    <div className={styles.comparison}>
      <CandidatePreview
        assetId={candidate.beforeAssetIds[0] ?? null}
        label={wholeCanvasPreview ? '当前（中性）' : '修改前'}
      />
      {wholeCanvasPreview ? (
        <CandidatePreview assetId={afterAssetId} label="修改后" />
      ) : (
        <DiffPreview beforeAssetId={candidate.beforeAssetIds[0] ?? null} afterAssetId={afterAssetId} />
      )}
    </div>
  )
}

function candidatePreviewView(
  candidate: Live2DEditRunDto | null,
  currentState: Live2DLayerDocumentState
): CandidatePreviewView | null {
  if (candidate === null) return null
  const wholeCanvasPreview = isLayerStateCandidate(candidate) || candidate.candidateOperations !== null
  const comparison = wholeCanvasPreview ? null : layerCandidateComparison(candidate, currentState)
  const hasLayerComparison = comparison !== null && comparison.products.length > 0
  const hasPair = !hasLayerComparison && comparison === null && candidate.afterAssetIds[0] !== undefined
  const locateAssetId = locateAssetIdOf(candidate)
  return {
    title: candidatePreviewTitle(candidate),
    description: candidateEvidenceSummary(candidate) ?? candidate.intent,
    layerComparison: hasLayerComparison ? comparison : null,
    pair: hasPair ? { wholeCanvasPreview } : null,
    locateAssetId,
    hasPreview: hasLayerComparison || hasPair || locateAssetId !== null
  }
}

/** 图层助手候选的独立预览弹窗：卡片只保留摘要和动作，对比图与定位图集中在这里。 */
export const LayerCandidatePreviewModal: React.FC<LayerCandidatePreviewModalProps> = ({
  open,
  candidate,
  currentState,
  onClose
}) => {
  const view = candidatePreviewView(candidate, currentState)

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      title={view?.title ?? '修改预览'}
      description={view?.description}
      className={styles.candidatePreviewModal ?? ''}
      footer={
        <Button variant="quiet" onClick={onClose}>
          关闭
        </Button>
      }
    >
      {candidate === null || view === null ? null : (
        <div className={styles.candidatePreviewBody} data-testid="layer-candidate-preview">
          {view.layerComparison === null ? null : (
            <LayerComparisonSection candidate={candidate} comparison={view.layerComparison} />
          )}
          {view.pair === null ? null : (
            <CandidatePairSection candidate={candidate} wholeCanvasPreview={view.pair.wholeCanvasPreview} />
          )}
          {view.locateAssetId === null ? null : (
            <div className={styles.locateRow}>
              <CandidatePreview assetId={view.locateAssetId} label="在原画上的位置" />
            </div>
          )}
          {view.hasPreview ? null : <p className={styles.muted}>暂无可预览的改动。</p>}
        </div>
      )}
    </Modal>
  )
}
