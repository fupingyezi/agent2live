import React from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link2, Unlink } from 'lucide-react'
import { ActionBar, Button, ProgressBar, useNotification } from '@agent2live/ui-kit'
import { newIdempotencyKey } from '@studio/api'
import { useJob } from '@studio/hooks'
import { failureText, StudioError, StudioLoading, WorkbenchLayout } from '@studio/components'
import {
  RigAssistant,
  RigCanvas,
  RigExperienceBar,
  RigStateBanner,
  Live2DStageState,
  type RigExperienceBarProps
} from '../../components'
import { live2dKeys } from '../../api/keys'
import {
  cancelModelBuildJob,
  bindRigDocument,
  requestModelHandoffReady,
  startModelBuild,
  undoLive2DDocument
} from '../../api/mutations'
import { getRigCapabilities, getModelPreview, listLive2DDocuments, listModelBuilds } from '../../api/queries'
import type { ModelBuildDto } from '../../api/types'
import { readLayerDocumentStatus } from '../../layer-document-status'
import { live2dHref } from '../../view-state'
import {
  buildCanvasTransform,
  buildFailureNotice,
  buildStartBlockReason,
  defaultBuildId,
  isPreviewableBuild,
  readRigDocumentState,
  rigBindingNotice,
  rigProbePlan,
  rigProbeRecordMatchesBuild,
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

interface RigUpdateProgressProps {
  updating: boolean
  updateProgress: number | null
}

const RigUpdateProgress: React.FC<RigUpdateProgressProps> = ({ updating, updateProgress }) =>
  updating ? (
    <div className={styles.updateBlock} data-testid="rig-update-progress">
      <div className={styles.updateHeader}>
        <span className={styles.updateTitle}>正在更新模型</span>
        <span className={styles.muted}>网格 → 变形器 → 物理</span>
        {updateProgress !== null ? (
          <span className={styles.updatePercent}>{`${String(Math.round(updateProgress))}%`}</span>
        ) : null}
      </div>
      <ProgressBar label="模型更新进度" {...(updateProgress !== null ? { value: updateProgress } : {})} />
      <p className={styles.muted}>改动无需重启，新模型就绪后画布自动更新。</p>
    </div>
  ) : null

/**
 * 绑定页以画布为中心：预览卡承载模型和体验动作，
 * 右栏交给绑定助手承接意图与候选审查。
 */
export const RigView: React.FC<RigViewProps> = ({
  characterId,
  projectId,
  versionId,
  versionNumber,
  versionStage = null
}) => {
  const queryClient = useQueryClient()
  const { notify } = useNotification()
  const [selectedBuildId, setSelectedBuildId] = React.useState<string | null>(null)
  const [rebuildTargetId, setRebuildTargetId] = React.useState<string | null>(null)
  const [probeRecord, setProbeRecord] = React.useState<RigProbeRecord | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [activeExperience, setActiveExperience] = React.useState<RigExperienceBarProps['id']>('idle')
  const [experienceNonce, setExperienceNonce] = React.useState(0)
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
  const layerDocumentStatus = React.useMemo(() => readLayerDocumentStatus(layerDocument), [layerDocument])
  const layerState = layerDocumentStatus.status === 'ready' ? layerDocumentStatus.state : null
  const layerContentHash = layerDocument?.contentHash ?? null

  const builds = buildsQuery.data ?? []
  useBuildFailureNotice(builds[0] ?? null)
  const selectedBuild = React.useMemo<ModelBuildDto | null>(() => {
    if (builds.length === 0) return null
    if (selectedBuildId !== null) {
      const explicit = builds.find((build) => build.id === selectedBuildId)
      if (explicit !== undefined) return explicit
    }
    const fallbackId = defaultBuildId(builds)
    return builds.find((build) => build.id === fallbackId) ?? builds[0] ?? null
  }, [builds, selectedBuildId])
  // 重建排队期间保持原构建可见，新构建进入待验收后再切换预览。
  React.useEffect(() => {
    if (rebuildTargetId === null) return
    const target = builds.find((build) => build.id === rebuildTargetId)
    if (target === undefined) return
    if (target.status === 'failed' || target.status === 'unknown_outcome') {
      setRebuildTargetId(null)
    } else if (isPreviewableBuild(target)) {
      setSelectedBuildId(target.id)
      setRebuildTargetId(null)
    }
  }, [builds, rebuildTargetId])

  const previewBuild = isPreviewableBuild(selectedBuild) ? selectedBuild : null
  const previewQuery = useBuildPreview(previewBuild)

  const updatingBuild =
    builds.find((build) => build.status === 'queued' || build.status === 'running') ?? null
  const updating = updatingBuild !== null
  const updateJobQuery = useJob(updatingBuild?.jobId ?? null)
  const updateProgress =
    typeof updateJobQuery.data?.progress === 'number' ? updateJobQuery.data.progress : null
  const probePlan =
    probeRecord !== null && rigProbeRecordMatchesBuild(probeRecord, selectedBuild)
      ? rigProbePlan(probeRecord.probe)
      : null
  const experienceRows = EXPERIENCE_ROWS.map((row) => {
    const probeRow = probePlan?.rows.find((candidate) => candidate.id === row.probeId)
    return { ...row, supported: !updating && probeRow !== undefined && probeRow.supported }
  })
  // 外部模型包不经过 PSD2Live，绑定文档的图层依赖不参与这份产物的交付。
  const externalImport = selectedBuild?.sourceKind === 'external_import'
  const bindingNotice = externalImport ? null : rigBindingNotice(rigState, layerContentHash, layerDocument)
  const delivered = selectedBuild?.status === 'handoff_ready'
  const service = useBindingService(
    !!rigDocument && !buildsQuery.isPending,
    externalImport,
    !!rigState?.psd2live
  )
  useBindingServiceNotice(service)
  const bindingAssistantText = bindingMessage(
    service,
    bindingNotice,
    busy,
    selectedBuild,
    rigDocument?.contentHash
  )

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
        title:
          action === 'bind'
            ? '重新绑定失败'
            : action === 'build'
              ? '模型构建启动失败'
              : action === 'complete'
                ? '完成失败'
                : '模型操作失败',
        message: failureText(error)
      })
    } finally {
      setBusy(null)
    }
  }

  const markBound = (): void => {
    if (rigDocument === null || rigState === null || layerDocument === null) return
    void runAction('bind', async () => {
      await bindRigDocument(rigDocument.id, rigDocument.rowVersion)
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

  if (documentsQuery.isPending) return <StudioLoading label="正在加载绑定工作台…" />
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
  const layersHref = live2dHref({ characterId, projectId, versionId, stage: 'layers' })
  if (layerDocumentStatus.status === 'missing' || layerDocumentStatus.status === 'empty') {
    return (
      <Live2DStageState
        state="empty"
        icon={<Link2 />}
        title="开始绑定模型"
        description="需要已确认的图层文档"
        action={
          <Button asChild variant="primary">
            <Link to={layersHref}>选择图层文档</Link>
          </Button>
        }
        testId="rig-page"
      />
    )
  }
  if (layerDocumentStatus.status === 'invalid') {
    return (
      <Live2DStageState
        state="invalid"
        icon={<Unlink />}
        title="重新载入图层"
        description="图层文档校验未通过，模型未交付"
        action={
          <Button asChild variant="primary">
            <Link to={layersHref}>回图层工作台</Link>
          </Button>
        }
        testId="rig-page"
      />
    )
  }
  if (rigDocument === null || rigState === null) {
    return (
      <Live2DStageState
        state="invalid"
        icon={<Unlink />}
        title="重新载入绑定"
        description="绑定文档无法读取，原绑定未改动"
        action={
          <Button
            variant="primary"
            onClick={() => {
              void documentsQuery.refetch()
            }}
          >
            重新载入
          </Button>
        }
        testId="rig-page"
      />
    )
  }
  if (buildsQuery.isPending) return <StudioLoading label="正在加载绑定工作台…" />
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
  const rebuildBlockReason = buildStartBlockReason({
    versionStage,
    layerState,
    rigState,
    layerContentHash,
    starting: busy !== null,
    allowBindingSync: true
  })
  const rebuildModel = (): void => {
    if (layerState === null || layerContentHash === null) return
    if (rebuildBlockReason !== null) {
      notify({ tone: 'warning', title: '还不能重新构建', message: rebuildBlockReason })
      return
    }
    void runAction('build', async () => {
      // 绑定落后于图层时先同步，构建读取的绑定 hash 必须与当前图层一致。
      if (bindingNotice !== null) {
        await bindRigDocument(rigDocument.id, rigDocument.rowVersion)
        await refreshDocuments()
      }
      const started = await startModelBuild(
        versionId,
        {
          bindingReadyPsdAssetId: layerState.bindingReadyPsdAssetId,
          canvasTransform: buildCanvasTransform(layerState)
        },
        newIdempotencyKey()
      )
      setRebuildTargetId(started.buildId)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.builds(versionId) })
    })
  }
  const canUpdateBinding = layerState !== null && busy === null && !service.unavailable && !updating
  const activeExperienceLabel = EXPERIENCE_ROWS.find((row) => row.id === activeExperience)?.label ?? '待机'
  const busyForActions = busy !== null
  // 构建通过校验即可完成；体验验收证据不再作为完成前置条件。
  const completableBuild =
    selectedBuild !== null && selectedBuild.status === 'validation_pending' ? selectedBuild : null
  const completeModel = (): void => {
    if (completableBuild === null) return
    void runAction('complete', async () => {
      await requestModelHandoffReady(versionId, completableBuild.id, completableBuild.rowVersion)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: live2dKeys.builds(versionId) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.version(versionId) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.build(completableBuild.id) })
      ])
    })
  }
  const rebuildButton =
    builds.length === 0 ? null : (
      <Button
        variant="secondary"
        size="sm"
        data-testid="rig-rebuild-action"
        disabled={busy !== null || updating || rebuildBlockReason !== null}
        onClick={rebuildModel}
      >
        重新构建
      </Button>
    )

  return (
    <WorkbenchLayout
      layout="cards"
      inspectorSize="344px"
      inspector={
        <div className={styles.inspector}>
          <BindingControls
            service={service}
            hasNotice={bindingNotice !== null}
            canUpdateBinding={canUpdateBinding}
            markBound={markBound}
          />
          <RigAssistant
            versionId={versionId}
            versionNumber={versionNumber ?? null}
            document={rigDocument}
            state={rigState}
            layerState={layerState}
            busy={busy !== null || updating}
            modelUpdating={updating}
            delivered={delivered}
            activeExperienceLabel={activeExperienceLabel}
            startBlocked={service.blocked || bindingNotice !== null}
            bindingAssistantText={bindingAssistantText}
            layersHref={layersHref}
            {...(startBlockReason === null && !externalImport ? { onRebuildAccepted: startBuild } : {})}
            onLayerRootCauseChange={handleLayerRootCauseChange}
          />
        </div>
      }
      actionBar={
        <ActionBar busy={busyForActions}>
          {updating ? (
            <Button variant="secondary" size="sm" disabled={busy !== null} onClick={cancelUpdate}>
              取消更新
            </Button>
          ) : bindingNotice !== null ? (
            <>
              <Button asChild variant="secondary" size="sm">
                <Link to={layersHref}>回图层工作台</Link>
              </Button>
              {rebuildButton}
              <Button
                variant="primary"
                size="sm"
                disabled={!canUpdateBinding}
                data-testid="rig-binding-footer-action"
                onClick={markBound}
              >
                {bindingNotice.actionLabel}
              </Button>
            </>
          ) : layerRootCause !== null ? (
            <>
              <Button variant="secondary" size="sm" disabled={busyForActions} onClick={undoEdit}>
                撤销修改
              </Button>
              {rebuildButton}
              <Button asChild variant="primary" size="sm">
                <Link to={layersHref}>带着定位回图层工作台</Link>
              </Button>
            </>
          ) : delivered ? (
            <>
              <Button variant="secondary" size="sm" disabled={busyForActions} onClick={undoEdit}>
                撤销修改
              </Button>
              {rebuildButton}
              <Button variant="primary" size="sm" disabled title="需要先构建新模型">
                已完成
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" size="sm" disabled={busyForActions} onClick={undoEdit}>
                撤销修改
              </Button>
              {rebuildButton}
              <Button
                variant="primary"
                size="sm"
                data-testid="rig-complete-action"
                disabled={completableBuild === null || busyForActions}
                onClick={completeModel}
              >
                完成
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
          updating
            ? 'updating'
            : bindingNotice?.phase === 'unbound'
              ? 'unbound'
              : bindingNotice !== null
                ? 'rebind'
                : delivered
                  ? 'delivered'
                  : 'ready'
        }
      >
        <section className={styles.previewCard} data-testid="rig-preview-card">
          <RigCanvas
            build={previewBuild}
            modelUrl={previewQuery.data?.modelUrl ?? null}
            loading={previewBuild !== null && previewQuery.isPending}
            error={previewQuery.isError ? failureText(previewQuery.error) : null}
            experience={activeExperience}
            experienceNonce={experienceNonce}
            title="实时预览"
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
            onProbeRecord={handleProbeRecord}
          />

          <RigUpdateProgress updating={updating} updateProgress={updateProgress} />

          <RigStateBanner
            state={bindingNotice}
            canUpdateBinding={canUpdateBinding}
            busy={busy !== null}
            onUpdateBinding={markBound}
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
                  onSelect={(id) => {
                    setActiveExperience(id)
                    setExperienceNonce((current) => current + 1)
                  }}
                />
              ))}
            </div>
          </div>
        </section>
      </div>
    </WorkbenchLayout>
  )
}

