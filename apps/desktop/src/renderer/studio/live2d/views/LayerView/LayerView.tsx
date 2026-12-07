import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Layers } from 'lucide-react'
import {
  ActionBar,
  Button,
  Modal,
  ImageFrame,
  Select,
  StatusPill,
  Thumbnail,
  useNotification,
  type StatusTone
} from '@agent2live/ui-kit'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentItem,
  type Live2DLayerRole
} from '@agent2live/contracts'
import { getAgentRun, interruptAgentRun, listArtVersions, queryKeys, type ArtVersionDto } from '@studio/api'
import { StudioError, StudioLoading, WorkbenchLayout } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import { agentRunRefetchInterval } from '@studio/agent-run'
import { live2dKeys } from '../../api/keys'
import {
  acceptEditRun,
  rejectEditRun,
  setLive2DStage,
  startLayerPsdImport,
  startSeeThroughRun
} from '../../api/mutations'
import {
  getLive2DDocument,
  getLive2DProject,
  getLive2DVersion,
  listLayerCandidates,
  listLayerRuns,
  listLive2DDocuments
} from '../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../api/types'
import {
  AgentRunPanel,
  LayerMethodModal,
  LayerReviewCanvas,
  Live2DStageState,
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
  layerDocumentState,
  layerDocumentView,
  layerPageState,
  layerRoleLabel,
  layerSummary,
  LAYER_CANDIDATE_STATUS_LABELS,
  LAYER_PAGE_PHASE_LABELS,
  preparationLayerReadyAssetId,
  preparationUsesSourceDirectly,
  restoredLayerRun,
  type LayerActiveRun,
  type LayerPagePhase
} from './layer-view'
import styles from './LayerView.module.scss'

export interface LayerViewProps {
  characterId: string
  projectId: string
  versionId: string
  versionNumber?: number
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
  selected: boolean
  onSelect(layerId: string): void
}

