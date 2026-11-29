import React from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  ChipGroup,
  ImageFrame,
  InlineNotice,
  Popover,
  StatusPill,
  Thumbnail,
  WorkbenchLayout
} from '@agent2live/design-system'
import {
  targetRequirementsSchema,
  type DecisionLive2DAuditInput,
  type PlanPreparationInput,
  type TargetRequirements
} from '@agent2live/contracts'
import {
  getPromptVersion,
  listArtVersions,
  listProviders,
  queryKeys,
  type ArtVersionDto,
  type ProviderConnectionDto
} from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import { live2dKeys } from '../../api/keys'
import {
  acceptEditRun,
  decideLive2DAudit,
  markLive2DPreparationReady,
  patchLive2DDocument,
  redoLive2DDocument,
  rejectEditRun,
  startLive2DAudit,
  startPreparationPlan,
  startReadyArtRuns,
  undoLive2DDocument,
  uploadReadyArt
} from '../../api/mutations'
import {
  getLive2DProject,
  getLive2DDocument,
  getLive2DVersion,
  listLive2DAudits,
  listLive2DDocuments,
  listLive2DEditRuns,
  listLive2DOperations
} from '../../api/queries'
import type { Live2DAuditDto, Live2DDocumentDto, Live2DEditRunDto } from '../../api/types'
import {
  AgentRunPanel,
  ContextBanner,
  PreparationEditor,
  ReadyArtCandidates,
  ReadyArtUpload,
  SourceArtCard,
  StageInfoBar,
  SuitabilityReport,
  VisionConsentDialog,
  stageGatePresentation,
  validateReadyArtFile,
  type VisionConsentInput
} from '../../components'
import { DetectionPreview } from '../../components/preparation'
import {
  canCompletePreparation,
  DEFAULT_PREPARATION_TARGET,
  latestAudit,
  pendingCheckIds,
  preparationAuditSubject,
  preparationCheckLabel,
  preparationDecisionsComplete,
  preparationGateItems,
  preparationOverlayBoxes,
  preparationPlanHash,
  preparationSubjectMatchesAudit,
  preparationSuggestions,
  readPreparationDocumentView,
  readPreparationPlan,
  readPreparationTarget,
  type PreparationDraft,
  type PreparationPlan,
  type PreparationPreviewMode
} from './preparation-view'
import styles from './PreparationView.module.scss'

export interface PreparationViewProps {
  versionId: string
  onDirtyChange?: (dirty: boolean) => void
}

interface AssetPreviewProps {
  assetId: string | null
  label: string
  fallback: string
}

interface RunPanelEntry {
  id: string
  label: string
}

const VISION_IMAGE_COUNT = 1

const AUDIT_STATUS_LABELS: Record<Live2DAuditDto['status'], string> = {
  queued: '审计排队中',
  running: '审计运行中',
  preview_ready: '审计报告就绪',
  failed: '审计失败',
  stale: '审计已过期'
}

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

function canvasSizeOf(artVersion: ArtVersionDto | null): string | null {
  if (!artVersion) return null
  const width = artVersion.validation.width
  const height = artVersion.validation.height
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return null
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null
  return `${width} × ${height}`
}

function firstChatModel(
  providers: ProviderConnectionDto[]
): { connectionId: string; modelId: string } | null {
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (model.kind === 'chat') return { connectionId: provider.id, modelId: model.id }
    }
  }
  return null
}

function upsertRun(entries: RunPanelEntry[], entry: RunPanelEntry): RunPanelEntry[] {
  if (entries.some((candidate) => candidate.id === entry.id)) return entries
  return [...entries, entry]
}

const AssetPreview: React.FC<AssetPreviewProps> = ({ assetId, label, fallback }) => {
  const { url, isLoading } = useAssetUrl(assetId)
  return (
    <figure className={styles.preview}>
      <ImageFrame className={styles.previewFrame}>
        {isLoading ? (
          <span className={styles.muted}>加载中…</span>
        ) : url ? (
          <Thumbnail src={url} alt={label} />
        ) : (
          <span className={styles.muted}>{fallback}</span>
        )}
      </ImageFrame>
      <figcaption className={styles.muted}>{label}</figcaption>
    </figure>
  )
}

