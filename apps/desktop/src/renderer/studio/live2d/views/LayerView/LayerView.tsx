import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  Dialog,
  ImageFrame,
  InlineNotice,
  Select,
  StatusPill,
  Thumbnail,
  WorkbenchLayout,
  useNotification,
  type StatusTone
} from '@agent2live/design-system'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentItem,
  type Live2DLayerRole
} from '@agent2live/contracts'
import { listArtVersions, queryKeys, type ArtVersionDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import { live2dKeys } from '../../api/keys'
import {
  acceptEditRun,
  interruptAgentRun,
  rejectEditRun,
  setLive2DStage,
  startLayerPsdImport,
  startSeeThroughRun
} from '../../api/mutations'
import {
  getAgentRun,
  getLive2DDocument,
  getLive2DProject,
  getLive2DVersion,
  listLayerCandidates,
  listLayerRuns,
  listLive2DDocuments
} from '../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../api/types'
import { agentRunRefetchInterval } from '../../agents/useAgentRun'
import {
  AgentRunPanel,
  LayerMethodDialog,
  LayerReviewCanvas,
  LayerThumbnailStrip,
  PsdImportControl,
  type LayerMethodInput,
  type LayerPreviewMode
} from '../../components'
import { live2dHref } from '../../view-state'
import {
  candidateAcceptBlockReason,
  candidateLayerState,
  candidateSource,
  candidateSourceLabel,
  layerAcceptHref,
  layerCandidatePreviews,
  layerDocumentState,
  layerDocumentView,
  layerPageState,
  layerRoleLabel,
  layerStageFacts,
  layerSummary,
  LAYER_CANDIDATE_STATUS_LABELS,
  LAYER_PAGE_PHASE_LABELS,
  preparationLayerReadyAssetId,
  preparationUsesSourceDirectly,
  restoredLayerRun,
  type LayerActiveRun,
  type LayerCandidateSummary,
  type LayerPagePhase,
  type LayerStageFacts
} from './layer-view'
import styles from './LayerView.module.scss'

export interface LayerViewProps {
  characterId: string
  projectId: string
  versionId: string
  versionNumber?: number
  /** 顶栏状态跟随分解/失败切换，未运行时回落到图层文档的通用保存态。 */
  onStatusChange?: (label: string | null) => void
}

interface ActiveLayerRun extends LayerActiveRun {
  id: string
  label: string
  createdAt: string
  errorCode: string | null
}

interface LayerInventoryRowProps {
  item: Live2DLayerDocumentItem
  roleCount: number
}

interface LayerInventoryCardProps {
  items: readonly Live2DLayerDocumentItem[]
  loading: boolean
  failed: boolean
  onlyVisible: boolean
  onToggleFilter(): void
}

interface LayerCompositionRowProps {
  id: string
  label: string
  value: string
  status: string
  tone: StatusTone
}

interface LayerCompositionCheckProps {
  facts: LayerStageFacts
  summary: LayerCandidateSummary | null
  hasCompositePreview: boolean
  loading: boolean
  failed: boolean
}

interface LayerCandidateRowProps {
  candidate: Live2DEditRunDto
  currentLayerDocument: Live2DDocumentDto | null
  busy: boolean
  onReject(runId: string): void
}

interface LayerCandidateBarProps {
  candidates: readonly Live2DEditRunDto[]
  selected: Live2DEditRunDto
  currentLayerDocument: Live2DDocumentDto | null
  busy: boolean
  onSelect(runId: string): void
  onReject(runId: string): void
}

/** 服务端收尾在一百毫秒级轮询内写入候选；给收尾留出时间再判定“完成但没有候选”。 */
const CANDIDATE_SETTLE_DELAY_MS = 1_500

const PHASE_TONES: Record<LayerPagePhase, StatusTone> = {
  empty: 'neutral',
  uploading: 'accent',
  decomposing: 'accent',
  preview_ready: 'success',
  blocked: 'warning',
  failed: 'danger'
}

const CANDIDATE_STATUS_TONES: Record<Live2DEditRunDto['status'], StatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}

const COMPOSITE_ERROR_THRESHOLD_PERCENT = 2

const INVENTORY_SKELETON_COUNT = 8

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000
  return seconds >= 10 ? `${String(Math.round(seconds))} 秒` : `${seconds.toFixed(1)} 秒`
}

function versionLabel(version: string | null): string {
  if (version === null) return '—'
  return /^\d+$/.test(version) ? `第 ${version} 版` : version
}

function decomposerLabel(facts: LayerStageFacts): string {
  return `分解器 ${versionLabel(facts.providerVersion)}`
}

function featherLabel(facts: LayerStageFacts): string {
  if (facts.feather !== null) return `羽化 ${String(facts.feather)}`
  if (facts.featherPx !== null) return `羽化 ${String(facts.featherPx)}px`
  return '羽化 —'
}

function minLayerAreaLabel(facts: LayerStageFacts): string {
  return facts.minLayerAreaPx2 === null ? '最小层面积 —' : `最小层面积 ${String(facts.minLayerAreaPx2)}px²`
}

function compositionExceeded(facts: LayerStageFacts): boolean {
  return (
    facts.compositeErrorPercent !== null && facts.compositeErrorPercent > COMPOSITE_ERROR_THRESHOLD_PERCENT
  )
}

