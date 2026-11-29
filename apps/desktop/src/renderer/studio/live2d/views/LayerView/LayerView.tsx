import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  InlineNotice,
  StatusPill,
  WorkbenchLayout,
  type StatusTone
} from '@agent2live/design-system'
import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import { listProviders, queryKeys, type ProviderConnectionDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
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
  getLive2DVersion,
  getSeeThroughModes,
  listLayerCandidates,
  listLayerRuns,
  listLive2DDocuments
} from '../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../api/types'
import {
  AgentRunPanel,
  LayerCandidateList,
  LayerReviewCanvas,
  LayerThumbnailStrip,
  PsdImportControl,
  SeeThroughConsentDialog,
  StageGateStrip,
  StageInfoBar,
  type LayerPreviewMode,
  type SeeThroughConsentInput
} from '../../components'
import { live2dHref } from '../../view-state'
import {
  candidateAcceptBlockReason,
  candidateLayerState,
  candidateSource,
  candidateSourceLabel,
  layerAcceptHref,
  layerCandidatePreviews,
  layerGateItems,
  layerPageState,
  layerRoleLabel,
  layerStageFacts,
  layerSummary,
  LAYER_PAGE_PHASE_LABELS,
  preparationLayerReadyAssetId,
  restoredLayerRun,
  type LayerActiveRun,
  type LayerPagePhase,
  type LayerStageFacts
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
}

const PHASE_TONES: Record<LayerPagePhase, StatusTone> = {
  empty: 'neutral',
  uploading: 'accent',
  decomposing: 'accent',
  preview_ready: 'success',
  blocked: 'warning',
  failed: 'danger'
}

const DECOMPOSE_PROVIDER_LABELS: Record<string, string> = {
  private_worker: '私有 Worker',
  hf_space: 'Hugging Face Space',
  manual_psd: '本机 PSD'
}

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000
  return seconds >= 10 ? `${String(Math.round(seconds))} 秒` : `${seconds.toFixed(1)} 秒`
}

function decomposerLabel(facts: LayerStageFacts, candidate: Live2DEditRunDto | null): string {
  const mode =
    facts.providerMode === null ? null : (DECOMPOSE_PROVIDER_LABELS[facts.providerMode] ?? facts.providerMode)
  const parts = [mode, facts.providerVersion].filter((entry): entry is string => entry !== null)
  if (parts.length > 0) return parts.join(' · ')
  return candidate === null ? '—' : candidateSourceLabel(candidateSource(candidate))
}

function featherRadiusLabel(facts: LayerStageFacts): string {
  const parts: string[] = []
  if (facts.featherPx !== null) parts.push(`羽化 ${facts.featherPx}px`)
  if (facts.radiusPx !== null) parts.push(`半径 ${facts.radiusPx}px`)
  return parts.length === 0 ? '未设置' : parts.join(' · ')
}

function elapsedLabel(facts: LayerStageFacts, running: boolean, candidate: Live2DEditRunDto | null): string {
  if (running) return '运行中'
  if (facts.elapsedMs !== null) return formatDuration(facts.elapsedMs)
  if (candidate !== null && candidate.finishedAt !== null) {
    const finished = Date.parse(candidate.finishedAt)
    const started = Date.parse(candidate.createdAt)
    if (Number.isFinite(finished) && Number.isFinite(started) && finished >= started) {
      return formatDuration(finished - started)
    }
  }
  return '未记录'
}

