import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  EmptyState,
  ImageFrame,
  InlineNotice,
  PageHeader,
  StatusPill,
  Thumbnail,
  WorkbenchLayout,
  type StatusTone
} from '@agent2live/design-system'
import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import { listProviders, queryKeys, type ProviderConnectionDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import { AgentRunPanel } from '../agents/AgentRunPanel'
import { live2dKeys } from '../api/keys'
import {
  acceptEditRun,
  rejectEditRun,
  setLive2DStage,
  startLayerPsdImport,
  startSeeThroughRun
} from '../api/mutations'
import {
  getLive2DDocument,
  getLive2DVersion,
  getSeeThroughModes,
  listLayerCandidates,
  listLayerRuns,
  listLive2DDocuments
} from '../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../api/types'
import { LayerCandidateList } from '../components/LayerCandidateList'
import { PsdImportControl } from '../components/PsdImportControl'
import { SeeThroughConsentDialog, type SeeThroughConsentInput } from '../components/SeeThroughConsentDialog'
import { live2dHref } from '../view-state'
import {
  candidateAcceptBlockReason,
  candidateSource,
  candidateSourceLabel,
  layerAcceptHref,
  layerCandidatePreviews,
  layerPageState,
  layerRoleLabel,
  layerSummary,
  LAYER_PAGE_PHASE_LABELS,
  preparationLayerReadyAssetId,
  restoredLayerRun,
  type LayerActiveRun,
  type LayerPagePhase
} from './layer-view'
import styles from './LayerPage.module.scss'

export interface LayerPageProps {
  characterId: string
  projectId: string
  versionId: string
  versionNumber?: number
}

interface AssetPreviewProps {
  assetId: string | null
  label: string
  fallback?: string
  large?: boolean
}

interface CandidateComparisonProps {
  candidate: Live2DEditRunDto
}

interface ActiveLayerRun extends LayerActiveRun {
  id: string
  label: string
}

const LAYER_PREVIEW_LIMIT = 12

const PHASE_TONES: Record<LayerPagePhase, StatusTone> = {
  empty: 'neutral',
  uploading: 'accent',
  decomposing: 'accent',
  preview_ready: 'success',
  blocked: 'warning',
  failed: 'danger'
}

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

const AssetPreview: React.FC<AssetPreviewProps> = ({
  assetId,
  label,
  fallback = '预览不可用',
  large = false
}) => {
  const { url, isLoading } = useAssetUrl(assetId)
  return (
    <figure className={styles.preview}>
      <ImageFrame className={large ? styles.previewFrameLarge : styles.previewFrame}>
        {isLoading ? (
          <span className={styles.muted}>加载中…</span>
        ) : url ? (
          <Thumbnail src={url} alt={label} />
        ) : (
          <span className={styles.muted}>{fallback}</span>
        )}
      </ImageFrame>
      <figcaption className={styles.caption}>{label}</figcaption>
    </figure>
  )
}

const CandidateComparison: React.FC<CandidateComparisonProps> = ({ candidate }) => {
  const previews = layerCandidatePreviews(candidate)
  if (previews === null) {
    return <InlineNotice tone="warning">候选内容无法读取，不能采用。</InlineNotice>
  }
  const visibleLayers = previews.layers.slice(0, LAYER_PREVIEW_LIMIT)
  return (
    <div className={styles.comparison}>
      <AssetPreview assetId={previews.compositeAssetId} label="候选合成预览" fallback="没有合成预览" large />
      <div className={styles.layerGrid}>
        {visibleLayers.map((layer) => (
          <AssetPreview
            key={layer.id}
            assetId={layer.previewAssetId}
            label={`${layerRoleLabel(layer.role)} · ${layer.name}`}
          />
        ))}
      </div>
      {previews.layers.length > visibleLayers.length ? (
        <p className={styles.muted}>另有 {previews.layers.length - visibleLayers.length} 层未展开。</p>
      ) : null}
    </div>
  )
}

export const LayerPage: React.FC<LayerPageProps> = ({ characterId, projectId, versionId, versionNumber }) => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [pageError, setPageError] = React.useState<string | null>(null)
  const [uploading, setUploading] = React.useState(false)
  const [activeRun, setActiveRun] = React.useState<ActiveLayerRun | null>(null)
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
  const [seeThroughOpen, setSeeThroughOpen] = React.useState(false)
  const [seeThroughBusy, setSeeThroughBusy] = React.useState(false)
  const [seeThroughError, setSeeThroughError] = React.useState<string | null>(null)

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
  const acceptedSummary = layersDocument === null ? null : layerSummary(layersDocument.state)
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
  const activeEditRun =
    currentRun === null
      ? null
      : (candidates.find((candidate) => candidate.agentRunId === currentRun.id) ?? null)
  const controlsDisabled =
    uploading || busy !== null || (currentRun !== null && !isTerminalRunStatus(currentRun.status))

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
  const activeRunRunning = currentRun !== null && !isTerminalRunStatus(currentRun.status)
  const actionStatus = uploading
    ? '正在上传 PSD…'
    : busy !== null
      ? '正在处理…'
      : LAYER_PAGE_PHASE_LABELS[phase]

  return (
    <>
      <WorkbenchLayout
        context={
          <div className={styles.column}>
            <section className={styles.card} aria-label="分层用立绘">
              <header className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>分层用立绘</h2>
                <StatusPill
                  label={layerReadyAssetId === null ? '缺失' : '已接受'}
                  tone={layerReadyAssetId === null ? 'warning' : 'success'}
                />
              </header>
              {layerReadyAssetId === null ? (
                <InlineNotice tone="warning">
                  还没有接受分层用立绘；没有它就不能运行 See-through，仍可直接导入 PSD。
                </InlineNotice>
              ) : (
                <AssetPreview assetId={layerReadyAssetId} label="分层用立绘" large />
              )}
              <p className={styles.muted}>来源立绘只用于身份参考，不会被当作分解输入。</p>
              <div className={styles.row}>
                <Button asChild variant="secondary" size="sm">
                  <Link to={preparationHref}>打开立绘准备</Link>
                </Button>
              </div>
            </section>

            <section className={styles.card} aria-label="当前图层文档">
              <header className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>当前图层文档</h2>
                <StatusPill
                  label={acceptedSummary === null ? '尚未采用' : '已采用'}
                  tone={acceptedSummary === null ? 'neutral' : 'success'}
                />
              </header>
              {acceptedSummary === null ? (
                <p className={styles.muted}>采用候选后会写入这个版本的图层文档，并进入 PSD 页。</p>
              ) : (
                <dl className={styles.metaList}>
                  <div>
                    <dt>图层数</dt>
                    <dd>{acceptedSummary.layerCount}</dd>
                  </div>
                  <div>
                    <dt>角色</dt>
                    <dd>{acceptedSummary.rolesPresent.map((role) => layerRoleLabel(role)).join('、')}</dd>
                  </div>
                  <div>
                    <dt>缺少必需角色</dt>
                    <dd>
                      {acceptedSummary.rolesMissing.length === 0
                        ? '无'
                        : acceptedSummary.rolesMissing.map((role) => layerRoleLabel(role)).join('、')}
                    </dd>
                  </div>
                </dl>
              )}
            </section>
          </div>
        }
        inspector={
          <div className={styles.column}>
            <section className={styles.card} aria-label="候选摘要">
              <header className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>候选摘要</h2>
                <StatusPill label={LAYER_PAGE_PHASE_LABELS[phase]} tone={PHASE_TONES[phase]} />
              </header>
              {selectedCandidate !== null && selectedSummary !== null ? (
                <>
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
                      <dt>角色</dt>
                      <dd>{selectedSummary.rolesPresent.map((role) => layerRoleLabel(role)).join('、')}</dd>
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

            <PsdImportControl disabled={controlsDisabled} error={null} onUpload={uploadPsd} />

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
          <ActionBar busy={busy !== null || uploading} status={actionStatus}>
            <Button asChild variant="quiet">
              <Link to={preparationHref}>返回准备</Link>
            </Button>
            <Button
              variant="secondary"
              disabled={layerReadyAssetId === null || controlsDisabled}
              onClick={openSeeThrough}
            >
              See-through 分解
            </Button>
          </ActionBar>
        }
      >
        <div className={styles.page} data-testid="layer-page" data-state={phase}>
          <PageHeader
            eyebrow="Live2D 图层"
            title="图层"
            description={`当前版本 第 ${versionNumber ?? '—'} 版 · 采用候选后进入 PSD 页`}
          />
          {pageError ? (
            <p className={styles.error} role="alert">
              {pageError}
            </p>
          ) : null}

          {phase === 'empty' ? (
            <EmptyState
              icon="L2D"
              title="还没有分层用立绘"
              description="See-through 分解需要先接受一张分层用立绘；也可以直接导入已有 PSD 生成图层候选。"
              action={
                <Button asChild>
                  <Link to={preparationHref}>去完成立绘准备</Link>
                </Button>
              }
            />
          ) : (
            <>
              {phase === 'failed' ? (
                <InlineNotice tone="danger">
                  最近一次运行失败，候选列表与图层文档都没有改变；可以重试或改用 PSD 导入。
                </InlineNotice>
              ) : null}

              <section className={styles.card} aria-label="候选对比">
                <header className={styles.cardHeader}>
                  <h2 className={styles.cardTitle}>候选对比</h2>
                  {selectedCandidate !== null ? (
                    <StatusPill
                      label={candidateSourceLabel(candidateSource(selectedCandidate))}
                      tone="accent"
                    />
                  ) : null}
                </header>
                {selectedCandidate === null ? (
                  <p className={styles.muted}>
                    还没有候选；导入 PSD 或运行 See-through 后在这里比较合成结果与逐层预览。
                  </p>
                ) : (
                  <>
                    <p className={styles.muted}>{selectedCandidate.intent}</p>
                    <CandidateComparison candidate={selectedCandidate} />
                  </>
                )}
              </section>

              {currentRun !== null ? (
                <AgentRunPanel
                  runId={currentRun.id}
                  title={currentRun.label}
                  editRun={
                    activeEditRun === null ? null : { id: activeEditRun.id, status: activeEditRun.status }
                  }
                  onAcceptEditRun={accept}
                  onRejectEditRun={reject}
                  onRunStatusChange={(status) => handleRunStatusChange(currentRun.id, status)}
                />
              ) : null}

              {activeRunRunning ? (
                <p className={styles.muted}>运行进行中；完成后候选会自动出现在列表里。</p>
              ) : null}
            </>
          )}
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