function percentLabel(value: number): string {
  return `${String(value)}%`
}

const LayerCandidateRow: React.FC<LayerCandidateRowProps> = ({
  candidate,
  currentLayerDocument,
  busy,
  onReject
}) => {
  const summary = layerSummary(candidate.candidateState)
  const blockReason =
    candidate.status === 'preview_ready' ? candidateAcceptBlockReason(candidate, currentLayerDocument) : null
  return (
    <div
      className={styles.candidateRow}
      data-testid={`layer-candidate-${candidate.id}`}
      data-status={candidate.status}
      data-selected="true"
    >
      <span className={styles.candidateSource}>{candidateSourceLabel(candidateSource(candidate))}</span>
      <StatusPill
        label={LAYER_CANDIDATE_STATUS_LABELS[candidate.status]}
        tone={CANDIDATE_STATUS_TONES[candidate.status]}
      />
      <span className={styles.candidateMeta}>
        {summary === null ? '内容无法读取' : `${String(summary.layerCount)} 层`}
      </span>
      <Button size="sm" variant="quiet" disabled={busy} onClick={() => onReject(candidate.id)}>
        拒绝候选
      </Button>
      {summary !== null && summary.rolesMissing.length > 0 ? (
        <p className={styles.candidateReason}>
          缺少必需角色：{summary.rolesMissing.map((role) => layerRoleLabel(role)).join('、')}
        </p>
      ) : null}
      {blockReason !== null ? <p className={styles.candidateReason}>{blockReason}</p> : null}
    </div>
  )
}

/**
 * 候选条只在多候选或当前候选不可采用时出现；设计稿的常规单候选状态
 * 不显示候选选择，采用动作只保留下方操作条一处。
 */
const LayerCandidateBar: React.FC<LayerCandidateBarProps> = ({
  candidates,
  selected,
  currentLayerDocument,
  busy,
  onSelect,
  onReject
}) => {
  return (
    <section className={styles.candidateBar} aria-label="图层候选" data-testid="layer-candidate-bar">
      {candidates.length > 1 ? (
        <div className={styles.candidateToolbar} data-testid="layer-candidate-list">
          <span className={styles.candidateLabel}>候选</span>
          <Select aria-label="选择图层候选" value={selected.id} onValueChange={(value) => onSelect(value)}>
            {candidates.map((candidate) => {
              const summary = layerSummary(candidate.candidateState)
              return (
                <option key={candidate.id} value={candidate.id}>
                  {candidateSourceLabel(candidateSource(candidate))} ·{' '}
                  {LAYER_CANDIDATE_STATUS_LABELS[candidate.status]}
                  {summary === null ? '' : ` · ${String(summary.layerCount)} 层`}
                </option>
              )
            })}
          </Select>
        </div>
      ) : null}
      <LayerCandidateRow
        candidate={selected}
        currentLayerDocument={currentLayerDocument}
        busy={busy}
        onReject={onReject}
      />
    </section>
  )
}

const LayerInventoryRow: React.FC<LayerInventoryRowProps> = ({ item, roleCount }) => {
  const { url, isLoading } = useAssetUrl(item.previewAssetId)
  return (
    <li className={styles.layerRow} data-testid="layer-inventory-row">
      <ImageFrame className={styles.layerThumb}>
        {isLoading ? (
          <span className={styles.layerThumbPlaceholder}>…</span>
        ) : url !== null ? (
          <Thumbnail className={styles.layerThumbImage} src={url} alt={item.name} />
        ) : (
          <span className={styles.layerThumbPlaceholder}>—</span>
        )}
      </ImageFrame>
      <span className={styles.layerName} title={item.name}>
        {item.name}
      </span>
      {roleCount > 1 ? (
        <span className={styles.layerCount} title={`同角色 ${String(roleCount)} 层`}>
          {roleCount}
        </span>
      ) : null}
      <span
        className={styles.stateDot}
        data-visible={item.visible ? 'true' : 'false'}
        data-testid="layer-inventory-visibility"
        role="img"
        aria-label={item.visible ? '可见' : '隐藏'}
      />
      <span
        className={styles.lockIcon}
        data-locked={item.locked ? 'true' : 'false'}
        data-testid="layer-inventory-lock"
        role="img"
        aria-label={item.locked ? '已锁定' : '未锁定'}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect
            x="3"
            y="7"
            width="10"
            height="7"
            rx="1.5"
            fill={item.locked ? 'currentColor' : 'none'}
            stroke="currentColor"
            strokeWidth="1.2"
          />
          <path
            d="M5 7V5a3 3 0 0 1 6 0v2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>
      </span>
    </li>
  )
}