interface LayerInventoryCardProps {
  items: readonly Live2DLayerDocumentItem[]
  loading: boolean
  failed: boolean
  selectedLayerId: string | null
  onSelectLayer(layerId: string): void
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

const INVENTORY_SKELETON_COUNT = 8

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000
  return seconds >= 10 ? `${String(Math.round(seconds))} 秒` : `${seconds.toFixed(1)} 秒`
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
        拒绝方案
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
    <section className={styles.candidateBar} aria-label="图层方案" data-testid="layer-candidate-bar">
      {candidates.length > 1 ? (
        <div className={styles.candidateToolbar} data-testid="layer-candidate-list">
          <span className={styles.candidateLabel}>方案</span>
          <Select aria-label="选择图层方案" value={selected.id} onValueChange={(value) => onSelect(value)}>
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

const LayerInventoryRow: React.FC<LayerInventoryRowProps> = ({ item, roleCount, selected, onSelect }) => {
  const { url, isLoading } = useAssetUrl(item.previewAssetId)
  return (
    <li>
      <button
        type="button"
        className={styles.layerRow}
        data-testid="layer-inventory-row"
        data-active={selected ? 'true' : 'false'}
        aria-pressed={selected}
        onClick={() => onSelect(item.id)}
      >
        <ImageFrame className={styles.layerThumb}>
          {isLoading ? (
            <span className={styles.layerThumbPlaceholder}>…</span>
          ) : url !== null ? (
            <Thumbnail className={styles.layerThumbImage} src={url} alt="" />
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
      </button>
    </li>
  )
}

/** 图层清单来自当前候选的文档条目，计数只保留卡片头部一处。 */
const LayerInventoryCard: React.FC<LayerInventoryCardProps> = ({
  items,
  loading,
  failed,
  selectedLayerId,
  onSelectLayer
}) => {
  const roleCounts = React.useMemo(() => {
    const counts = new Map<Live2DLayerRole, number>()
    for (const item of items) counts.set(item.role, (counts.get(item.role) ?? 0) + 1)
    return counts
  }, [items])
  const countLabel = loading ? '计算中' : `${String(items.length)} 层`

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
      ) : items.length === 0 ? (
        <div className={styles.cardBody}>
          <p className={styles.muted}>还没有图层清单。</p>
        </div>
      ) : (
        <ul className={styles.layerRows}>
          {items.map((item) => (
            <LayerInventoryRow
              key={item.id}
              item={item}
              roleCount={roleCounts.get(item.role) ?? 1}
              selected={item.id === selectedLayerId}
              onSelect={onSelectLayer}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

export const LayerView: React.FC<LayerViewProps> = ({ characterId, projectId, versionId, versionNumber }) => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { notify } = useNotification()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [uploading, setUploading] = React.useState(false)
  const [activeRun, setActiveRun] = React.useState<ActiveLayerRun | null>(null)
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
  const [previewMode, setPreviewMode] = React.useState<LayerPreviewMode>('composite')
  const [previewLayerId, setPreviewLayerId] = React.useState<string | null>(null)
  const [psdModalOpen, setPsdModalOpen] = React.useState(false)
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
    queryKey: queryKeys.agentRun(observedRunId ?? ''),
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
  const selectedItems =
    selectedViewCandidate === null ? [] : (candidateLayerState(selectedViewCandidate)?.items ?? [])
  // 文档自下而上保存，清单按画面叠放顺序自上而下展示，与 PSD 工作台保持一致。
  const displayItems = React.useMemo(() => [...selectedItems].reverse(), [selectedItems])
  // 清单选中项只在当前候选仍包含该图层时生效；失效时单层预览回落到第一层。
  const previewLayerValid = previewLayerId !== null && displayItems.some((item) => item.id === previewLayerId)
  const selectedPreviewLayerId = previewLayerValid ? previewLayerId : null
  const selectPreviewLayer = (layerId: string): void => {
    setPreviewLayerId(layerId)
    setPreviewMode('single')
  }
  const activeEditRun =
    currentRun === null
      ? null
      : (candidates.find((candidate) => candidate.agentRunId === currentRun.id) ?? null)
  const controlsDisabled =
    uploading || busy !== null || (currentRun !== null && !isTerminalRunStatus(currentRun.status))
  const activeRunRunning = currentRun !== null && !isTerminalRunStatus(currentRun.status)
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
    const refreshes: Array<Promise<unknown>> = [
      queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.version(versionId) })
    ]
    // 导入直接写文档；修层页复用同一文档缓存，进页前必须让单文档查询失效并重取。
    if (layersDocumentId.length > 0) {
      refreshes.push(queryClient.invalidateQueries({ queryKey: live2dKeys.document(layersDocumentId) }))
    }
    await Promise.all(refreshes)
    const version = await getLive2DVersion(versionId)
    await setLive2DStage(versionId, 'psd', version.rowVersion)
    navigate(layerAcceptHref({ characterId, projectId, versionId }))
  }, [characterId, layersDocumentId, navigate, projectId, queryClient, versionId])

  const runAction = async (action: string, operation: () => Promise<void>): Promise<boolean> => {
    setBusy(action)
    try {
      await operation()
      return true
    } catch (error) {
      notify({
        tone: 'danger',
        title: action === 'accept' ? '采用失败' : action === 'reject' ? '拒绝失败' : '操作失败',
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

  // 运行完成后留在当前页；直接导入由用户手动进入修层页，分解候选留出服务端收尾时间再判定是否没有候选。
  React.useEffect(() => {
    if (observedRunId === null || observedRunStatus === undefined || observedRunKind === null) return
    if (!isTerminalRunStatus(observedRunStatus)) return
    const reportKey = `${observedRunId}:${observedRunStatus}`
    if (reportedRunRef.current === reportKey) return
    reportedRunRef.current = reportKey
    void queryClient.invalidateQueries({ queryKey: live2dKeys.layerCandidates(versionId) })
    void queryClient.invalidateQueries({ queryKey: live2dKeys.layerRuns(versionId) })
    if (layersDocumentId.length > 0) {
      void queryClient.invalidateQueries({ queryKey: live2dKeys.document(layersDocumentId) })
    }
    if (observedRunStatus !== 'completed') return
    if (observedRunKind === 'psd_import') return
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
            title: '自动分解完成，没有生成方案',
            message: '结果未能保存，请重试。'
          })
        } catch {
          // 候选刷新失败由查询自身的重试与错误提示承担，这里不叠加第二条提示。
        }
      })()
    }, CANDIDATE_SETTLE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [observedRunId, observedRunStatus, observedRunKind, layersDocumentId, queryClient, versionId, notify])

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
      notify({ tone: 'warning', title: '还不能采用', message: blockReason })
      return
    }
    void runAction('accept', async () => {
      await acceptEditRun(layersDocument.id, runId, layersDocument.rowVersion)
      await refreshLayerData()
      queryClient.setQueryData<Live2DEditRunDto[]>(live2dKeys.layerCandidates(versionId), (current) =>
        current?.map((candidate) =>
          candidate.id === runId ? { ...candidate, status: 'accepted' } : candidate
        )
      )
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

  const openMethodModal = (): void => {
    setMethodError(null)
    setMethodOpen(true)
  }

  const focusPsdImport = (): void => {
    setPsdModalOpen(true)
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
    return <StudioLoading label="正在加载准备内容…" />
  }
  if (layersDocumentId.length > 0 && layersQuery.isPending) {
    return <StudioLoading label="正在加载图层…" />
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
  const inventoryLoading = activeRunRunning && selectedItems.length === 0
  const inventoryFailed = phase === 'failed'
  // 中间卡片同一时刻只呈现一个状态：分解方式入口，或候选/进度画布。
  const showMethodEntry =
    documentView === null && selectedCandidate === null && (phase === 'empty' || phase === 'blocked')
  const documentOnly =
    documentView !== null && (selectedCandidate === null || selectedCandidate.status === 'accepted')
  const showRunPanel =
    currentRun !== null && (currentRun.status === 'waiting_approval' || currentRun.status === 'waiting_user')
  const failureSummary =
    currentRun?.errorCode === 'LIVE2D_DECOMPOSE_UNAVAILABLE' ? '分解服务不可用' : '分解失败'
  const baseSummary: string[] = []
  if (selectedSummary === null) {
    baseSummary.push(selectedCandidate !== null ? '方案内容无法读取' : '还没有图层')
  } else if (acceptBlockReason !== null && phase !== 'failed' && selectedCandidate?.status !== 'accepted') {
    baseSummary.push(acceptBlockReason)
  } else if (selectedCandidate === null || selectedCandidate.status === 'accepted') {
    baseSummary.push('图层已就绪')
  } else {
    baseSummary.push('采用后解锁图层工作台')
  }
  const actionStatus =
    uploading || phase === 'uploading'
      ? '正在上传 PSD…'
      : busy !== null
        ? '正在处理…'
        : activeRunRunning
          ? `正在自动分解${runElapsedLabel === null ? '' : ` · 已用时 ${runElapsedLabel}`} · 可离开，任务在后台继续`
          : phase === 'failed'
            ? `${failureSummary} · 已保留错误记录，可重试或导入`
            : baseSummary.join(' · ')

  if (phase === 'empty') {
    return (
      <Live2DStageState
        state="empty"
        icon={<Layers />}
        title="开始分层"
        description="需要已确认的角色板"
        action={
          <Button variant="primary" onClick={() => navigate(preparationHref)}>
            选择角色板
          </Button>
        }
        testId="layer-page"
      />
    )
  }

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
              selectedLayerId={previewMode === 'single' ? selectedPreviewLayerId : null}
              onSelectLayer={selectPreviewLayer}
            />
          </div>
        }
        actionBar={
          <ActionBar
            busy={busy !== null || uploading}
            status={<span data-testid="layer-action-status">{actionStatus}</span>}
          >
            {activeRunRunning && currentRun !== null ? (
              <Button variant="secondary" disabled={busy !== null} onClick={cancelRun}>
                取消分解
              </Button>
            ) : phase === 'failed' ? (
              <Button
                variant="secondary"
                disabled={layerReadyAssetId === null || controlsDisabled}
                onClick={openMethodModal}
              >
                重新分层
              </Button>
            ) : documentOnly ? (
              <>
                <Button asChild variant="quiet">
                  <Link to={preparationHref}>返回立绘准备</Link>
                </Button>
                <Button
                  variant="secondary"
                  disabled={layerReadyAssetId === null || controlsDisabled}
                  onClick={openMethodModal}
                >
                  重新分层
                </Button>
                <Button variant="primary" disabled={controlsDisabled} onClick={continueToPsd}>
                  进入图层修层
                </Button>
              </>
            ) : (
              <>
                <Button asChild variant="quiet">
                  <Link to={preparationHref}>返回立绘准备</Link>
                </Button>
                <Button
                  variant="secondary"
                  disabled={layerReadyAssetId === null || controlsDisabled}
                  onClick={openMethodModal}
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
            )}
          </ActionBar>
        }
      >
        <div className={styles.page} data-testid="layer-page" data-state={phase}>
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
                <section className={styles.pathBlock} aria-label="生成图层">
                  <h2 className={styles.pathTitle}>生成图层</h2>
                  <Button size="sm" variant="primary" disabled={controlsDisabled} onClick={openMethodModal}>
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
                  selectedLayerId={selectedPreviewLayerId}
                  sourceAssetId={layerReadyAssetId}
                  failureCode={currentRun?.errorCode ?? null}
                  onModeChange={setPreviewMode}
                  onOpenPreparation={() => navigate(preparationHref)}
                  onImportPsd={focusPsdImport}
                />
              </>
            )}
          </section>

          {showRunPanel && currentRun !== null ? (
            <AgentRunPanel
              runId={currentRun.id}
              title={currentRun.label}
              name="图层助手"
              editRun={activeEditRun === null ? null : { id: activeEditRun.id, status: activeEditRun.status }}
              onAcceptEditRun={accept}
              onRejectEditRun={reject}
              onRunStatusChange={(status) => handleRunStatusChange(currentRun.id, status)}
            />
          ) : null}
        </div>
      </WorkbenchLayout>

      <Modal
        open={psdModalOpen}
        onOpenChange={setPsdModalOpen}
        title="导入自己的 PSD"
        description="导入会直接替换当前图层，可撤销。"
      >
        <PsdImportControl
          variant="plain"
          showHeading={false}
          disabled={controlsDisabled}
          error={null}
          onUpload={async (file, signal) => {
            await uploadPsd(file, signal)
            setPsdModalOpen(false)
          }}
        />
      </Modal>

      <LayerMethodModal
        open={methodOpen}
        busy={methodBusy}
        error={methodError}
        onCancel={() => setMethodOpen(false)}
        onImportPsd={() => {
          setMethodOpen(false)
          setPsdModalOpen(true)
        }}
        onStart={startSeeThrough}
      />
    </>
  )
}