export const LayerView: React.FC<LayerViewProps> = ({ characterId, projectId, versionId, versionNumber }) => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [pageError, setPageError] = React.useState<string | null>(null)
  const [uploading, setUploading] = React.useState(false)
  const [activeRun, setActiveRun] = React.useState<ActiveLayerRun | null>(null)
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
  const [previewMode, setPreviewMode] = React.useState<LayerPreviewMode>('composite')
  const [seeThroughOpen, setSeeThroughOpen] = React.useState(false)
  const [seeThroughBusy, setSeeThroughBusy] = React.useState(false)
  const [seeThroughError, setSeeThroughError] = React.useState<string | null>(null)
  const psdImportRef = React.useRef<HTMLDivElement>(null)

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
  const seeThroughModesQuery = useQuery({
    queryKey: live2dKeys.seeThroughModes(versionId),
    queryFn: ({ signal }) => getSeeThroughModes(versionId, signal)
  })
  const versionQuery = useQuery({
    queryKey: live2dKeys.version(versionId),
    queryFn: ({ signal }) => getLive2DVersion(versionId, signal)
  })
  const providersQuery = useQuery({
    queryKey: queryKeys.providers,
    queryFn: ({ signal }) => listProviders(signal)
  })

  const preparationDoc: Live2DDocumentDto | null = preparationQuery.data ?? null
  const layersDocument: Live2DDocumentDto | null = layersQuery.data ?? null
  const candidates = candidatesQuery.data ?? []
  const restoredRun = React.useMemo(() => restoredLayerRun(layerRunsQuery.data ?? []), [layerRunsQuery.data])
  const currentRun: ActiveLayerRun | null = activeRun ?? restoredRun
  const layerReadyAssetId = preparationLayerReadyAssetId(preparationDoc)
  const effectiveActiveRun: LayerActiveRun | null = uploading
    ? { kind: 'psd_import', status: 'running' }
    : currentRun === null
      ? null
      : { kind: currentRun.kind, status: currentRun.status }
  const phase = layerPageState({ preparationDoc, candidates, activeRun: effectiveActiveRun })
  const selectedCandidate = React.useMemo(() => {
    const explicit = candidates.find((candidate) => candidate.id === selectedRunId)
    return explicit ?? candidates[0] ?? null
  }, [candidates, selectedRunId])
  const selectedSummary = selectedCandidate === null ? null : layerSummary(selectedCandidate.candidateState)
  const selectedPreviews = selectedCandidate === null ? null : layerCandidatePreviews(selectedCandidate)
  const selectedItems =
    selectedCandidate === null ? [] : (candidateLayerState(selectedCandidate)?.items ?? [])
  const activeEditRun =
    currentRun === null
      ? null
      : (candidates.find((candidate) => candidate.agentRunId === currentRun.id) ?? null)
  const controlsDisabled =
    uploading || busy !== null || (currentRun !== null && !isTerminalRunStatus(currentRun.status))
  const activeRunRunning = currentRun !== null && !isTerminalRunStatus(currentRun.status)
  const stageFacts = layerStageFacts(layersDocument, selectedCandidate)
  const gateItems = React.useMemo(
    () => layerGateItems(layersDocument, selectedCandidate),
    [layersDocument, selectedCandidate]
  )
  const acceptBlockReason =
    selectedCandidate === null
      ? '还没有可采用的候选。'
      : candidateAcceptBlockReason(selectedCandidate, layersDocument)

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

  const runAction = async (action: string, operation: () => Promise<void>): Promise<boolean> => {
    setBusy(action)
    setPageError(null)
    try {
      await operation()
      return true
    } catch (error) {
      setPageError(failureText(error))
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

  const uploadPsd = async (file: File, signal: AbortSignal): Promise<void> => {
    setUploading(true)
    setPageError(null)
    try {
      const started = await startLayerPsdImport(versionId, file, { signal })
      setActiveRun({
        id: started.agentRunId,
        kind: 'psd_import',
        label: `PSD 导入 · ${file.name}`,
        status: 'queued'
      })
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerCandidates(versionId) })
    } finally {
      setUploading(false)
    }
  }

  const startSeeThrough = (input: SeeThroughConsentInput): void => {
    setSeeThroughBusy(true)
    setSeeThroughError(null)
    void startSeeThroughRun(versionId, input)
      .then(async (started) => {
        setActiveRun({
          id: started.agentRunId,
          kind: 'see_through',
          label: 'See-through 分解',
          status: 'queued'
        })
        setSeeThroughOpen(false)
        await queryClient.invalidateQueries({ queryKey: live2dKeys.layerCandidates(versionId) })
      })
      .catch((error: unknown) => {
        setSeeThroughError(failureText(error))
      })
      .finally(() => {
        setSeeThroughBusy(false)
      })
  }

  const accept = (runId: string): void => {
    if (layersDocument === null) return
    const candidate = candidates.find((entry) => entry.id === runId)
    if (candidate === undefined) return
    const blockReason = candidateAcceptBlockReason(candidate, layersDocument)
    if (blockReason !== null) {
      setPageError(blockReason)
      return
    }
    void runAction('accept', async () => {
      await acceptEditRun(layersDocument.id, runId, layersDocument.rowVersion)
      await refreshLayerData()
      const version = versionQuery.data ?? (await getLive2DVersion(versionId))
      await setLive2DStage(versionId, 'psd', version.rowVersion)
      navigate(layerAcceptHref({ characterId, projectId, versionId }))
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

  const openSeeThrough = (): void => {
    setSeeThroughError(null)
    setSeeThroughOpen(true)
  }

  const focusPsdImport = React.useCallback((): void => {
    const container = psdImportRef.current
    if (container === null) return
    container.querySelector<HTMLInputElement>('input[type="file"]')?.focus()
  }, [])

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
  const providers: ProviderConnectionDto[] = providersQuery.data ?? []
  const actionStatus =
    uploading || phase === 'uploading'
      ? '正在上传 PSD…'
      : busy !== null
        ? '正在处理…'
        : activeRunRunning
          ? LAYER_PAGE_PHASE_LABELS[phase]
          : acceptBlockReason !== null
            ? `无法采用：${acceptBlockReason}`
            : LAYER_PAGE_PHASE_LABELS[phase]
  const canvasSize =
    stageFacts.width !== null && stageFacts.height !== null
      ? `${String(stageFacts.width)} × ${String(stageFacts.height)}`
      : '—'

  return (
    <>
      <WorkbenchLayout
        inspectorSize="var(--live2d-inspector-size, 384px)"
        inspector={
          <div className={styles.inspector}>
            <section className={styles.card} aria-label="候选摘要">
              <header className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>候选摘要</h2>
                <StatusPill label={LAYER_PAGE_PHASE_LABELS[phase]} tone={PHASE_TONES[phase]} />
              </header>
              {selectedCandidate !== null && selectedSummary !== null ? (
                <>
                  <p className={styles.intent}>{selectedCandidate.intent}</p>
                  <dl className={styles.metaList}>
                    <div>
                      <dt>来源</dt>
                      <dd>{candidateSourceLabel(candidateSource(selectedCandidate))}</dd>
                    </div>
                    <div>
                      <dt>图层数</dt>
                      <dd>{selectedSummary.layerCount}</dd>
                    </div>
                    <div>
                      <dt>缺少必需角色</dt>
                      <dd>
                        {selectedSummary.rolesMissing.length === 0
                          ? '无'
                          : selectedSummary.rolesMissing.map((role) => layerRoleLabel(role)).join('、')}
                      </dd>
                    </div>
                  </dl>
                  {selectedPreviews === null ? (
                    <InlineNotice tone="warning">候选内容无法读取，无法生成合成预览。</InlineNotice>
                  ) : selectedPreviews.compositeAssetId === null ? (
                    <InlineNotice tone="warning">候选没有合成预览，仍可查看逐层预览。</InlineNotice>
                  ) : null}
                  {selectedSummary.blockers.length > 0 ? (
                    <ul className={styles.validationList} aria-label="验证阻塞">
                      {selectedSummary.blockers.map((blocker) => (
                        <li key={blocker}>{blocker}</li>
                      ))}
                    </ul>
                  ) : null}
                  {selectedSummary.warnings.length > 0 ? (
                    <ul className={styles.warningList} aria-label="验证警告">
                      {selectedSummary.warnings.map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : (
                <p className={styles.muted}>还没有候选。导入 PSD 或运行 See-through 后在这里审查。</p>
              )}
            </section>

            <LayerCandidateList
              candidates={candidates}
              currentLayerDocument={layersDocument}
              busy={busy !== null}
              error={null}
              selectedRunId={selectedCandidate?.id ?? null}
              onSelect={setSelectedRunId}
              onAccept={accept}
              onReject={reject}
            />

            <div ref={psdImportRef}>
              <PsdImportControl disabled={controlsDisabled} error={null} onUpload={uploadPsd} />
            </div>

            <section className={styles.card} aria-label="See-through 分解">
              <header className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>See-through 分解</h2>
              </header>
              <p className={styles.muted}>
                使用当前接受的分层用立绘生成图层候选；需要显式选择分解服务并同意发送图像。
              </p>
              <Button
                variant="secondary"
                size="sm"
                disabled={layerReadyAssetId === null || controlsDisabled}
                onClick={openSeeThrough}
              >
                运行 See-through 分解
              </Button>
              {layerReadyAssetId === null ? (
                <InlineNotice tone="warning">先接受一张分层用立绘。</InlineNotice>
              ) : null}
            </section>
          </div>
        }
        actionBar={
          <ActionBar
            busy={busy !== null || uploading}
            status={<span data-testid="layer-action-status">{actionStatus}</span>}
          >
            <Button asChild variant="quiet">
              <Link to={preparationHref}>返回准备</Link>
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
          </ActionBar>
        }
      >
        <div className={styles.page} data-testid="layer-page" data-state={phase}>
          <StageInfoBar
            title="图层"
            metadata={[
              { label: '画布', value: canvasSize },
              { label: '分解服务', value: decomposerLabel(stageFacts, selectedCandidate) },
              { label: '羽化/半径', value: featherRadiusLabel(stageFacts) },
              { label: '耗时', value: elapsedLabel(stageFacts, activeRunRunning, selectedCandidate) }
            ]}
            actions={<StatusPill label={LAYER_PAGE_PHASE_LABELS[phase]} tone={PHASE_TONES[phase]} />}
          />
          {pageError ? (
            <p className={styles.error} role="alert">
              {pageError}
            </p>
          ) : null}

          <LayerReviewCanvas
            candidate={selectedCandidate}
            running={activeRunRunning}
            phase={phase}
            mode={previewMode}
            onModeChange={setPreviewMode}
            onOpenPreparation={() => navigate(preparationHref)}
            onImportPsd={focusPsdImport}
          />

          {selectedItems.length > 0 ? <LayerThumbnailStrip items={selectedItems} /> : null}

          {currentRun !== null ? (
            <AgentRunPanel
              runId={currentRun.id}
              title={currentRun.label}
              editRun={activeEditRun === null ? null : { id: activeEditRun.id, status: activeEditRun.status }}
              onAcceptEditRun={accept}
              onRejectEditRun={reject}
              onRunStatusChange={(status) => handleRunStatusChange(currentRun.id, status)}
            />
          ) : null}

          {activeRunRunning ? (
            <p className={styles.muted}>运行进行中；完成后候选会自动出现在列表里。</p>
          ) : null}

          <StageGateStrip items={gateItems} summary="图层验收" />
        </div>
      </WorkbenchLayout>

      <SeeThroughConsentDialog
        open={seeThroughOpen}
        providers={providers}
        availableModes={seeThroughModesQuery.data?.modes ?? null}
        busy={seeThroughBusy}
        error={seeThroughError}
        onCancel={() => setSeeThroughOpen(false)}
        onConfirm={startSeeThrough}
      />
    </>
  )
}