/** 最近一次构建失败通过全局通知提示一次，避免在预览画布下方插入提示块挤压布局。 */
function useBuildFailureNotice(build: ModelBuildDto | null): void {
  const { notify } = useNotification()
  const notice = buildFailureNotice(build)
  const failureKey = notice === null || build === null ? null : `${build.id}:${notice.message}`
  const reportedRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (notice === null || failureKey === null) return
    if (reportedRef.current === failureKey) return
    reportedRef.current = failureKey
    notify({ tone: 'danger', ...notice })
  }, [failureKey, notice, notify])
}

function useBindingService(enabled: boolean, externalImport: boolean, hasProject: boolean) {
  const capabilities = useQuery({
    queryKey: ['live2d', 'rig-capabilities'],
    queryFn: ({ signal }) => getRigCapabilities(signal),
    enabled: enabled && !externalImport,
    staleTime: 60000,
    retry: false
  })
  const unavailable = capabilities.isError || capabilities.data?.available === false
  const legacyProject = !externalImport && capabilities.data?.requiresProject && !hasProject

  return {
    externalImport,
    legacyProject,
    unavailable,
    reason: capabilities.data?.reason,
    retry: capabilities.refetch,
    updatedAt: capabilities.errorUpdatedAt + capabilities.dataUpdatedAt,
    blocked: externalImport || unavailable || !!legacyProject || capabilities.isPending,
    hasProject
  }
}

