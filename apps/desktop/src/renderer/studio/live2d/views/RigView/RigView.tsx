import React from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  ProgressBar,
  StatusPill,
  TechnicalDetailsDisclosure,
  useNotification,
  WorkbenchLayout
} from '@agent2live/design-system'
import { applyRigOperations, type RigOperation } from '@agent2live/contracts'
import { newIdempotencyKey } from '@studio/api'
import { useJob } from '@studio/hooks'
import { StudioError, StudioLoading } from '@studio/components'
import {
  BuildStatus,
  ExternalModelImport,
  HandoffReadyPanel,
  RigAssistant,
  RigCanvas,
  RigExperienceBar,
  RigStateBanner,
  StageGateStrip,
  StageInfoBar,
  useRigAcceptance,
  type RigExperienceBarProps
} from '../../components'
import { live2dKeys } from '../../api/keys'
import {
  cancelModelBuildJob,
  patchLive2DDocument,
  startModelBuild,
  undoLive2DDocument
} from '../../api/mutations'
import { getModelPreview, listLive2DDocuments, listModelBuilds } from '../../api/queries'
import type { ModelBuildDto, ModelImportStartResult } from '../../api/types'
import { live2dHref } from '../../view-state'
import {
  boundRigState,
  buildCanvasTransform,
  buildStartBlockReason,
  defaultBuildId,
  isPreviewableBuild,
  readRigDocumentState,
  readRigLayerState,
  rigGateItems,
  rigProbeRecordMatchesBuild,
  rigRebindState,
  rigStaleWarning,
  type RigLayerRootCause,
  type RigProbeId,
  type RigProbeRecord
} from './rig-view'
import styles from './RigView.module.scss'

export interface RigViewProps {
  characterId: string
  projectId: string
  versionId: string
  versionNumber?: number
  versionStage?: string | null
  /** 顶栏保存态由绑定页状态驱动：更新中、待重绑和交付就绪都不能只显示“已保存”。 */
  onStatusChange?: (label: string | null) => void
}

interface RigExperienceRow {
  id: RigExperienceBarProps['id']
  label: string
  probeId: RigProbeId
}

const EXPERIENCE_ROWS: readonly RigExperienceRow[] = [
  { id: 'idle', label: '待机', probeId: 'idle' },
  { id: 'blink', label: '眨眼', probeId: 'blink' },
  { id: 'mouth', label: '说话', probeId: 'speaking' },
  { id: 'expression', label: '表情', probeId: 'expression' },
  { id: 'nod', label: '点头', probeId: 'motion' },
  { id: 'wave', label: '挥手', probeId: 'motion' }
]

function failureText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : '操作失败'
}

function motionCountLabel(record: RigProbeRecord | null): string {
  if (record === null) return '—'
  return String(Object.values(record.probe.motionGroups).reduce((total, count) => total + count, 0))
}