/** 图层清单来自当前候选的文档条目；文件夹层级不在图层文档中，因此只展示可证明的计数。 */
const LayerInventoryCard: React.FC<LayerInventoryCardProps> = ({
  items,
  loading,
  failed,
  onlyVisible,
  onToggleFilter
}) => {
  const roleCounts = React.useMemo(() => {
    const counts = new Map<Live2DLayerRole, number>()
    for (const item of items) counts.set(item.role, (counts.get(item.role) ?? 0) + 1)
    return counts
  }, [items])
  const blankLayers = items.filter(
    (item) => item.bbox[2] <= item.bbox[0] || item.bbox[3] <= item.bbox[1]
  ).length
  const visibleItems = onlyVisible ? items.filter((item) => item.visible) : items
  const countLabel = loading ? '计算中' : `${String(items.length)} 层`
  const footer = loading
    ? '图层 — · 文件夹 — · 空白层 —'
    : failed
      ? '图层 0 · 文件夹 0 · 空白层 0'
      : `图层 ${String(items.length)} · 文件夹 — · 空白层 ${String(blankLayers)}`

  return (
    <section
      className={`${styles.card} ${styles.inventoryCard}`}
      aria-label="图层清单"
      data-testid="layer-inventory"
    >
      <header className={styles.cardHeader}>
        <div className={styles.cardHeading}>
          <h2 className={styles.cardTitle}>图层清单</h2>
          <span className={styles.cardCount} data-testid="layer-inventory-count">
            {countLabel}
          </span>
        </div>
        <Button
          size="sm"
          variant="secondary"
          aria-pressed={onlyVisible}
          disabled={loading || failed || items.length === 0}
          onClick={onToggleFilter}
        >
          筛选
        </Button>
      </header>
      {loading ? (
        <ul className={styles.layerRows} aria-hidden="true">
          {Array.from({ length: INVENTORY_SKELETON_COUNT }, (_, index) => (
            <li key={index} className={styles.layerSkeleton} data-testid="layer-inventory-skeleton" />
          ))}
        </ul>
      ) : failed ? (
        <div className={styles.cardBody}>
          <div className={styles.emptyBlock}>
            <p className={styles.emptyTitle}>分解没有返回图层</p>
            <p className={styles.muted}>清单为空时不能采用，也不能进图层工作台。</p>
          </div>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className={styles.cardBody}>
          <p className={styles.muted}>还没有图层清单。</p>
        </div>
      ) : (
        <ul className={styles.layerRows}>
          {visibleItems.map((item) => (
            <LayerInventoryRow key={item.id} item={item} roleCount={roleCounts.get(item.role) ?? 1} />
          ))}
        </ul>
      )}
      <p className={styles.inventoryFooter} data-testid="layer-inventory-footer">
        {footer}
      </p>
    </section>
  )
}

const LayerCompositionRow: React.FC<LayerCompositionRowProps> = ({ id, label, value, status, tone }) => {
  return (
    <div className={styles.checkRow} data-testid={`layer-composition-row-${id}`}>
      <span className={styles.checkLabel}>{label}</span>
      <span className={styles.checkValue}>{value}</span>
      <StatusPill label={status} tone={tone} />
    </div>
  )
}

const LayerCompositionCheck: React.FC<LayerCompositionCheckProps> = ({
  facts,
  summary,
  hasCompositePreview,
  loading,
  failed
}) => {
  const noContent = failed || (!loading && summary === null)
  const exceeded = compositionExceeded(facts)
  const missingRisk = facts.missingRiskRegions ?? summary?.rolesMissing.length ?? null
  const badge = loading
    ? { label: '等待分解', tone: 'neutral' as StatusTone }
    : noContent
      ? { label: '没有可校验内容', tone: 'neutral' as StatusTone }
      : exceeded
        ? { label: '误差超阈值', tone: 'danger' as StatusTone }
        : hasCompositePreview
          ? { label: '通过', tone: 'success' as StatusTone }
          : { label: '需修层', tone: 'warning' as StatusTone }
  const compositeValue =
    facts.compositeErrorPercent === null
      ? '—'
      : exceeded
        ? `${percentLabel(facts.compositeErrorPercent)}（阈值 ${String(COMPOSITE_ERROR_THRESHOLD_PERCENT)}%）`
        : percentLabel(facts.compositeErrorPercent)
  const note = loading
    ? '图层出来之后才会算合成误差与缺失风险。'
    : noContent
      ? '图层为空，合成误差与缺失风险都算不出来。'
      : exceeded
        ? (facts.compositionNote ?? '合成误差超过阈值，采用后仍需在图层工作台修层。')
        : '被遮挡的后层不用在这一页补，进图层工作台用选区补更快。'

  return (
    <section
      className={`${styles.card} ${styles.checkCard}`}
      aria-label="合成检查"
      data-testid="layer-composition-check"
    >
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>合成检查</h2>
        <span data-testid="layer-composition-status">
          <StatusPill label={badge.label} tone={badge.tone} />
        </span>
      </header>
      <div className={styles.cardBody}>
        {loading || noContent ? (
          <InlineNotice tone="info">{note}</InlineNotice>
        ) : (
          <>
            <div className={styles.checkRows}>
              <LayerCompositionRow
                id="composite"
                label="合成误差"
                value={compositeValue}
                status={facts.compositeErrorPercent === null ? '待测' : exceeded ? '超阈值' : '通过'}
                tone={facts.compositeErrorPercent === null ? 'neutral' : exceeded ? 'danger' : 'success'}
              />
              <LayerCompositionRow
                id="missing"
                label="缺失风险"
                value={missingRisk === null ? '—' : `${String(missingRisk)} 处`}
                status={missingRisk === null ? '待测' : missingRisk > 0 ? '需修层' : '通过'}
                tone={missingRisk === null ? 'neutral' : missingRisk > 0 ? 'warning' : 'success'}
              />
              <LayerCompositionRow
                id="occluded"
                label="被遮挡区域"
                value={facts.occludedRegions === null ? '—' : `${String(facts.occludedRegions)} 处`}
                status={
                  facts.occludedRegions === null ? '待测' : facts.occludedRegions > 0 ? '需修层' : '通过'
                }
                tone={
                  facts.occludedRegions === null
                    ? 'neutral'
                    : facts.occludedRegions > 0
                      ? 'warning'
                      : 'success'
                }
              />
            </div>
            <InlineNotice tone={exceeded ? 'danger' : 'info'}>{note}</InlineNotice>
          </>
        )}
      </div>
    </section>
  )
}

