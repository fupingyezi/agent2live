import React from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  InlineNotice,
  PageHeader,
  StatusPill,
  WorkbenchLayout
} from '@agent2live/design-system'
import { applyRigOperations, type RigOperation } from '@agent2live/contracts'
import { newIdempotencyKey } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { BuildStatus } from '../components/BuildStatus'
import { ExternalModelImport } from '../components/ExternalModelImport'
import { HandoffReadyPanel } from '../components/HandoffReadyPanel'
import { RigAssistant } from '../components/RigAssistant'
import { RigCanvas } from '../components/RigCanvas'
import { live2dKeys } from '../api/keys'
import { patchLive2DDocument, startModelBuild } from '../api/mutations'
import { getModelPreview, listLive2DDocuments, listModelBuilds } from '../api/queries'
import type { ModelBuildDto, ModelImportStartResult } from '../api/types'
import { live2dHref } from '../view-state'
import {
  boundRigState,
  buildCanvasTransform,
  buildStartBlockReason,
  defaultBuildId,
  isPreviewableBuild,
  readRigDocumentState,
  readRigLayerState,
  rigPartRows,
  rigStaleWarning,
  type RigProbeRecord
} from './rig-view'
import styles from './RigPage.module.scss'

export interface RigPageProps {
  characterId: string
  projectId: string
  versionId: string
  versionNumber?: number
  versionStage?: string | null
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : '操作失败'
}

/**
 * 绑定页把结构编辑、AI 候选、构建与体验验收放在同一版本上下文里：
 * 所有写入都回到文档行版本，构建与交付都只读取当前文档快照。
 */
export const RigPage: React.FC<RigPageProps> = ({
  characterId,
  projectId,
  versionId,
  versionNumber,
  versionStage = null
}) => {
  const queryClient = useQueryClient()
  const [selectedBuildId, setSelectedBuildId] = React.useState<string | null>(null)
  const [probeRecord, setProbeRecord] = React.useState<RigProbeRecord | null>(null)
  const [probeNonce, setProbeNonce] = React.useState(0)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [pageError, setPageError] = React.useState<string | null>(null)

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

  const refreshDocuments = React.useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) })
  }, [queryClient, versionId])

  const runAction = async (action: string, operation: () => Promise<unknown>): Promise<void> => {
    setBusy(action)
    setPageError(null)
    try {
      await operation()
    } catch (error) {
      setPageError(failureText(error))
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

  const applyOperations = (operations: RigOperation[]): void => {
    if (rigDocument === null || rigState === null) return
    let next
    try {
      next = applyRigOperations(rigState, operations, {
        actor: 'user',
        layerItems: layerState?.items ?? null
      })
    } catch (error) {
      setPageError(failureText(error))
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
      setPageError(null)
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
      setPageError(blockReason)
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

  const partRows = rigState === null ? [] : rigPartRows(rigState, layerState?.items ?? [])
  const startBlockReason = buildStartBlockReason({
    versionStage,
    layerState,
    rigState,
    layerContentHash,
    starting: busy === 'build'
  })
  const psdHref = live2dHref({ characterId, projectId, versionId, stage: 'psd' })
  const actionStatus = busy !== null ? '正在处理…' : '绑定与体验验收'

  return (
    <WorkbenchLayout
      context={
        <div className={styles.column}>
          <section className={styles.card} aria-label="绑定部件列表">
            <header className={styles.cardHeader}>
              <h2 className={styles.cardTitle}>绑定部件</h2>
              <span className={styles.row}>
                <StatusPill label={`${partRows.length} 部件`} tone="neutral" />
                {staleWarning !== null ? <StatusPill label="需要重新绑定" tone="warning" /> : null}
              </span>
            </header>
            {rigState === null ? (
              <InlineNotice tone="danger">绑定文档无法读取，请检查文档状态。</InlineNotice>
            ) : null}
            {rigState !== null && partRows.length === 0 ? (
              <p className={styles.muted}>还没有绑定部件；可在右侧添加或让 AI 生成候选。</p>
            ) : null}
            <ul className={styles.list}>
              {partRows.map((part) => (
                <li key={part.id} className={styles.listItem} data-testid={`rig-part-row-${part.id}`}>
                  <div className={styles.itemTitle}>
                    <span className={styles.itemName}>{part.id}</span>
                    <span className={styles.muted}>
                      {part.parentId === null ? '根部件' : `父级 ${part.parentId}`}
                    </span>
                  </div>
                  <span className={styles.muted}>
                    {part.layerNames.length === 0 ? '未引用图层' : part.layerNames.join('、')}
                  </span>
                  {part.missingLayerIds.length > 0 ? (
                    <span className={styles.error}>缺少图层：{part.missingLayerIds.join('、')}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>

          <BuildStatus
            builds={builds}
            selectedBuild={selectedBuild}
            starting={busy === 'build'}
            startBlockReason={startBlockReason}
            onSelect={setSelectedBuildId}
            onStart={startBuild}
          />

          <ExternalModelImport versionId={versionId} disabled={busy !== null} onImported={handleImported} />
        </div>
      }
      inspector={
        rigDocument !== null && rigState !== null ? (
          <RigAssistant
            versionId={versionId}
            document={rigDocument}
            state={rigState}
            layerState={layerState}
            staleWarning={staleWarning}
            busy={busy !== null}
            error={pageError}
            onApplyOperations={applyOperations}
            onMarkBound={markBound}
          />
        ) : (
          <section className={styles.card} aria-label="绑定助手">
            <p className={styles.muted}>绑定文档加载后可以编辑参数、部件与 AI 候选。</p>
          </section>
        )
      }
      actionBar={
        <ActionBar busy={busy !== null} status={actionStatus}>
          <Button asChild variant="quiet">
            <Link to={psdHref}>返回 PSD</Link>
          </Button>
          <span className={styles.muted}>交付就绪要求同一构建保存了通过的体验验收证据。</span>
        </ActionBar>
      }
    >
      <div className={styles.page} data-testid="rig-page" data-build-id={selectedBuild?.id ?? ''}>
        <PageHeader
          eyebrow="Live2D 绑定"
          title="绑定与构建"
          description={`当前版本 第 ${versionNumber ?? '—'} 版 · 构建成功后仍需体验验收才能交付`}
        />
        {pageError !== null ? (
          <p className={styles.error} role="alert">
            {pageError}
          </p>
        ) : null}

        <RigCanvas
          build={previewBuild}
          modelUrl={previewQuery.data?.modelUrl ?? null}
          loading={previewBuild !== null && previewQuery.isPending}
          error={previewQuery.isError ? failureText(previewQuery.error) : null}
          probeNonce={probeNonce}
          onProbeRecord={handleProbeRecord}
        />

        <HandoffReadyPanel
          versionId={versionId}
          build={selectedBuild}
          probeRecord={probeRecord}
          onRunProbe={rerunProbe}
        />
      </div>
    </WorkbenchLayout>
  )
}