function formatBuildTime(build: ModelBuildDto): string {
  const date = new Date(build.finishedAt ?? build.createdAt)
  if (Number.isNaN(date.getTime())) return '—'
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/**
 * 绑定页以画布为中心：阶段信息行只保留模型身份和构建选择，
 * 体验与验收贴在画布底部，绑定结构、参数和文档证据收进右栏技术细节。
 */
export const RigView: React.FC<RigViewProps> = ({
  characterId,
  projectId,
  versionId,
  versionNumber,
  versionStage = null,
  onStatusChange
}) => {
  const queryClient = useQueryClient()
  const { notify } = useNotification()
  const [selectedBuildId, setSelectedBuildId] = React.useState<string | null>(null)
  const [probeRecord, setProbeRecord] = React.useState<RigProbeRecord | null>(null)
  const [probeNonce, setProbeNonce] = React.useState(0)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [activeExperience, setActiveExperience] = React.useState<RigExperienceBarProps['id']>('idle')
  const [layerRootCause, setLayerRootCause] = React.useState<RigLayerRootCause | null>(null)

  const documentsQuery = useQuery({
    queryKey: live2dKeys.documents(versionId),
    queryFn: ({ signal }) => listLive2DDocuments(versionId, signal)
  })
  const buildsQuery = useQuery({
    queryKey: live2dKeys.builds(versionId),
    queryFn: ({ signal }) => listModelBuilds(versionId, signal)
  })

  const rigDocument = documentsQuery.data?.find((document) => document.kind === 'rig') ?? null
  const layerDocument = documentsQuery.data?.find((document) => document.kind === 'layers') ?? null
  const rigState = React.useMemo(() => readRigDocumentState(rigDocument), [rigDocument])
  const layerState = React.useMemo(() => readRigLayerState(layerDocument), [layerDocument])
  const layerContentHash = layerDocument?.contentHash ?? null
  const staleWarning = rigStaleWarning(rigState, layerContentHash)

  const builds = buildsQuery.data ?? []
  const selectedBuild = React.useMemo<ModelBuildDto | null>(() => {
    if (builds.length === 0) return null
    if (selectedBuildId !== null) {
      const explicit = builds.find((build) => build.id === selectedBuildId)
      if (explicit !== undefined) return explicit
    }
    const fallbackId = defaultBuildId(builds)
    return builds.find((build) => build.id === fallbackId) ?? builds[0] ?? null
  }, [builds, selectedBuildId])
  const previewBuild = isPreviewableBuild(selectedBuild) ? selectedBuild : null
  const previewQuery = useQuery({
    queryKey: live2dKeys.buildPreview(previewBuild?.id ?? ''),
    queryFn: ({ signal }) => {
      if (previewBuild === null) throw new Error('preview build is missing')
      return getModelPreview(previewBuild.id, signal)
    },
    enabled: previewBuild !== null
  })

  const updatingBuild =
    builds.find((build) => build.status === 'queued' || build.status === 'running') ?? null
  const updating = updatingBuild !== null
  const updateJobQuery = useJob(updatingBuild?.jobId ?? null)
  const updateProgress =
    typeof updateJobQuery.data?.progress === 'number' ? updateJobQuery.data.progress : null
  const acceptance = useRigAcceptance(versionId, selectedBuild, probeRecord)
  const experienceRows = EXPERIENCE_ROWS.map((row) => {
    const probeRow = acceptance.plan?.rows.find((candidate) => candidate.id === row.probeId)
    return { ...row, supported: !updating && probeRow !== undefined && probeRow.supported }
  })
  const baseGates = rigGateItems(selectedBuild, probeRecord)
  const gateItems = updating
    ? baseGates.map((item) => ({ ...item, status: 'pending' as const, detail: '等模型就绪' }))
    : baseGates
  const passCount = gateItems.filter((item) => item.status === 'pass').length
  // 外部模型包不经过 PSD2Live，绑定文档的图层依赖不参与这份产物的交付。
  const externalImport = selectedBuild?.sourceKind === 'external_import'
  const rebindState = externalImport ? null : rigRebindState(staleWarning, layerDocument)
  const delivered = acceptance.delivered || selectedBuild?.status === 'handoff_ready'
  const selectedProbe = rigProbeRecordMatchesBuild(probeRecord, selectedBuild) ? probeRecord : null
  const rebindSteps =
    layerDocument !== null && layerDocument.rowVersion > 1
      ? ` ${String(layerDocument.rowVersion - 1)} 步`
      : ''
  const topbarStatus = updating
    ? '正在更新模型'
    : rebindState !== null
      ? '绑定需要重做'
      : delivered
        ? '交付就绪'
        : null
  const deliveredAt = selectedBuild === null ? null : (selectedBuild.finishedAt ?? selectedBuild.createdAt)
  const rebindAssistantText =
    rebindState === null
      ? null
      : `图层文档改过${rebindSteps}，绑定用的是改动前的内容。重新绑定沿用参数和动作配置，只重算网格与物理；模型 第 ${String(versionNumber ?? '—')} 版照常跑，重绑完再构建一次就有第 ${String((versionNumber ?? 0) + 1)} 版。`

  React.useEffect(() => {
    onStatusChange?.(topbarStatus)
  }, [onStatusChange, topbarStatus])

  React.useEffect(() => {
    return () => onStatusChange?.(null)
  }, [onStatusChange])

  const selectedBuildIdentity =
    selectedBuild === null ? null : `${selectedBuild.id}:${selectedBuild.inputHash}`
  const documentVersionKey = [
    rigDocument?.id ?? '',
    rigDocument?.rowVersion ?? '',
    rigDocument?.contentHash ?? '',
    layerDocument?.rowVersion ?? '',
    layerDocument?.contentHash ?? ''
  ].join(':')
  React.useEffect(() => {
    setProbeRecord(null)
  }, [selectedBuildIdentity])

  // 文档编辑会改变构建输入；旧构建的探针证据不能跨文档版本继续用于交付。
  React.useEffect(() => {
    setProbeRecord(null)
  }, [documentVersionKey])

  const handleProbeRecord = React.useCallback((record: RigProbeRecord | null): void => {
    setProbeRecord(record)
  }, [])

  const rerunProbe = React.useCallback((): void => {
    setProbeNonce((current) => current + 1)
  }, [])

  const handleLayerRootCauseChange = React.useCallback((next: RigLayerRootCause | null): void => {
    setLayerRootCause((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next))
  }, [])

  const refreshDocuments = React.useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) })
  }, [queryClient, versionId])

  const runAction = async (action: string, operation: () => Promise<unknown>): Promise<void> => {
    setBusy(action)
    try {
      await operation()
    } catch (error) {
      notify({
        tone: 'danger',
        title: action === 'bind' ? '重新绑定失败' : action === 'build' ? '模型构建启动失败' : '模型操作失败',
        message: failureText(error)
      })
    } finally {
      setBusy(null)
    }
  }

  const markBound = (): void => {
    if (rigDocument === null || rigState === null || layerDocument === null) return
    const next = boundRigState(rigState, layerDocument.contentHash, layerState?.items ?? null)
    void runAction('bind', async () => {
      await patchLive2DDocument(rigDocument.id, next, rigDocument.rowVersion)
      await refreshDocuments()
    })
  }

  const undoEdit = (): void => {
    if (rigDocument === null) return
    void runAction('undo', async () => {
      await undoLive2DDocument(rigDocument.id, rigDocument.rowVersion)
      await refreshDocuments()
    })
  }

  const applyOperations = (operations: RigOperation[]): void => {
    if (rigDocument === null || rigState === null) return
    let next
    try {
      next = applyRigOperations(rigState, operations, {
        actor: 'user',
        layerItems: layerState?.items ?? null
      })
    } catch (error) {
      notify({ tone: 'danger', title: '绑定修改失败', message: failureText(error) })
      return
    }
    void runAction('rig-edit', async () => {
      await patchLive2DDocument(rigDocument.id, next, rigDocument.rowVersion)
      await refreshDocuments()
    })
  }

  // 导入完成后直接选中新构建；版本文档不变，预览与验收仍由构建列表驱动。
  const handleImported = React.useCallback(
    async (result: ModelImportStartResult): Promise<void> => {
      setSelectedBuildId(result.buildId)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.builds(versionId) })
    },
    [queryClient, versionId]
  )

  const startBuild = (): void => {
    if (layerState === null) return
    const blockReason = buildStartBlockReason({
      versionStage,
      layerState,
      rigState,
      layerContentHash,
      starting: busy === 'build'
    })
    if (blockReason !== null) {
      notify({ tone: 'warning', title: '还不能开始构建', message: blockReason })
      return
    }
    void runAction('build', async () => {
      const started = await startModelBuild(
        versionId,
        {
          bindingReadyPsdAssetId: layerState.bindingReadyPsdAssetId,
          canvasTransform: buildCanvasTransform(layerState)
        },
        newIdempotencyKey()
      )
      setSelectedBuildId(started.buildId)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.builds(versionId) })
    })
  }

  const cancelUpdate = (): void => {
    if (updatingBuild === null) return
    void runAction('cancel-update', async () => {
      await cancelModelBuildJob(updatingBuild.jobId)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.builds(versionId) })
    })
  }

  if (documentsQuery.isPending || buildsQuery.isPending) {
    return <StudioLoading label="正在加载绑定工作台…" />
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
  if (buildsQuery.isError) {
    return (
      <StudioError
        error={buildsQuery.error}
        onRetry={() => {
          void buildsQuery.refetch()
        }}
      />
    )
  }

  const startBlockReason = buildStartBlockReason({
    versionStage,
    layerState,
    rigState,
    layerContentHash,
    starting: busy === 'build'
  })
  const canRebind = rigDocument !== null && rigState !== null && layerDocument !== null && busy === null
  const layersHref = live2dHref({ characterId, projectId, versionId, stage: 'layers' })
  const activeExperienceLabel = EXPERIENCE_ROWS.find((row) => row.id === activeExperience)?.label ?? '待机'
  const progressSuffix = updateProgress === null ? '' : ` ${String(Math.round(updateProgress))}%`
  const actionStatus =
    busy !== null
      ? '正在处理…'
      : updating
        ? `正在更新模型${progressSuffix} · 改动不用重启，画布热加载`
        : rebindState !== null
          ? '图层已改，绑定需要重做 · 重绑沿用参数与动作，只重算网格与物理'
          : layerRootCause !== null
            ? '根因在图层 · 修完图层再回来，避免在绑定层打补丁'
            : delivered
              ? `已标记交付就绪 · 模型 第 ${String(versionNumber ?? '—')} 版保留，再构建一次会新建构建`
              : acceptance.ready
                ? `本页验收 ${String(passCount)} 项通过 · 可以交付`
                : `本页验收 ${String(passCount)} 项通过 · ${acceptance.handoffReason ?? '等待验收'}`
  const statusFact = updating
    ? { text: '正在更新模型', tone: 'accent' }
    : rebindState !== null
      ? { text: `图层已改${rebindSteps}`, tone: 'warning' }
      : delivered
        ? { text: '交付就绪', tone: 'success' }
        : externalImport
          ? { text: '外部模型包', tone: 'accent' }
          : { text: '绑定与图层同步', tone: 'success' }
  const nonPassCount = gateItems.length - passCount
  const acceptanceCountLabel = updating
    ? '等模型就绪'
    : rebindState !== null
      ? '绑定已失效'
      : nonPassCount === 0
        ? `${String(passCount)} 项通过`
        : `${String(passCount)} 通过 ${String(nonPassCount)} 待修`
  const busyForActions = busy !== null || acceptance.submitting || acceptance.handingOff
  const canUndo = busy !== null || rigDocument === null
  const acceptanceSlot = (
    <HandoffReadyPanel
      build={selectedBuild}
      plan={acceptance.plan}
      delivered={delivered}
      submitting={acceptance.submitting}
      handingOff={acceptance.handingOff}
      submitBlock={acceptance.submitBlock}
      handoffReason={acceptance.handoffReason}
      onRunProbe={rerunProbe}
      onSubmit={acceptance.submit}
    />
  )

  return (
    <WorkbenchLayout
      layout="cards"
      inspectorSize="344px"
      inspector={
        <div className={styles.inspector}>
          {rigDocument !== null && rigState !== null ? (
            <RigAssistant
              versionId={versionId}
              versionNumber={versionNumber ?? null}
              document={rigDocument}
              state={rigState}
              layerState={layerState}
              busy={busy !== null || updating}
              modelUpdating={updating}
              delivered={delivered}
              deliveredAt={deliveredAt}
              activeExperienceLabel={activeExperienceLabel}
              rebindAssistantText={rebindAssistantText}
              layersHref={layersHref}
              acceptanceSlot={acceptanceSlot}
              onApplyOperations={applyOperations}
              onLayerRootCauseChange={handleLayerRootCauseChange}
            />
          ) : (
            <section className={styles.card} aria-label="绑定助手">
              <p className={styles.muted}>绑定文档加载后可以编辑参数、部件与 AI 候选。</p>
              {acceptanceSlot}
            </section>
          )}
        </div>
      }
      actionBar={
        <ActionBar busy={busyForActions} status={<span data-testid="rig-action-status">{actionStatus}</span>}>
          {updating ? (
            <Button variant="secondary" size="sm" disabled={busy !== null} onClick={cancelUpdate}>
              取消更新
            </Button>
          ) : rebindState !== null ? (
            <>
              <Button asChild variant="secondary" size="sm">
                <Link to={layersHref}>回图层工作台</Link>
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!canRebind}
                data-testid="rig-rebind-footer-action"
                onClick={markBound}
              >
                重新绑定
              </Button>
            </>
          ) : layerRootCause !== null ? (
            <>
              <Button variant="secondary" size="sm" disabled={canUndo} onClick={undoEdit}>
                撤销修改
              </Button>
              <Button asChild variant="primary" size="sm">
                <Link to={layersHref}>带着定位回图层工作台</Link>
              </Button>
            </>
          ) : delivered ? (
            <>
              <Button variant="secondary" size="sm" disabled={canUndo} onClick={undoEdit}>
                撤销修改
              </Button>
              <Button variant="primary" size="sm" disabled title="需要先构建新模型">
                重新标记交付就绪
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" size="sm" disabled={canUndo} onClick={undoEdit}>
                撤销修改
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!acceptance.ready || busyForActions}
                onClick={acceptance.deliver}
              >
                标记交付就绪
              </Button>
            </>
          )}
        </ActionBar>
      }
    >
      <div
        className={styles.page}
        data-testid="rig-page"
        data-build-id={selectedBuild?.id ?? ''}
        data-state={
          updating ? 'updating' : rebindState !== null ? 'rebind' : delivered ? 'delivered' : 'ready'
        }
      >
        <StageInfoBar
          variant="facts"
          title={`模型 第 ${String(versionNumber ?? '—')} 版`}
          metadata={[
            {
              value: (
                <>
                  <span className={styles.factDot} data-tone={statusFact.tone} aria-hidden="true" />
                  {statusFact.text}
                </>
              )
            },
            rebindState !== null
              ? { label: '绑定', value: '基于编辑前' }
              : {
                  label: '构建',
                  value: selectedBuild === null ? '—' : formatBuildTime(selectedBuild)
                },
            { label: '参数', value: String(rigState?.parameters.length ?? 0) },
            { label: '动作', value: motionCountLabel(selectedProbe) }
          ]}
          actions={
            <TechnicalDetailsDisclosure className={styles.advancedPreview ?? ''} summary="高级预览">
              <BuildStatus
                builds={builds}
                selectedBuild={selectedBuild}
                starting={busy === 'build'}
                startBlockReason={startBlockReason}
                showStart={builds.length > 0}
                onSelect={setSelectedBuildId}
                onStart={startBuild}
              />
              <ExternalModelImport
                versionId={versionId}
                disabled={busy !== null || updating}
                compact
                onImported={handleImported}
              />
            </TechnicalDetailsDisclosure>
          }
        />
        <section className={styles.previewCard} data-testid="rig-preview-card">
          <RigCanvas
            build={previewBuild}
            modelUrl={previewQuery.data?.modelUrl ?? null}
            loading={previewBuild !== null && previewQuery.isPending}
            error={previewQuery.isError ? failureText(previewQuery.error) : null}
            probeNonce={probeNonce}
            title="实时预览"
            subtitle={updating ? '恢复中' : `${activeExperienceLabel} + 自动眨眼`}
            emptyAction={
              <span className={styles.emptyBuild}>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy !== null || startBlockReason !== null}
                  onClick={startBuild}
                >
                  开始构建
                </Button>
                {startBlockReason !== null ? (
                  <span className={styles.emptyReason}>{startBlockReason}</span>
                ) : null}
              </span>
            }
            tools={
              <span className={styles.previewTabs} role="group" aria-label="预览视图">
                <button
                  type="button"
                  className={styles.previewTabActive}
                  aria-pressed="true"
                  data-testid="rig-preview-tab-model"
                >
                  模型
                </button>
                <button
                  type="button"
                  className={styles.previewTab}
                  aria-pressed="false"
                  disabled
                  title="网格视图在后续阶段提供"
                >
                  网格
                </button>
                <button
                  type="button"
                  className={styles.previewTab}
                  aria-pressed="false"
                  disabled
                  title="参数视图在后续阶段提供"
                >
                  参数
                </button>
              </span>
            }
            onProbeRecord={handleProbeRecord}
          />

          {updating ? (
            <div className={styles.updateBlock} data-testid="rig-update-progress">
              <div className={styles.updateHeader}>
                <span className={styles.updateTitle}>正在更新模型</span>
                <span className={styles.muted}>网格 → 变形器 → 物理</span>
                {updateProgress !== null ? (
                  <span className={styles.updatePercent}>{`${String(Math.round(updateProgress))}%`}</span>
                ) : null}
              </div>
              <ProgressBar
                label="模型更新进度"
                {...(updateProgress !== null ? { value: updateProgress } : {})}
              />
              <p className={styles.muted}>改动不用重启，画布会在新模型就绪后热加载。</p>
            </div>
          ) : null}

          <RigStateBanner
            state={rebindState}
            canRebind={canRebind}
            busy={busy !== null}
            onRebind={markBound}
          />

          <div className={styles.experienceRow}>
            <span className={styles.dockLabel}>体验</span>
            <div
              className={styles.experienceItems}
              role="group"
              aria-label="体验动作"
              data-testid="rig-experience-bar"
            >
              {experienceRows.map((row) => (
                <RigExperienceBar
                  key={row.id}
                  id={row.id}
                  label={row.label}
                  active={activeExperience === row.id}
                  supported={row.supported}
                  onSelect={setActiveExperience}
                />
              ))}
            </div>
            <p className={styles.dockCaption}>连续播放 3 个动作，记录当前状态</p>
          </div>

          <div className={styles.acceptanceRow}>
            <StageGateStrip compact items={gateItems} summary="本页验收" />
            <span className={styles.acceptanceCount} data-testid="rig-acceptance-count">
              {acceptanceCountLabel}
            </span>
          </div>
        </section>
      </div>
    </WorkbenchLayout>
  )
}
