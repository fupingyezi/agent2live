import React from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  ChatMessage,
  Disclosure,
  InlineNotice,
  StatusPill,
  Thumbnail,
  useNotification
} from '@agent2live/ui-kit'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { interruptAgentRun, queryKeys, steerAgentRun, uploadAsset } from '@studio/api'
import { useAssetUrl } from '@studio/hooks'
import { failureText } from '@studio/components'
import { Image as ImageIcon, Layers, Scissors } from 'lucide-react'
import {
  AgentChat,
  AgentModelSelect,
  projectAgentMessages,
  MessageActions,
  sanitizeAgentContent,
  useAgentSessions
} from '@renderer/shared'
import { AGENT_SURFACES } from '../../../agent-surfaces'
import { AgentRunPanel, AssistantChip } from '../../assistant'
import { live2dKeys } from '../../../api/keys'
import { startLayerAgentRun } from '../../../api/mutations'
import { listLayerAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import type { PsdSelection } from '../../../views/PsdView/psd-store'
import {
  cssTokenColor,
  cutPathRequestOf,
  formatPixelCount,
  layerCandidateComparison,
  layerCandidateReview,
  maskPngBlob,
  readLayerDocumentState,
  selectionSummary,
  type LayerCandidateReview,
  type PsdCutPathDraft
} from '../../../views/PsdView/psd-view'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerAssistantProps {
  document: Live2DDocumentDto
  state: Live2DLayerDocumentState
  selectedLayerIds: readonly string[]
  selection: PsdSelection | null
  cutPath: PsdCutPathDraft | null
  dirty: boolean
  busy: boolean
  onPreviewCandidate(candidate: Live2DEditRunDto): void
  onAcceptCandidate(candidateId: string): void
  onRejectCandidate(candidateId: string): void
  onActiveCandidateChange(candidate: Live2DEditRunDto | null): void
  onClearSelection?(): void
  onRemoveLayerSelection?(layerId: string): void
  onClearCutPath?(): void
}

interface CandidatePreviewProps {
  assetId: string | null
  label: string
}

interface LayerCandidateCardProps {
  candidate: Live2DEditRunDto
  document: Live2DDocumentDto
  currentState: Live2DLayerDocumentState
  busy: boolean
  dirty: boolean
  selected: boolean
  onPreview(candidate: Live2DEditRunDto): void
  onAccept(candidateId: string): void
  onReject(candidateId: string): void
  onRefine(intent: string): void
}

function evidenceSummary(candidate: Live2DEditRunDto): string | null {
  const summary = candidate.evidence.summary
  if (typeof summary !== 'string') return null
  const value = sanitizeAgentContent(summary)
  return value.length > 0 ? value : null
}

function changePixelArea(
  candidate: Live2DEditRunDto,
  currentState: Live2DLayerDocumentState,
  layerId: string
): number {
  const candidateState = readLayerDocumentState(candidate.candidateState)
  const item =
    candidateState?.items.find((entry) => entry.id === layerId) ??
    currentState.items.find((entry) => entry.id === layerId)
  if (item === undefined) return 0
  return (item.bbox[2] - item.bbox[0]) * (item.bbox[3] - item.bbox[1])
}

/** 阻断说明优先指出越界图层；没有越界时回落到文档级阻塞原因。 */
function reviewNotice(
  candidate: Live2DEditRunDto,
  currentState: Live2DLayerDocumentState,
  review: LayerCandidateReview
): string | null {
  if (review.stale) return '改动已过期，请重新生成。'
  if (!review.blocked) return null
  if (review.outOfTargetChanges.length > 0) {
    const detail = review.outOfTargetChanges
      .slice(0, 3)
      .map(
        (change) =>
          `${change.name} 被改了 ${String(changePixelArea(candidate, currentState, change.layerId))} px`
      )
      .join('、')
    return `${String(review.outOfTargetChanges.length)} 个图层越界改动：${detail}。改动未保存。`
  }
  if (review.blockReason !== null) return `${review.blockReason}改动未保存。`
  return '改动未通过校验。'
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

/** 候选上下文记录失败的子任务或预算收尾原因；完整运行没有这个字段。 */
function degradedByOf(candidate: Live2DEditRunDto): string[] {
  const value = candidate.context['degradedBy']
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

const LayerCandidateCard: React.FC<LayerCandidateCardProps> = ({
  candidate,
  document,
  currentState,
  busy,
  dirty,
  selected,
  onPreview,
  onAccept,
  onReject,
  onRefine
}) => {
  const review = React.useMemo(
    () => layerCandidateReview(candidate, document, currentState),
    [candidate, document, currentState]
  )
  const comparison = React.useMemo(
    () => layerCandidateComparison(candidate, currentState),
    [candidate, currentState]
  )
  const summary = evidenceSummary(candidate)
  const notice = reviewNotice(candidate, currentState, review)
  const checksPassed = review.checks.every((check) => check.passed)
  const acceptsDirectly = !review.stale && !review.blocked && candidate.status === 'preview_ready'
  const acceptDisabled = busy || dirty || !acceptsDirectly
  const locateAssetId = locateAssetIdOf(candidate)
  const degradedBy = degradedByOf(candidate)

  return (
    <article
      className={styles.candidateCard}
      data-testid={`layer-candidate-${candidate.id}`}
      data-status={candidate.status}
      data-selected={selected ? 'true' : 'false'}
    >
      <header className={styles.cardHeader} data-testid="edit-run-card">
        <h3 className={styles.subTitle}>改动预览</h3>
        <StatusPill
          label={checksPassed ? '校验通过' : '校验未通过'}
          tone={checksPassed ? 'success' : 'danger'}
        />
      </header>
      <p className={styles.candidateSummary}>{summary ?? candidate.intent}</p>
      {comparison === null ? (
        <div className={styles.comparison}>
          <CandidatePreview assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" />
          <DiffPreview
            beforeAssetId={candidate.beforeAssetIds[0] ?? null}
            afterAssetId={candidate.afterAssetIds[0] ?? null}
          />
        </div>
      ) : (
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
                {comparison.products.length === 0 ? (
                  <span className={styles.muted}>没有产物图层</span>
                ) : (
                  comparison.products.map((thumb) => (
                    <CandidatePreview key={thumb.key} assetId={thumb.assetId} label={thumb.label} />
                  ))
                )}
              </div>
            </div>
          </section>
          {comparison.removed.length === 0 ? null : (
            <p className={styles.muted}>移除图层：{comparison.removed.join('、')}</p>
          )}
          <Disclosure summary="整体效果" className={styles.overallCompare!}>
            <div className={styles.comparison}>
              <CandidatePreview assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" />
              <DiffPreview
                beforeAssetId={candidate.beforeAssetIds[0] ?? null}
                afterAssetId={candidate.afterAssetIds[0] ?? null}
              />
            </div>
          </Disclosure>
        </>
      )}
      {locateAssetId === null ? null : (
        <div className={styles.locateRow}>
          <CandidatePreview assetId={locateAssetId} label="在原画上的位置" />
        </div>
      )}
      <ul className={styles.checkList} aria-label="改动校验">
        {review.checks.map((check) => (
          <li
            key={check.id}
            className={styles.checkItem}
            data-testid={`layer-candidate-check-${check.id}`}
            data-passed={check.passed ? 'true' : 'false'}
          >
            <span className={styles.checkMark} aria-hidden="true">
              {check.passed ? '✓' : '✗'}
            </span>
            <span>{check.label}</span>
            <span className={styles.checkResult}>{check.passed ? '通过' : '未通过'}</span>
          </li>
        ))}
      </ul>
      {degradedBy.length > 0 ? (
        <InlineNotice tone="warning">部分子任务未完成，证据可能不完整。</InlineNotice>
      ) : null}
      {notice !== null ? (
        <InlineNotice tone={review.stale ? 'warning' : 'danger'}>{notice}</InlineNotice>
      ) : null}
      <div className={styles.candidateActions}>
        {acceptsDirectly ? (
          <Button size="sm" variant="quiet" disabled={busy} onClick={() => onPreview(candidate)}>
            预览
          </Button>
        ) : null}
        {acceptsDirectly ? (
          <Button
            size="sm"
            variant="primary"
            aria-label="接受改动"
            disabled={acceptDisabled}
            onClick={() => onAccept(candidate.id)}
          >
            接受
          </Button>
        ) : null}
        <Button size="sm" variant="quiet" disabled={busy} onClick={() => onRefine(candidate.intent)}>
          {acceptsDirectly ? '微调' : '继续微调'}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          aria-label="拒绝改动"
          disabled={busy}
          onClick={() => onReject(candidate.id)}
        >
          拒绝
        </Button>
      </div>
    </article>
  )
}

interface LayerAssistantChipsProps {
  state: Live2DLayerDocumentState
  targetLayers: readonly Live2DLayerDocumentState['items'][number][]
  cutPath: PsdCutPathDraft | null
  selection: PsdSelection | null
  selectionPixels: number
  onRemoveLayerSelection?(layerId: string): void
  onClearCutPath?(): void
  onClearSelection?(): void
}

const LayerAssistantChips: React.FC<LayerAssistantChipsProps> = ({
  state,
  targetLayers,
  cutPath,
  selection,
  selectionPixels,
  onRemoveLayerSelection,
  onClearCutPath,
  onClearSelection
}) => (
  <>
    {targetLayers.map((item) => (
      <AssistantChip
        key={item.id}
        icon={<Layers size={12} aria-hidden="true" />}
        {...(onRemoveLayerSelection === undefined
          ? {}
          : {
              removeLabel: `取消选择图层 ${item.name}`,
              onRemove: () => onRemoveLayerSelection(item.id)
            })}
      >
        图层 {item.name}
      </AssistantChip>
    ))}
    {cutPath !== null ? (
      <AssistantChip
        icon={<Scissors size={12} aria-hidden="true" />}
        {...(onClearCutPath === undefined ? {} : { onRemove: onClearCutPath, removeLabel: '清除切分线' })}
      >
        切分线 ·{' '}
        {state.items.find((item) => item.id === cutPath.targetLayerId)?.name ?? cutPath.targetLayerId}
        {cutPath.frontPoint === null ? ' · 待选前片' : ' · 前片已选'}
      </AssistantChip>
    ) : null}
    {selection !== null ? (
      <AssistantChip
        icon={<ImageIcon size={12} aria-hidden="true" />}
        {...(onClearSelection === undefined
          ? {}
          : { onRemove: onClearSelection, removeLabel: '清空选区上下文' })}
      >
        选区 {formatPixelCount(selectionPixels)} px
      </AssistantChip>
    ) : null}
  </>
)

interface AssistantLineInput {
  selected: boolean
  cutPathPending: boolean
  cutPathTargetMissing: boolean
  selectionPixels: number | null
  targetLayerCount: number
}

function assistantLineOf(input: AssistantLineInput): string {
  if (input.selected) return '改动已就绪，可进入审查。'
  if (input.cutPathPending) return '在画布上点击前片一侧。'
  if (input.cutPathTargetMissing) return '切分线目标图层未选中。'
  if (input.selectionPixels !== null) {
    return `当前选区共 ${formatPixelCount(input.selectionPixels)} px，描述调整需求。`
  }
  if (input.targetLayerCount > 0) return '选定图层已就绪，描述调整需求。'
  return '在选定图层或选区内描述调整需求。'
}

function cutPathFlagsOf(
  cutPath: PsdCutPathDraft | null,
  targetLayerIds: readonly string[]
): { pending: boolean; targetMissing: boolean } {
  if (cutPath === null) return { pending: false, targetMissing: false }
  return {
    pending: cutPath.frontPoint === null,
    targetMissing: !targetLayerIds.includes(cutPath.targetLayerId)
  }
}

export const LayerAssistant: React.FC<LayerAssistantProps> = ({
  document,
  state,
  selectedLayerIds,
  selection,
  cutPath,
  dirty,
  busy,
  onPreviewCandidate,
  onAcceptCandidate,
  onRejectCandidate,
  onActiveCandidateChange,
  onClearSelection,
  onRemoveLayerSelection,
  onClearCutPath
}) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { notify } = useNotification()
  const [submittedIntent, setSubmittedIntent] = React.useState<string | null>(null)
  const [runId, setRunId] = React.useState<string | null>(null)
  const [runStatus, setRunStatus] = React.useState<AgentRunStatus | null>(null)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [selectedCandidateId, setSelectedCandidateId] = React.useState<string | null>(null)
  const intentRef = React.useRef<HTMLTextAreaElement | null>(null)
  const chat = useAgentSessions({
    surface: AGENT_SURFACES.psd,
    scopeKind: 'live2dDocument',
    scopeId: document.id
  })

  const candidatesQuery = useQuery({
    queryKey: live2dKeys.layerAgentRuns(document.id),
    queryFn: ({ signal }) => listLayerAgentRuns(document.id, signal),
    refetchInterval: runStatus !== null && !isTerminalRunStatus(runStatus) ? 2000 : false
  })

  const allCandidates = candidatesQuery.data ?? []
  const sessionRunIds = React.useMemo(
    () => new Set((chat.currentSession?.runs ?? []).map((run) => run.id)),
    [chat.currentSession]
  )
  // 结果卡只属于产生它的会话；已接受或已拒绝的候选不再占用对话流。
  const candidates = React.useMemo(
    () =>
      allCandidates.filter(
        (candidate) =>
          sessionRunIds.has(candidate.agentRunId) &&
          candidate.status !== 'accepted' &&
          candidate.status !== 'rejected'
      ),
    [allCandidates, sessionRunIds]
  )
  const selectedCandidate =
    candidates.find((candidate) => candidate.id === selectedCandidateId) ?? candidates[0] ?? null

  React.useEffect(() => {
    onActiveCandidateChange(selectedCandidate)
  }, [onActiveCandidateChange, selectedCandidate])

  React.useEffect(() => {
    setSelectedCandidateId((current) =>
      current !== null && candidates.some((candidate) => candidate.id === current)
        ? current
        : (candidates[0]?.id ?? null)
    )
  }, [candidates])

  const runAction = async (action: string, operation: () => Promise<void>): Promise<boolean> => {
    setBusyAction(action)
    try {
      await operation()
      return true
    } catch (error) {
      notify({ tone: 'danger', title: 'AI 图层助手启动失败', message: failureText(error) })
      return false
    } finally {
      setBusyAction(null)
    }
  }

  const refreshChat = chat.refresh
  const handleRunStatusChange = React.useCallback(
    (status: AgentRunStatus): void => {
      setRunStatus(status)
      if (isTerminalRunStatus(status)) {
        void queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
        void refreshChat()
      }
    },
    [document.id, queryClient, refreshChat]
  )

  const refine = (candidateIntent: string): void => {
    chat.setDraft(candidateIntent)
    intentRef.current?.focus()
  }

  const start = (intentText = chat.draft): void => {
    const intent = intentText.trim()
    if (intent.length === 0 || targetLayerIds.length === 0) return
    if (cutPathPending || cutPathTargetMissing) return
    const readyCutPath = cutPath === null ? null : cutPathRequestOf(cutPath)
    void runAction('start', async () => {
      const maskAssetId =
        selection === null
          ? null
          : (
              await uploadAsset(
                new File([await maskPngBlob(selection)], 'selection-mask.png', { type: 'image/png' })
              )
            ).id
      const started = await startLayerAgentRun(document.id, {
        intent,
        selectionMaskAssetId: maskAssetId,
        selectionLayerId: selection?.layerId ?? null,
        ...(readyCutPath === null ? {} : { cutPath: readyCutPath }),
        targetLayerIds,
        expectedDocumentRowVersion: document.rowVersion,
        ...(chat.currentSessionId === null ? {} : { sessionId: chat.currentSessionId }),
        ...(chat.model === null ? {} : { model: chat.model })
      })
      chat.commitSend(started.sessionId)
      setRunId(started.agentRunId)
      setRunStatus('queued')
      setSubmittedIntent(intent)
      onClearCutPath?.()
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
    })
  }

  const submitSteer = async (text = chat.draft): Promise<boolean> => {
    const trimmed = text.trim()
    if (runId === null || trimmed.length === 0) return false
    return runAction('steer', async () => {
      await steerAgentRun(runId, { text: trimmed })
      chat.setDraft('')
    })
  }

  const stopRun = (): void => {
    if (runId === null) return
    void runAction('interrupt', async () => {
      await interruptAgentRun(runId)
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) })
    })
  }

  const startNewSession = (): void => {
    chat.startNewSession()
    setRunId(null)
    setRunStatus(null)
    setSubmittedIntent(null)
    onClearCutPath?.()
  }

  const selectSession = (id: string): void => {
    chat.selectSession(id)
    const activeRunId = chat.sessions.find((session) => session.id === id)?.activeRunId ?? null
    setRunId(activeRunId)
    setRunStatus(null)
    setSubmittedIntent(null)
  }

  React.useEffect(() => {
    if (runId !== null || chat.currentSessionId === null || chat.latestRunId === null) return
    setRunId(chat.latestRunId)
  }, [chat.currentSessionId, chat.latestRunId, runId])

  const preview = (candidate: Live2DEditRunDto): void => {
    setSelectedCandidateId(candidate.id)
    onPreviewCandidate(candidate)
  }

  const selectionSummaryValue = selectionSummary(selection)
  const targetLayerIds = selectedLayerIds.filter((layerId) =>
    state.items.some((item) => item.id === layerId && !item.locked)
  )
  const targetLayers = targetLayerIds
    .map((layerId) => state.items.find((item) => item.id === layerId))
    .filter((item): item is Live2DLayerDocumentState['items'][number] => item !== undefined)
  const { pending: cutPathPending, targetMissing: cutPathTargetMissing } = cutPathFlagsOf(
    cutPath,
    targetLayerIds
  )
  const startDisabled =
    busy ||
    busyAction !== null ||
    dirty ||
    chat.draft.trim().length === 0 ||
    targetLayerIds.length === 0 ||
    cutPathPending ||
    cutPathTargetMissing
  const assistantLine = assistantLineOf({
    selected: selectedCandidate !== null,
    cutPathPending,
    cutPathTargetMissing,
    selectionPixels: selection === null ? null : selectionSummaryValue.pixels,
    targetLayerCount: targetLayers.length
  })

  const chatIntent = selectedCandidate?.intent ?? submittedIntent

  const runActive = runId !== null && (runStatus === null || !isTerminalRunStatus(runStatus))
  const projection = projectAgentMessages(chat.messages, {
    intentKey: 'intent',
    fallbackIntent: chatIntent,
    answerRunId: runId
  })
  const displays = projection.displays
  const runAnswer = projection.answer
  const answerRetryTarget = displays.filter((display) => display.role === 'user').at(-1)
  const answerActions =
    runAnswer === null ? undefined : (
      <MessageActions
        role="assistant"
        text={runAnswer}
        {...(answerRetryTarget === undefined ? {} : { onRetry: () => start(answerRetryTarget.text) })}
      />
    )
  return (
    <AgentChat
      title="AI 图层助手"
      className={styles.assistantPanel ?? ''}
      sessions={chat.sessions}
      currentSessionId={chat.currentSessionId}
      draft={chat.draft}
      submitDisabled={startDisabled}
      inputLabel="优化意图"
      placeholder="描述修改内容"
      submitLabel={runActive ? '发送引导' : '开始 AI 优化'}
      onDraftChange={chat.setDraft}
      onNew={startNewSession}
      onSelect={selectSession}
      onSubmit={() => {
        if (runActive) void submitSteer()
        else start()
      }}
      onRenameSession={chat.renameSession}
      onDeleteSession={chat.archiveSession}
      onManageModels={() => navigate('/agents?tab=models')}
      steer={{
        enabled: runActive,
        busy: busyAction !== null,
        onSend: submitSteer,
        onStop: stopRun
      }}
      dock={
        candidatesQuery.isError ? <InlineNotice tone="danger">改动读取失败，请稍后重试。</InlineNotice> : null
      }
      composerReferences={
        <LayerAssistantChips
          state={state}
          targetLayers={targetLayers}
          cutPath={cutPath}
          selection={selection}
          selectionPixels={selectionSummaryValue.pixels}
          {...(onRemoveLayerSelection === undefined ? {} : { onRemoveLayerSelection })}
          {...(onClearCutPath === undefined ? {} : { onClearCutPath })}
          {...(onClearSelection === undefined ? {} : { onClearSelection })}
        />
      }
      {...(cutPathPending ? { composerHint: '点击画布选择前片一侧' } : {})}
      modelSelect={() => (
        <AgentModelSelect
          providers={chat.providers}
          value={chat.model}
          disabled={busy || busyAction !== null}
          onValueChange={chat.setModel}
          onManage={() => navigate('/agents?tab=models')}
        />
      )}
      inputRef={intentRef}
    >
      {displays.map((message, index) => {
        const retryTarget = displays
          .slice(0, index)
          .reverse()
          .find((candidate) => candidate.role === 'user')
        return (
          <ChatMessage
            key={message.id}
            align={message.role === 'user' ? 'end' : 'start'}
            {...(message.role === 'assistant' ? { author: '图层助手' } : {})}
            actions={
              message.role === 'user' ? (
                <MessageActions role="user" text={message.text} onResend={(text) => start(text)} />
              ) : (
                <MessageActions
                  role="assistant"
                  text={message.text}
                  {...(retryTarget === undefined ? {} : { onRetry: () => start(retryTarget.text) })}
                />
              )
            }
          >
            {message.text}
          </ChatMessage>
        )
      })}
      {displays.length === 0 && assistantLine !== null ? (
        <ChatMessage align="start" author="图层助手">
          <span data-testid="layer-assistant-line">{assistantLine}</span>
        </ChatMessage>
      ) : null}
      {runId !== null ? (
        <AgentRunPanel
          runId={runId}
          title="图层助手运行"
          name="图层助手"
          answer={runAnswer}
          {...(answerActions === undefined ? {} : { answerActions })}
          onRunStatusChange={handleRunStatusChange}
        />
      ) : null}
      {candidates.map((candidate) => (
        <LayerCandidateCard
          key={candidate.id}
          candidate={candidate}
          document={document}
          currentState={state}
          busy={busy || busyAction !== null}
          dirty={dirty}
          selected={selectedCandidate?.id === candidate.id}
          onPreview={preview}
          onAccept={onAcceptCandidate}
          onReject={onRejectCandidate}
          onRefine={refine}
        />
      ))}
    </AgentChat>
  )
}