type BindingService = ReturnType<typeof useBindingService>

/** 内置绑定服务不可用只通过全局通知提示并提供就地重试，不在助手卡片上方插入提示条。 */
function useBindingServiceNotice(service: BindingService): void {
  const { notify } = useNotification()
  const reportedRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (!service.unavailable || service.externalImport) {
      reportedRef.current = null
      return
    }
    const noticeKey = `${service.reason ?? ''}:${String(service.updatedAt)}`
    if (reportedRef.current === noticeKey) return
    reportedRef.current = noticeKey
    notify({
      tone: 'danger',
      title: '内置绑定服务不可用',
      message: service.reason === 'tool_missing' ? '缺少编辑工具，请检查安装后重试。' : '启动失败，请重试。',
      action: { label: '重试', onClick: () => void service.retry() }
    })
  }, [notify, service])
}

function bindingMessage(
  service: BindingService,
  notice: ReturnType<typeof rigBindingNotice>,
  busy: string | null,
  build: ModelBuildDto | null,
  hash?: string
) {
  if (service.externalImport) return '外部模型包没有可编辑的绑定工程。'
  if (busy === 'bind') return '正在生成绑定工程…'
  if (notice?.phase === 'unbound') return '当前图层已就绪，完成绑定后才能构建模型。'
  if (notice) return '图层已改动。重新绑定会从当前图层生成新工程，旧工程的手动调整不会自动迁移。'
  if (service.legacyProject) return '先生成绑定工程，再使用 AI 调整动作。'
  if (service.hasProject && build?.inputManifest?.['rigContentHash'] !== hash)
    return '绑定已保存，构建后可在模型中查看。'
  return null
}

interface BindingControlsProps {
  service: BindingService
  hasNotice: boolean
  canUpdateBinding: boolean
  markBound: () => void
}

const BindingControls: React.FC<BindingControlsProps> = ({
  service,
  hasNotice,
  canUpdateBinding,
  markBound
}) => {
  return (
    <>
      {service.legacyProject && !hasNotice ? (
        <Button size="sm" variant="secondary" disabled={!canUpdateBinding} onClick={markBound}>
          从当前图层生成绑定工程
        </Button>
      ) : null}
    </>
  )
}

function useBuildPreview(previewBuild: ModelBuildDto | null) {
  return useQuery({
    queryKey: live2dKeys.buildPreview(previewBuild?.id ?? ''),
    queryFn: ({ signal }) => {
      if (previewBuild === null) throw new Error('preview build is missing')
      return getModelPreview(previewBuild.id, signal)
    },
    enabled: previewBuild !== null
  })
}