export const LayerView: React.FC<LayerViewProps> = ({
  characterId,
  projectId,
  versionId,
  versionNumber,
  onStatusChange
}) => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { notify } = useNotification()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [uploading, setUploading] = React.useState(false)
  const [activeRun, setActiveRun] = React.useState<ActiveLayerRun | null>(null)
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
  const [previewMode, setPreviewMode] = React.useState<LayerPreviewMode>('composite')
  const [onlyVisibleLayers, setOnlyVisibleLayers] = React.useState(false)
  const [psdDialogOpen, setPsdDialogOpen] = React.useState(false)
  const [clock, setClock] = React.useState<number>(() => Date.now())
  const [methodOpen, setMethodOpen] = React.useState(false)
  const [methodBusy, setMethodBusy] = React.useState(false)
  const [methodError, setMethodError] = React.useState<string | null>(null)

  const documentsQuery = useQuery({
    queryKey: live2dKeys.documents(versionId),
    queryFn: ({ signal }) => listLive2DDocuments(versionId, signal)
  })
  const preparationDocumentId =
    documentsQuery.data?.find((candidate) => candidate.kind === 'preparation')?.id ?? ''
  const layersDocumentId = documentsQuery.data?.find((candidate) => candidate.kind === 'layers')?.id ?? ''
  const preparationQuery = useQuery({
    queryKey: live2dKeys.document(preparationDocumentId),
    queryFn: ({ signal }) => getLive2DDocument(preparationDocumentId, signal),
    enabled: preparationDocumentId.length > 0
  })
  const layersQuery = useQuery({
    queryKey: live2dKeys.document(layersDocumentId),
    queryFn: ({ signal }) => getLive2DDocument(layersDocumentId, signal),
    enabled: layersDocumentId.length > 0
  })
  const candidatesQuery = useQuery({
    queryKey: live2dKeys.layerCandidates(versionId),
    queryFn: ({ signal }) => listLayerCandidates(versionId, signal)
  })
  const layerRunsQuery = useQuery({
    queryKey: live2dKeys.layerRuns(versionId),
    queryFn: ({ signal }) => listLayerRuns(versionId, signal)
  })
  const versionQuery = useQuery({
    queryKey: live2dKeys.version(versionId),
    queryFn: ({ signal }) => getLive2DVersion(versionId, signal)
  })
  const projectQuery = useQuery({
    queryKey: live2dKeys.project(projectId),
    queryFn: ({ signal }) => getLive2DProject(projectId, signal)
  })
  const artProjectId = projectQuery.data?.artProjectId ?? ''
  const artVersionsQuery = useQuery({
    queryKey: queryKeys.artVersions(artProjectId),
    queryFn: ({ signal }) => listArtVersions(artProjectId, signal),
    enabled: artProjectId.length > 0
  })

  const preparationDoc: Live2DDocumentDto | null = preparationQuery.data ?? null
  const layersDocument: Live2DDocumentDto | null = layersQuery.data ?? null
  const candidates = candidatesQuery.data ?? []
  const restoredRun = React.useMemo(() => restoredLayerRun(layerRunsQuery.data ?? []), [layerRunsQuery.data])
  const currentRun: ActiveLayerRun | null = activeRun ?? restoredRun
  // 上传后本地状态只有 queued；运行面板只在等待态挂载，页面必须自己按运行 id 对账终态。
  const observedRunId = activeRun?.id ?? restoredRun?.id ?? null
  const observedRunQuery = useQuery({
    queryKey: live2dKeys.agentRun(observedRunId ?? ''),
    queryFn: ({ signal }) => getAgentRun(observedRunId ?? '', signal),
    enabled: observedRunId !== null,
    refetchInterval: (query) => agentRunRefetchInterval(query.state.data?.status)
  })
  const sourceArt: ArtVersionDto | null =
    artVersionsQuery.data?.find((candidate) => candidate.id === versionQuery.data?.sourceArtVersionId) ?? null
  const layerReadyAssetId =
    preparationLayerReadyAssetId(preparationDoc) ??
    (preparationUsesSourceDirectly(preparationDoc) ? (sourceArt?.artworkAssetId ?? null) : null)
  const effectiveActiveRun: LayerActiveRun | null = uploading
    ? { kind: 'psd_import', status: 'running' }
    : currentRun === null
      ? null
      : { kind: currentRun.kind, status: currentRun.status }
  const documentLayerState = React.useMemo(() => layerDocumentState(layersDocument), [layersDocument])
  const phase = layerPageState({
    preparationDoc,
    candidates,
    activeRun: effectiveActiveRun,
    layersDocument
  })
  const topbarStatus = uploading
    ? '导入中'
    : phase === 'decomposing'
      ? '分解中'
      : phase === 'failed'
        ? '图层文档未建立'
        : null

  React.useEffect(() => {
    onStatusChange?.(topbarStatus)
  }, [onStatusChange, topbarStatus])

  React.useEffect(() => {
    return () => onStatusChange?.(null)
  }, [onStatusChange])
  const selectedCandidate = React.useMemo(() => {
    const explicit = candidates.find((candidate) => candidate.id === selectedRunId)
    return explicit ?? candidates[0] ?? null
  }, [candidates, selectedRunId])
  // 直接写入的文档没有候选行；画布直接投影当前文档内容，页面不再依赖候选来表达“已有图层”。
  const documentView = React.useMemo(
    () =>
      layersDocument === null || documentLayerState === null
        ? null
        : layerDocumentView(layersDocument, documentLayerState),
    [documentLayerState, layersDocument]
  )
  const selectedViewCandidate = React.useMemo(() => {
    if (selectedCandidate === null) return documentView
    if (selectedCandidate.status !== 'accepted' || layersDocument === null) return selectedCandidate
    return { ...selectedCandidate, candidateState: layersDocument.state, afterAssetIds: [] }
  }, [documentView, layersDocument, selectedCandidate])
  const selectedSummary =
    selectedViewCandidate === null ? null : layerSummary(selectedViewCandidate.candidateState)
  const selectedPreviews =
    selectedViewCandidate === null ? null : layerCandidatePreviews(selectedViewCandidate)
  const selectedItems =
    selectedViewCandidate === null ? [] : (candidateLayerState(selectedViewCandidate)?.items ?? [])
  // 文档自下而上保存，清单与缩略条按画面叠放顺序自上而下展示，与 PSD 工作台保持一致。
  const displayItems = React.useMemo(() => [...selectedItems].reverse(), [selectedItems])
  const activeEditRun =
    currentRun === null
      ? null
      : (candidates.find((candidate) => candidate.agentRunId === currentRun.id) ?? null)
  const controlsDisabled =
    uploading || busy !== null || (currentRun !== null && !isTerminalRunStatus(currentRun.status))
  const activeRunRunning = currentRun !== null && !isTerminalRunStatus(currentRun.status)
  const stageFacts = layerStageFacts(layersDocument, selectedViewCandidate)
  const exceeded = compositionExceeded(stageFacts)
  // 采用只针对候选；直接写入的文档已经生效，没有需要审查的候选。
  const acceptBlockReason =
    selectedCandidate === null ? null : candidateAcceptBlockReason(selectedCandidate, layersDocument)
  const candidateReady =
    selectedCandidate !== null &&
    (selectedCandidate.status === 'accepted' ||
      (selectedCandidate.status === 'preview_ready' && acceptBlockReason === null))
  const showCandidateBar = selectedCandidate !== null && (candidates.length > 1 || !candidateReady)

  React.useEffect(() => {
    if (!activeRunRunning) return
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [activeRunRunning])

  const refreshLayerData = React.useCallback(async (): Promise<void> => {
    const tasks: Array<Promise<unknown>> = [
      queryClient.invalidateQueries({ queryKey: live2dKeys.layerCandidates(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.layerRuns(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.version(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) })
    ]
    if (layersDocumentId.length > 0) {
      tasks.push(queryClient.invalidateQueries({ queryKey: live2dKeys.document(layersDocumentId) }))
    }
    await Promise.all(tasks)
  }, [layersDocumentId, queryClient, versionId])

  /** 图层写入后的共同落点：推进版本阶段并打开 PSD 修层页；直接导入与采用候选共用。 */
  const openPsdStage = React.useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) })
    await queryClient.invalidateQueries({ queryKey: live2dKeys.version(versionId) })
    const version = await getLive2DVersion(versionId)
    await setLive2DStage(versionId, 'psd', version.rowVersion)
    navigate(layerAcceptHref({ characterId, projectId, versionId }))
  }, [characterId, navigate, projectId, queryClient, versionId])

  const runAction = async (action: string, operation: () => Promise<void>): Promise<boolean> => {
    setBusy(action)
    try {
      await operation()
      return true
    } catch (error) {
      notify({
        tone: 'danger',
        title: action === 'accept' ? '采用候选失败' : action === 'reject' ? '拒绝候选失败' : '操作失败',
        message: failureText(error)
      })
      return false
    } finally {
      setBusy(null)
    }
  }

  const handleRunStatusChange = React.useCallback(
    (runId: string, status: AgentRunStatus): void => {
      setActiveRun((current) => {
        if (current === null) {
          const restored = restoredLayerRun(layerRunsQuery.data ?? [])
          if (restored === null || restored.id !== runId) return current
          return restored.status === status ? { ...restored } : { ...restored, status }
        }
        return current.id === runId && current.status !== status ? { ...current, status } : current
      })
    },
    [layerRunsQuery.data]
  )

  const observedRunStatus = observedRunQuery.data?.status
  const observedRunKind = currentRun?.kind ?? null
  const reportedRunRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (observedRunId === null || observedRunStatus === undefined) return
    handleRunStatusChange(observedRunId, observedRunStatus)
  }, [observedRunId, observedRunStatus, handleRunStatusChange])

  const continueToPsd = (): void => {
    void runAction('open-psd', openPsdStage)
  }

  // 导入直接写文档，运行完成即进入修层页；分解候选由服务端收尾写入，留出收尾时间再判定是否真的没有候选。
  React.useEffect(() => {
    if (observedRunId === null || observedRunStatus === undefined || observedRunKind === null) return
    if (!isTerminalRunStatus(observedRunStatus)) return
    const reportKey = `${observedRunId}:${observedRunStatus}`
    if (reportedRunRef.current === reportKey) return
    reportedRunRef.current = reportKey
    void queryClient.invalidateQueries({ queryKey: live2dKeys.layerCandidates(versionId) })
    void queryClient.invalidateQueries({ queryKey: live2dKeys.layerRuns(versionId) })
    if (observedRunStatus !== 'completed') return
    if (observedRunKind === 'psd_import') {
      void openPsdStage().catch((error: unknown) => {
        notify({
          tone: 'danger',
          title: 'PSD 已导入，但进入修层页失败',
          message: failureText(error)
        })
      })
      return
    }
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const items = await queryClient.fetchQuery({
            queryKey: live2dKeys.layerCandidates(versionId),
            queryFn: ({ signal }) => listLayerCandidates(versionId, signal)
          })
          if (items.some((item) => item.agentRunId === observedRunId)) return
          notify({
            tone: 'warning',
            title: '自动分解完成但没有生成候选',
            message: '运行结果没有写进候选列表；请重试或查看运行记录。'
          })
        } catch {
          // 候选刷新失败由查询自身的重试与错误提示承担，这里不叠加第二条提示。
        }
      })()
    }, CANDIDATE_SETTLE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [observedRunId, observedRunStatus, observedRunKind, queryClient, versionId, notify, openPsdStage])

  const uploadPsd = async (file: File, signal: AbortSignal): Promise<void> => {
    setUploading(true)
    try {
      const started = await startLayerPsdImport(versionId, file, { signal })
      setActiveRun({
        id: started.agentRunId,
        kind: 'psd_import',
        label: `PSD 导入 · ${file.name}`,
        status: 'queued',
        createdAt: new Date().toISOString(),
        errorCode: null
      })
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerCandidates(versionId) })
    } finally {
      setUploading(false)
    }
  }

  const startSeeThrough = (input: LayerMethodInput): void => {
    setMethodBusy(true)
    setMethodError(null)
    void startSeeThroughRun(versionId, input)
      .then(async (started) => {
        setActiveRun({
          id: started.agentRunId,
          kind: 'see_through',
          label: 'See-through 分解',
          status: 'queued',
          createdAt: new Date().toISOString(),
          errorCode: null
        })
        setMethodOpen(false)
        await queryClient.invalidateQueries({ queryKey: live2dKeys.layerCandidates(versionId) })
      })
      .catch((error: unknown) => {
        const message = failureText(error)
        setMethodError(message)
        if (!methodOpen) notify({ tone: 'danger', title: '自动分解启动失败', message })
      })
      .finally(() => {
        setMethodBusy(false)
      })
  }

  const accept = (runId: string): void => {
    if (layersDocument === null) return
    const candidate = candidates.find((entry) => entry.id === runId)
    if (candidate === undefined) return
    const blockReason = candidateAcceptBlockReason(candidate, layersDocument)
    if (blockReason !== null) {
      notify({ tone: 'warning', title: '还不能采用候选', message: blockReason })
      return
    }
    void runAction('accept', async () => {
      await acceptEditRun(layersDocument.id, runId, layersDocument.rowVersion)
      await refreshLayerData()
      await openPsdStage()
    })
  }

  const acceptSelected = (): void => {
    if (selectedCandidate === null) return
    accept(selectedCandidate.id)
  }

  const reject = (runId: string): void => {
    if (layersDocument === null) return
    void runAction('reject', async () => {
      await rejectEditRun(layersDocument.id, runId)
      await refreshLayerData()
    })
  }

  const cancelRun = (): void => {
    if (currentRun === null) return
    void runAction('interrupt', async () => {
      await interruptAgentRun(currentRun.id)
      await refreshLayerData()
    })
  }

  const openMethodDialog = (): void => {
    setMethodError(null)
    setMethodOpen(true)
  }

  const focusPsdImport = (): void => {
    setPsdDialogOpen(true)
  }

  if (documentsQuery.isPending || candidatesQuery.isPending) {
    return <StudioLoading label="正在加载图层工作台…" />
  }
  if (documentsQuery.isError) {
    return (
      <StudioError
        error={documentsQuery.error}
        onRetry={() => {
          void documentsQuery.refetch()
        }}
      />
    )
  }
  if (candidatesQuery.isError) {
    return (
      <StudioError
        error={candidatesQuery.error}
        onRetry={() => {
          void candidatesQuery.refetch()
        }}
      />
    )
  }
  if (preparationDocumentId.length > 0 && preparationQuery.isPending) {
    return <StudioLoading label="正在加载准备文档…" />
  }
  if (layersDocumentId.length > 0 && layersQuery.isPending) {
    return <StudioLoading label="正在加载图层文档…" />
  }
  if (preparationQuery.isError) {
    return (
      <StudioError
        error={preparationQuery.error}
        onRetry={() => {
          void preparationQuery.refetch()
        }}
      />
    )
  }
  if (layersQuery.isError) {
    return (
      <StudioError
        error={layersQuery.error}
        onRetry={() => {
          void layersQuery.refetch()
        }}
      />
    )
  }

  const preparationHref = live2dHref({ characterId, projectId, versionId, stage: 'prepare' })
  const runStartedAt = currentRun === null ? Number.NaN : Date.parse(currentRun.createdAt)
  const runElapsedMs = Number.isFinite(runStartedAt) ? Math.max(0, clock - runStartedAt) : null
  const runElapsedLabel = runElapsedMs === null ? null : formatDuration(runElapsedMs)
  const sourceArtVersion = versionQuery.data?.sourceArtVersionNumber ?? null
  const canvasSize =
    stageFacts.width !== null && stageFacts.height !== null
      ? `${String(stageFacts.width)} × ${String(stageFacts.height)}`
      : '—'
  const inventoryLoading = activeRunRunning && selectedItems.length === 0
  const inventoryFailed = phase === 'failed'
  // 中间卡片同一时刻只呈现一个状态：分解方式入口，或候选/进度画布。
  const showMethodEntry =
    documentView === null && selectedCandidate === null && (phase === 'empty' || phase === 'blocked')
  const documentOnly = selectedCandidate === null && documentView !== null
  const showRunPanel =
    currentRun !== null && (currentRun.status === 'waiting_approval' || currentRun.status === 'waiting_user')
  const failureSummary =
    currentRun?.errorCode === 'LIVE2D_DECOMPOSE_UNAVAILABLE' ? '分解服务不可用' : '分解失败'
  const baseSummary: string[] = []
  if (selectedSummary !== null) baseSummary.push(`${String(selectedSummary.layerCount)} 层`)
  else if (selectedCandidate !== null) baseSummary.push('候选内容无法读取')
  else baseSummary.push('还没有图层文档')
  if (exceeded && stageFacts.compositeErrorPercent !== null) {
    baseSummary.push(`合成误差 ${percentLabel(stageFacts.compositeErrorPercent)}`)
    baseSummary.push('采用后仍需在图层工作台修层')
  } else if (stageFacts.compositeErrorPercent !== null) {
    baseSummary.push(`合成误差 ${percentLabel(stageFacts.compositeErrorPercent)}`)
    if (acceptBlockReason === null) baseSummary.push('采用后解锁图层工作台')
  }
  if (acceptBlockReason !== null && phase !== 'failed' && selectedCandidate?.status !== 'accepted') {
    baseSummary.push(acceptBlockReason)
  }
  const actionStatus =
    uploading || phase === 'uploading'
      ? '正在上传 PSD…'
      : busy !== null
        ? '正在处理…'
        : activeRunRunning
          ? `正在自动分解${runElapsedLabel === null ? '' : ` · 已用时 ${runElapsedLabel}`} · 可以离开，任务在后台继续`
          : phase === 'failed'
            ? `${failureSummary} · 已保留错误记录，可以重试或直接导入`
            : baseSummary.join(' · ')

  return (
    <>
      <WorkbenchLayout
        layout="cards"
        inspectorSize="336px"
        inspector={
          <div className={styles.inspector}>
            <LayerInventoryCard
              items={displayItems}
              loading={inventoryLoading}
              failed={inventoryFailed}
              onlyVisible={onlyVisibleLayers}
              onToggleFilter={() => setOnlyVisibleLayers((current) => !current)}
            />
            <LayerCompositionCheck
              facts={stageFacts}
              summary={selectedSummary}
              hasCompositePreview={selectedPreviews?.compositeAssetId != null || selectedItems.length > 0}
              loading={inventoryLoading}
              failed={inventoryFailed}
            />
          </div>
        }
        actionBar={
          <ActionBar
            busy={busy !== null || uploading}
            status={<span data-testid="layer-action-status">{actionStatus}</span>}
          >
            {activeRunRunning && currentRun !== null ? (
              <>
                <Button variant="secondary" disabled={busy !== null} onClick={cancelRun}>
                  取消分解
                </Button>
                <Button variant="secondary" disabled={uploading || busy !== null} onClick={focusPsdImport}>
                  导入自己的 PSD
                </Button>
              </>
            ) : phase === 'failed' ? (
              <>
                <Button
                  variant="secondary"
                  disabled={layerReadyAssetId === null || controlsDisabled}
                  onClick={openMethodDialog}
                >
                  重新分层
                </Button>
                <Button variant="primary" onClick={focusPsdImport}>
                  导入自己的 PSD
                </Button>
              </>
            ) : documentOnly ? (
              <>
                <Button asChild variant="quiet">
                  <Link to={preparationHref}>返回立绘准备</Link>
                </Button>
                <Button variant="secondary" disabled={controlsDisabled} onClick={focusPsdImport}>
                  导入自己的 PSD
                </Button>
                <Button variant="primary" disabled={controlsDisabled} onClick={continueToPsd}>
                  进入图层修层
                </Button>
              </>
            ) : exceeded ? (
              <>
                <Button
                  variant="secondary"
                  disabled={layerReadyAssetId === null || controlsDisabled}
                  onClick={openMethodDialog}
                >
                  重新分层
                </Button>
                <Button
                  variant="primary"
                  disabled={controlsDisabled || acceptBlockReason !== null}
                  onClick={acceptSelected}
                >
                  采用这套图层
                </Button>
              </>
            ) : (
              <>
                <Button asChild variant="quiet">
                  <Link to={preparationHref}>返回立绘准备</Link>
                </Button>
                <Button variant="secondary" disabled={controlsDisabled} onClick={focusPsdImport}>
                  导入自己的 PSD
                </Button>
                <Button
                  variant="primary"
                  disabled={controlsDisabled || acceptBlockReason !== null}
                  onClick={acceptSelected}
                >
                  采用这套图层
                </Button>
              </>
            )}
          </ActionBar>
        }
      >
        <div className={styles.page} data-testid="layer-page" data-state={phase}>
          <div className={styles.factsRow} data-testid="layer-facts-row">
            <span className={`${styles.fact} ${styles.factTag}`} data-testid="layer-fact-size">
              {canvasSize}
            </span>
            <span className={`${styles.fact} ${styles.factTag}`} data-testid="layer-fact-decomposer">
              {decomposerLabel(stageFacts)}
            </span>
            <span className={`${styles.fact} ${styles.factTag}`} data-testid="layer-fact-feather">
              {featherLabel(stageFacts)}
            </span>
            <span className={`${styles.fact} ${styles.factTag}`} data-testid="layer-fact-min-area">
              {minLayerAreaLabel(stageFacts)}
            </span>
            <div className={styles.factActions}>
              {activeRunRunning && runElapsedLabel !== null ? (
                <span className={styles.elapsed} data-testid="layer-fact-elapsed">
                  已用时 {runElapsedLabel}
                </span>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                disabled={layerReadyAssetId === null || controlsDisabled}
                onClick={openMethodDialog}
              >
                重新分层
              </Button>
            </div>
          </div>

          {showCandidateBar && selectedCandidate !== null ? (
            <LayerCandidateBar
              candidates={candidates}
              selected={selectedCandidate}
              currentLayerDocument={layersDocument}
              busy={busy !== null}
              onSelect={setSelectedRunId}
              onReject={reject}
            />
          ) : null}

          <section className={styles.centerCard} aria-label="图层工作区">
            {showMethodEntry ? (
              <div className={styles.centerImport}>
                {phase === 'empty' ? (
                  <div className={styles.emptyPreparation}>
                    <InlineNotice tone="info">还没有分层用立绘。</InlineNotice>
                    <Button size="sm" onClick={() => navigate(preparationHref)}>
                      去完成立绘准备
                    </Button>
                  </div>
                ) : null}
                <section className={styles.pathBlock} aria-label="生成图层文档">
                  <h2 className={styles.pathTitle}>生成图层文档</h2>
                  <Button size="sm" variant="primary" disabled={controlsDisabled} onClick={openMethodDialog}>
                    选择分解方式
                  </Button>
                </section>
              </div>
            ) : (
              <>
                <LayerReviewCanvas
                  candidate={selectedViewCandidate}
                  running={activeRunRunning}
                  phase={phase}
                  mode={previewMode}
                  sourceAssetId={layerReadyAssetId}
                  failureCode={currentRun?.errorCode ?? null}
                  onModeChange={setPreviewMode}
                  onOpenPreparation={() => navigate(preparationHref)}
                  onImportPsd={focusPsdImport}
                />
                {activeRunRunning || phase === 'failed' || selectedItems.length > 0 ? (
                  <LayerThumbnailStrip
                    items={displayItems}
                    loading={inventoryLoading}
                    failed={inventoryFailed}
                    flaggedRoles={stageFacts.issueLayerRoles}
                  />
                ) : null}
              </>
            )}
          </section>

          {showRunPanel && currentRun !== null ? (
            <AgentRunPanel
              runId={currentRun.id}
              title={currentRun.label}
              editRun={activeEditRun === null ? null : { id: activeEditRun.id, status: activeEditRun.status }}
              onAcceptEditRun={accept}
              onRejectEditRun={reject}
              onRunStatusChange={(status) => handleRunStatusChange(currentRun.id, status)}
            />
          ) : null}
        </div>
      </WorkbenchLayout>

      <Dialog
        open={psdDialogOpen}
        onOpenChange={setPsdDialogOpen}
        title="导入自己的 PSD"
        description="导入会直接写入图层文档，可撤销。"
      >
        <PsdImportControl
          variant="plain"
          showHeading={false}
          disabled={controlsDisabled}
          error={null}
          onUpload={async (file, signal) => {
            await uploadPsd(file, signal)
            setPsdDialogOpen(false)
          }}
        />
      </Dialog>

      <LayerMethodDialog
        open={methodOpen}
        busy={methodBusy}
        error={methodError}
        onCancel={() => setMethodOpen(false)}
        onImportPsd={() => {
          setMethodOpen(false)
          setPsdDialogOpen(true)
        }}
        onStart={startSeeThrough}
      />
    </>
  )
}