export const PreparationView: React.FC<PreparationViewProps> = ({ versionId, onDirtyChange }) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const params = useParams<{ characterId?: string }>()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [pageError, setPageError] = React.useState<string | null>(null)
  const [editorDirty, setEditorDirty] = React.useState(false)
  const [activeRuns, setActiveRuns] = React.useState<RunPanelEntry[]>([])
  const [visionOpen, setVisionOpen] = React.useState(false)
  const [visionError, setVisionError] = React.useState<string | null>(null)
  const [readyArtCount, setReadyArtCount] = React.useState('2')
  const [previewMode, setPreviewMode] = React.useState<PreparationPreviewMode>('detection')
  const [menuOpen, setMenuOpen] = React.useState(false)
  const uploadSectionRef = React.useRef<HTMLDivElement>(null)
  const emptyUploadRef = React.useRef<HTMLInputElement>(null)

  const versionQuery = useQuery({
    queryKey: live2dKeys.version(versionId),
    queryFn: ({ signal }) => getLive2DVersion(versionId, signal)
  })
  const projectId = versionQuery.data?.live2dProjectId ?? ''
  const projectQuery = useQuery({
    queryKey: live2dKeys.project(projectId),
    queryFn: ({ signal }) => getLive2DProject(projectId, signal),
    enabled: projectId.length > 0
  })
  const artProjectId = projectQuery.data?.artProjectId ?? ''
  const artWorkbenchHref =
    params.characterId !== undefined && artProjectId.length > 0
      ? `/characters/${encodeURIComponent(params.characterId)}/art?project=${encodeURIComponent(artProjectId)}`
      : null
  const artVersionsQuery = useQuery({
    queryKey: queryKeys.artVersions(artProjectId),
    queryFn: ({ signal }) => listArtVersions(artProjectId, signal),
    enabled: artProjectId.length > 0
  })
  const sourceArt: ArtVersionDto | null =
    artVersionsQuery.data?.find((candidate) => candidate.id === versionQuery.data?.sourceArtVersionId) ?? null
  const promptVersionId = sourceArt?.promptVersionId ?? ''
  const promptVersionQuery = useQuery({
    queryKey: queryKeys.promptVersion(artProjectId, promptVersionId),
    queryFn: ({ signal }) => getPromptVersion(artProjectId, promptVersionId, signal),
    enabled: artProjectId.length > 0 && promptVersionId.length > 0
  })

  const documentsQuery = useQuery({
    queryKey: live2dKeys.documents(versionId),
    queryFn: ({ signal }) => listLive2DDocuments(versionId, signal)
  })
  const preparationDocumentId =
    documentsQuery.data?.find((candidate) => candidate.kind === 'preparation')?.id ?? ''
  const documentQuery = useQuery({
    queryKey: live2dKeys.document(preparationDocumentId),
    queryFn: ({ signal }) => getLive2DDocument(preparationDocumentId, signal),
    enabled: preparationDocumentId.length > 0
  })
  const operationsQuery = useQuery({
    queryKey: live2dKeys.operations(preparationDocumentId),
    queryFn: ({ signal }) => listLive2DOperations(preparationDocumentId, signal),
    enabled: preparationDocumentId.length > 0
  })
  const auditsQuery = useQuery({
    queryKey: live2dKeys.audits(versionId),
    queryFn: ({ signal }) => listLive2DAudits(versionId, signal)
  })
  const editRunsQuery = useQuery({
    queryKey: live2dKeys.editRuns(preparationDocumentId),
    queryFn: ({ signal }) => listLive2DEditRuns(preparationDocumentId, signal),
    enabled: preparationDocumentId.length > 0
  })
  const providersQuery = useQuery({
    queryKey: queryKeys.providers,
    queryFn: ({ signal }) => listProviders(signal)
  })

  React.useEffect(() => {
    onDirtyChange?.(editorDirty)
  }, [editorDirty, onDirtyChange])

  // 页面卸载时脏标记随草稿一起消失；父级导航保护不能沿用已不存在页面的状态。
  React.useEffect(() => {
    return () => onDirtyChange?.(false)
  }, [onDirtyChange])

  React.useEffect(() => {
    if (!editorDirty) return
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [editorDirty])

  const invalidateDocument = React.useCallback(async (): Promise<void> => {
    if (!preparationDocumentId) return
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: live2dKeys.document(preparationDocumentId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.operations(preparationDocumentId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.editRuns(preparationDocumentId) })
    ])
  }, [preparationDocumentId, queryClient, versionId])

  const invalidateAudits = React.useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: live2dKeys.audits(versionId) })
  }, [queryClient, versionId])

  const runAction = async (action: string, operation: () => Promise<unknown>): Promise<boolean> => {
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

  if (versionQuery.isPending || documentsQuery.isPending) {
    return <StudioLoading label="正在加载立绘准备…" />
  }
  if (versionQuery.isError) {
    return (
      <StudioError
        error={versionQuery.error}
        onRetry={() => {
          void versionQuery.refetch()
        }}
      />
    )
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
  if (preparationDocumentId.length > 0 && documentQuery.isPending) {
    return <StudioLoading label="正在加载准备文档…" />
  }
  if (documentQuery.isError) {
    return (
      <StudioError
        error={documentQuery.error}
        onRetry={() => {
          void documentQuery.refetch()
        }}
      />
    )
  }

  const document: Live2DDocumentDto | undefined = documentQuery.data
  if (!document) {
    return (
      <div className={styles.page} data-testid="preparation-page">
        <StageInfoBar title="立绘准备" metadata={[{ label: '准备文档', value: '不可用' }]} />
        <InlineNotice tone="warning">准备文档不可用，请刷新或切回其他版本。</InlineNotice>
      </div>
    )
  }

  const view = readPreparationDocumentView(document.state)
  const target: TargetRequirements = readPreparationTarget(document.state)
  const plan = view.plan
  const audit: Live2DAuditDto | null = latestAudit(auditsQuery.data ?? [])
  const decisionsComplete = preparationDecisionsComplete(audit)
  const subjectAssetId = preparationAuditSubject(document.state, sourceArt?.artworkAssetId ?? null)
  const chatModel = firstChatModel(providersQuery.data ?? [])
  const planHash = view.planHash
  const dirty = editorDirty
  const completeEnabled =
    canCompletePreparation(document.state, audit) &&
    preparationSubjectMatchesAudit(document.state, audit) &&
    !dirty &&
    busy === null
  const layerReadyMismatch =
    view.layerReadyArtAssetId !== null &&
    !view.useSourceDirectly &&
    audit !== null &&
    audit.subjectAssetId !== view.layerReadyArtAssetId
  const operations = operationsQuery.data ?? []
  const lastOperation = operations.length > 0 ? operations[operations.length - 1] : null
  const canUndo = lastOperation?.status === 'applied' && !dirty && busy === null
  const canRedo = lastOperation?.status === 'undone' && !dirty && busy === null
  const runs: RunPanelEntry[] = [...activeRuns]
  if (audit && (audit.status === 'queued' || audit.status === 'running')) {
    const entry = { id: audit.agentRunId, label: '审计运行' }
    if (!runs.some((candidate) => candidate.id === entry.id)) runs.unshift(entry)
  }
  const allEditRuns = editRunsQuery.data ?? []
  const overlays = preparationOverlayBoxes(audit)
  const gateItems = preparationGateItems(audit)
  const suggestions = preparationSuggestions(audit)
  const auditStatusText = audit ? AUDIT_STATUS_LABELS[audit.status] : '尚未检测'
  const sourceVersion = versionQuery.data?.sourceArtVersionNumber
  const sourceVersionLabel = sourceVersion !== undefined ? `第 ${sourceVersion} 版` : '未知'
  const sourceArtMissing = !artVersionsQuery.isPending && !artVersionsQuery.isError && sourceArt === null
  const promptVersionLabel =
    promptVersionQuery.data !== undefined ? `第 ${promptVersionQuery.data.versionNumber} 版` : '不可用'
  const gateSummary = `阶段验收 · ${gateItems.filter((gate) => gate.status === 'pass').length}/${gateItems.length} 项通过`
  const pendingIds = new Set(pendingCheckIds(audit))
  const unresolvedBlockers = suggestions.filter(
    (check) => check.status === 'blocker' && pendingIds.has(check.id)
  )
  const blockerState = unresolvedBlockers.length > 0
  const blockerLabel = blockerState ? preparationCheckLabel(unresolvedBlockers[0]!.id) : null
  const actionStatus =
    busy !== null ? (
      '正在处理…'
    ) : dirty ? (
      '有未保存的修改'
    ) : (
      <span className={styles.actionSummary}>
        <span>
          {blockerState
            ? `${unresolvedBlockers.length} 项阻塞 · ${blockerLabel ?? ''}`
            : `检测完成 · ${suggestions.length} 条建议`}
        </span>
        <span className={styles.actionHint}>
          {blockerState ? '生成角色板会带着这个风险' : '建议只影响分层与绑定，不改动来源立绘'}
        </span>
      </span>
    )
  const candidateEnabled =
    decisionsComplete && planHash !== null && chatModel !== null && !dirty && busy === null

  const decide = (input: DecisionLive2DAuditInput): void => {
    if (!audit) return
    void runAction('decision', async () => {
      await decideLive2DAudit(versionId, audit.id, input)
      await invalidateAudits()
    })
  }

  const startScriptAudit = (): void => {
    if (!subjectAssetId) {
      setPageError('缺少可审计的主体图。')
      return
    }
    void runAction('audit', async () => {
      const started = await startLive2DAudit(versionId, { subjectAssetId, target })
      setActiveRuns((current) => upsertRun(current, { id: started.agentRunId, label: '脚本审计' }))
      await invalidateAudits()
    })
  }

  const startVisionAudit = (input: VisionConsentInput): void => {
    if (!subjectAssetId) {
      setVisionError('缺少可审计的主体图。')
      return
    }
    setBusy('vision-audit')
    setVisionError(null)
    void startLive2DAudit(versionId, {
      subjectAssetId,
      target,
      vision: {
        connectionId: input.connectionId,
        modelId: input.modelId,
        consentToken: input.consentToken
      }
    })
      .then(async (started) => {
        setVisionOpen(false)
        setActiveRuns((current) => upsertRun(current, { id: started.agentRunId, label: '视觉审计' }))
        await invalidateAudits()
      })
      .catch((error: unknown) => {
        setVisionError(failureText(error))
      })
      .finally(() => setBusy(null))
  }

  const generatePlan = (): void => {
    const identityAnchors = plan?.identityAnchors ?? view.identityAnchors
    const input: PlanPreparationInput = {
      target,
      ...(identityAnchors.length > 0 ? { identityAnchors } : {}),
      ...(chatModel ? { model: chatModel } : {})
    }
    void runAction('plan', async () => {
      const result = await startPreparationPlan(document.id, input)
      if (result.agentRunId) {
        setActiveRuns((current) => upsertRun(current, { id: result.agentRunId ?? '', label: '准备计划细化' }))
      }
      await invalidateDocument()
    })
  }

  const generateReadyArt = (): void => {
    if (!planHash) {
      setPageError('先生成准备计划，再生成分层用立绘候选。')
      return
    }
    const count = Number(readyArtCount)
    void runAction('ready-art', async () => {
      const result = await startReadyArtRuns(document.id, { planHash, count })
      setActiveRuns((current) =>
        result.items.reduce(
          (entries, item) =>
            upsertRun(entries, {
              id: item.agentRunId,
              label: `分层用立绘候选 ${item.candidateIndex + 1}`
            }),
          current
        )
      )
      await invalidateDocument()
    })
  }

  const saveDraft = (draft: PreparationDraft): void => {
    void runAction('save', async () => {
      const identityAnchors = draft.identityAnchors
        .map((anchor) => anchor.trim().slice(0, 200))
        .filter((anchor) => anchor.length > 0)
        .slice(0, 20)
      const promptBlocks = draft.promptBlocks.map((block) => ({
        ...block,
        text: block.text.trim().slice(0, 4000)
      }))
      const negativeRules = draft.negativeRules.map((rule) => rule.trim().slice(0, 500))
      if (
        promptBlocks.some((block) => block.text.length === 0) ||
        negativeRules.some((rule) => rule.length === 0)
      ) {
        throw new Error('提示块和负向规则不能为空。')
      }
      const rawTarget: TargetRequirements =
        draft.target.notes === undefined
          ? draft.target
          : { ...draft.target, notes: draft.target.notes.slice(0, 2000) }
      const nextTarget = targetRequirementsSchema.parse(rawTarget)
      let nextState: Record<string, unknown> = {
        ...document.state,
        target: nextTarget,
        identityAnchors
      }
      if (plan) {
        const nextPlan: PreparationPlan = {
          ...plan,
          target: nextTarget,
          identityAnchors,
          promptBlocks,
          negativeRules
        }
        // 手工编辑同样经过读取器的 schema 校验；不合法计划不能以 PATCH 覆盖已保存基底。
        const validatedPlan = readPreparationPlan({ plan: nextPlan })
        if (!validatedPlan) throw new Error('准备计划不符合约定格式，请检查提示块与负向规则。')
        nextState = {
          ...nextState,
          plan: validatedPlan,
          planHash: await preparationPlanHash(validatedPlan)
        }
      }
      await patchLive2DDocument(document.id, nextState, document.rowVersion)
      await invalidateDocument()
    })
  }

  const chooseSourceDirectly = (): void => {
    void runAction('source-direct', async () => {
      await patchLive2DDocument(
        document.id,
        { ...document.state, useSourceDirectly: true },
        document.rowVersion
      )
      await invalidateDocument()
    })
  }

  const complete = (): void => {
    if (!audit) return
    void runAction('complete', async () => {
      await markLive2DPreparationReady(versionId, audit.id, document.rowVersion)
      await Promise.all([
        invalidateDocument(),
        invalidateAudits(),
        queryClient.invalidateQueries({ queryKey: live2dKeys.version(versionId) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.project(projectId) })
      ])
    })
  }

  const upload = (file: File): void => {
    if (view.target === null) {
      setPageError('先保存准备目标，再上传分层用立绘。')
      return
    }
    void runAction('upload', async () => {
      await uploadReadyArt(document.id, file, document.rowVersion)
      await Promise.all([invalidateDocument(), invalidateAudits()])
    })
  }

  const accept = (editRunId: string): void => {
    void runAction('accept', async () => {
      await acceptEditRun(document.id, editRunId, document.rowVersion)
      await invalidateDocument()
    })
  }

  const reject = (editRunId: string): void => {
    void runAction('reject', async () => {
      await rejectEditRun(document.id, editRunId)
      await invalidateDocument()
    })
  }

  const undo = (): void => {
    void runAction('undo', async () => {
      await undoLive2DDocument(document.id, document.rowVersion)
      await invalidateDocument()
    })
  }

  const redo = (): void => {
    void runAction('redo', async () => {
      await redoLive2DDocument(document.id, document.rowVersion)
      await invalidateDocument()
    })
  }

  const linkedEditRun = (runId: string): Live2DEditRunDto | null =>
    allEditRuns.find((candidate) => candidate.agentRunId === runId) ?? null

  const openUploadPicker = (): void => {
    setMenuOpen(false)
    uploadSectionRef.current?.querySelector<HTMLInputElement>('input[type="file"]')?.click()
  }

  const selectEmptyUpload = (files: FileList | null): void => {
    const file = files?.[0] ?? null
    if (!file) return
    const problem = validateReadyArtFile(file)
    if (problem) {
      setPageError(problem)
      return
    }
    upload(file)
  }

  if (sourceArtMissing) {
    return (
      <WorkbenchLayout
        actionBar={
          <ActionBar
            status={
              <span className={styles.actionSummary}>
                <span>还没有可用的来源立绘</span>
                <span className={styles.actionHint}>上传自己的立绘也走同一套检测</span>
              </span>
            }
          >
            <input
              ref={emptyUploadRef}
              type="file"
              className={styles.fileInput}
              accept="image/png,image/jpeg"
              aria-label="上传自己的立绘文件"
              onChange={(event) => selectEmptyUpload(event.target.files)}
            />
            <Button variant="secondary" onClick={() => emptyUploadRef.current?.click()}>
              上传自己的立绘
            </Button>
          </ActionBar>
        }
      >
        <div className={styles.emptyState} data-testid="preparation-page">
          <ImageFrame className={styles.emptyArt}>
            <span className={styles.muted}>无来源立绘</span>
          </ImageFrame>
          <h1 className={styles.emptyTitle}>先在立绘工作台确认一版立绘</h1>
          <p className={styles.emptyDescription}>
            立绘准备只接已采纳、已形成记录的当前立绘。生成候选和编辑器草稿不能作为输入。
          </p>
          {pageError ? (
            <p className={styles.error} role="alert">
              {pageError}
            </p>
          ) : null}
          <Button
            variant="primary"
            disabled={artWorkbenchHref === null}
            onClick={() => {
              if (artWorkbenchHref !== null) navigate(artWorkbenchHref)
            }}
          >
            去立绘工作台
          </Button>
        </div>
      </WorkbenchLayout>
    )
  }

  return (
    <>
      <WorkbenchLayout
        topbar={
          <SourceArtCard
            artVersion={sourceArt}
            promptVersionNumber={promptVersionQuery.data?.versionNumber ?? null}
            loading={artVersionsQuery.isPending && artProjectId.length > 0}
            error={artVersionsQuery.isError ? '来源立绘读取失败。' : null}
            onViewOriginal={() => setPreviewMode('original')}
          />
        }
        inspectorLabel="识别与建议"
        inspectorSize="var(--live2d-inspector-size, 384px)"
        inspector={
          <div className={styles.inspector}>
            <SuitabilityReport audit={audit} busy={busy === 'decision'} error={null} onDecide={decide} />
          </div>
        }
        actionBar={
          <ActionBar busy={busy !== null} status={actionStatus}>
            <Button
              variant="secondary"
              disabled={busy !== null || !subjectAssetId}
              onClick={startScriptAudit}
            >
              重新检测
            </Button>
            {blockerState ? (
              <Button variant="secondary" disabled={!candidateEnabled} onClick={generateReadyArt}>
                仍然生成角色板
              </Button>
            ) : (
              <Button variant="primary" disabled={!candidateEnabled} onClick={generateReadyArt}>
                生成角色板
              </Button>
            )}
            <Button variant="secondary" disabled={!completeEnabled} onClick={complete}>
              完成准备
            </Button>
            {blockerState ? (
              <Button
                variant="primary"
                disabled={busy !== null || artWorkbenchHref === null}
                onClick={() => {
                  if (artWorkbenchHref !== null) navigate(artWorkbenchHref)
                }}
              >
                按建议重新生成立绘
              </Button>
            ) : null}
            <Popover
              open={menuOpen}
              onOpenChange={setMenuOpen}
              label="更多操作"
              placement="bottom-end"
              className={styles['overflowMenu']!}
              trigger={<Button variant="quiet">更多操作</Button>}
            >
              <div className={styles.menu} role="group" aria-label="更多准备操作">
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={busy !== null || !subjectAssetId}
                  onClick={() => {
                    setMenuOpen(false)
                    setVisionError(null)
                    setVisionOpen(true)
                  }}
                >
                  视觉审计
                </Button>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={!decisionsComplete || dirty || busy !== null}
                  onClick={() => {
                    setMenuOpen(false)
                    generatePlan()
                  }}
                >
                  生成准备计划
                </Button>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={busy !== null || view.useSourceDirectly}
                  onClick={() => {
                    setMenuOpen(false)
                    chooseSourceDirectly()
                  }}
                >
                  使用原立绘
                </Button>
                <Button variant="quiet" size="sm" disabled={busy !== null} onClick={openUploadPicker}>
                  上传分层用立绘
                </Button>
                <Button
                  variant="quiet"
                  size="sm"
                  data-testid="document-undo"
                  disabled={!canUndo}
                  onClick={() => {
                    setMenuOpen(false)
                    undo()
                  }}
                >
                  撤销
                </Button>
                <Button
                  variant="quiet"
                  size="sm"
                  data-testid="document-redo"
                  disabled={!canRedo}
                  onClick={() => {
                    setMenuOpen(false)
                    redo()
                  }}
                >
                  重做
                </Button>
              </div>
            </Popover>
          </ActionBar>
        }
      >
        <div className={styles.page} data-testid="preparation-page">
          <StageInfoBar
            title="立绘准备"
            metadata={[
              { label: '来源立绘', value: sourceVersionLabel },
              { label: '画布尺寸', value: canvasSizeOf(sourceArt) ?? '未知' },
              { label: '提示词版本', value: promptVersionLabel },
              { label: '当前审计', value: auditStatusText }
            ]}
            actions={view.ready ? <StatusPill label="准备已完成" tone="success" /> : null}
          />
          {pageError ? (
            <p className={styles.error} role="alert">
              {pageError}
            </p>
          ) : null}
          {dirty ? (
            <InlineNotice tone="warning">
              有未保存的准备规格修改；保存后才能完成准备或使用撤销/重做。
            </InlineNotice>
          ) : null}
          {layerReadyMismatch ? (
            <ContextBanner
              tone="warning"
              title="分层用立绘不在本次审计范围"
              description="请重新检测当前分层用立绘，或改用审计过的主体图，再完成准备。"
            />
          ) : null}

          <section className={styles.viewportCard} aria-label="检测视图" data-testid="detection-card">
            <header className={styles.viewportHeader}>
              <div className={styles.viewportHeading}>
                <h2 className={styles.sectionTitle}>检测视图</h2>
                <p className={styles.muted}>
                  {audit ? `第 ${auditsQuery.data?.length ?? 0} 次` : '尚未检测'}
                </p>
              </div>
              <ChipGroup
                ariaLabel="预览模式"
                options={[
                  { id: 'detection', label: '检测框' },
                  { id: 'original', label: '原图' }
                ]}
                value={previewMode}
                onValueChange={(value) => setPreviewMode(value as PreparationPreviewMode)}
                disabled={busy !== null}
              />
            </header>
            <DetectionPreview
              assetId={subjectAssetId}
              overlays={overlays}
              mode={previewMode}
              loading={artVersionsQuery.isPending && artProjectId.length > 0}
              error={artVersionsQuery.isError ? '来源立绘读取失败。' : null}
            />
            <ul className={styles.gateFacts} aria-label={gateSummary} data-testid="live2d-stage-gate-strip">
              {gateItems.map((item) => {
                const presentation = stageGatePresentation(item.status)
                const value = item.detail ?? presentation.label
                return (
                  <li
                    key={item.id}
                    className={styles.gateFact}
                    data-status={item.status}
                    data-testid={`live2d-stage-gate-${item.id}`}
                    aria-label={`${item.label}：${presentation.accessibleLabel}，${value}`}
                  >
                    <span className={styles.gateFactTitle}>
                      {item.label}
                      <span className={styles.gateFactStatus}>{presentation.accessibleLabel}</span>
                    </span>
                    <span className={styles.gateFactValue}>
                      <span className={styles.gateFactDot} data-status={item.status} aria-hidden="true" />
                      <span className={styles.gateFactText}>{value}</span>
                    </span>
                  </li>
                )
              })}
            </ul>
          </section>

          <div className={styles.secondary}>
            <section className={styles.secondarySection} aria-label="准备规格与提示词">
              <h2 className={styles.secondaryTitle}>准备规格与提示词</h2>
              <PreparationEditor
                savedState={document.state}
                savedContentHash={document.contentHash}
                busy={busy !== null}
                error={null}
                onDirtyChange={setEditorDirty}
                onSave={saveDraft}
              />
            </section>

            <section className={styles.secondarySection} aria-label="角色板">
              <h2 className={styles.secondaryTitle}>角色板</h2>
              <p className={styles.muted}>角色板只用来对照修层与绑定，不进入分层器。</p>
              {view.characterReferenceBoardAssetId ? (
                <AssetPreview
                  assetId={view.characterReferenceBoardAssetId}
                  label="角色板"
                  fallback="角色板预览不可用"
                />
              ) : (
                <p className={styles.muted}>尚未设置角色板。</p>
              )}
              <dl className={styles.boardFacts}>
                <div>
                  <dt>生成</dt>
                  <dd>{view.characterReferenceBoardAssetId ? '已生成' : '尚未生成'}</dd>
                </div>
                <div>
                  <dt>依据</dt>
                  <dd>
                    {sourceVersionLabel} · {promptVersionLabel}
                  </dd>
                </div>
                <div>
                  <dt>组成</dt>
                  <dd>{view.characterReferenceBoardAssetId ? '主视图 1 张' : '无'}</dd>
                </div>
                <div>
                  <dt>用途</dt>
                  <dd>对照修层、绑定参考</dd>
                </div>
                <div>
                  <dt>输入</dt>
                  <dd>不进入分层器，分层只读来源立绘</dd>
                </div>
                <div>
                  <dt>检测摘要</dt>
                  <dd>
                    {audit?.report
                      ? `${audit.report.checks.length} 项检查 · ${suggestions.length} 条建议`
                      : '尚未检测'}
                  </dd>
                </div>
                <div>
                  <dt>检测记录</dt>
                  <dd>{auditStatusText}</dd>
                </div>
                <div>
                  <dt>待处理</dt>
                  <dd>{suggestions[0]?.message ?? '无'}</dd>
                </div>
              </dl>
              <div className={styles.subSection}>
                <h3 className={styles.secondaryTitle}>接下来</h3>
                <ul className={styles.boardNext}>
                  <li>带着来源立绘进入分层，自动分解初始图层。</li>
                  <li>绑定页把角色板放在副屏对照五官与配色。</li>
                </ul>
              </div>
            </section>

            <section className={styles.secondarySection} aria-label="生成与候选">
              <h2 className={styles.secondaryTitle}>生成与候选</h2>
              <ChipGroup
                ariaLabel="候选数量"
                options={[
                  { id: '2', label: '2 张' },
                  { id: '3', label: '3 张' },
                  { id: '4', label: '4 张' }
                ]}
                value={readyArtCount}
                onValueChange={setReadyArtCount}
                disabled={busy !== null}
              />
              {!chatModel ? (
                <InlineNotice tone="warning">
                  需要启用的对话模型才能生成候选；手动上传不需要 Provider。
                </InlineNotice>
              ) : null}
              {!planHash ? <p className={styles.muted}>先生成准备计划，才能按计划生成候选。</p> : null}
              <div ref={uploadSectionRef}>
                <ReadyArtUpload
                  busy={busy === 'upload'}
                  error={view.target === null ? '先保存准备目标，再上传分层用立绘。' : null}
                  auditPending={audit?.status === 'queued' || audit?.status === 'running'}
                  disabled={busy !== null || view.target === null}
                  onUpload={upload}
                />
              </div>
              <ReadyArtCandidates
                editRuns={allEditRuns}
                busy={busy === 'accept' || busy === 'reject'}
                error={null}
                onAccept={accept}
                onReject={reject}
              />
              {runs.map((entry) => {
                const editRun = linkedEditRun(entry.id)
                return (
                  <AgentRunPanel
                    key={entry.id}
                    runId={entry.id}
                    title={entry.label}
                    editRun={editRun ? { id: editRun.id, status: editRun.status } : null}
                    onAcceptEditRun={accept}
                    onRejectEditRun={reject}
                  />
                )
              })}
            </section>
          </div>
        </div>
      </WorkbenchLayout>

      <VisionConsentDialog
        open={visionOpen}
        providers={providersQuery.data ?? []}
        imageCount={VISION_IMAGE_COUNT}
        busy={busy === 'vision-audit'}
        error={visionError}
        onCancel={() => setVisionOpen(false)}
        onConfirm={startVisionAudit}
      />
    </>
  )
}
