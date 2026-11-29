import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  ChipGroup,
  ImageFrame,
  InlineNotice,
  PageHeader,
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
import { formatDateTime } from '@studio/format'
import { useAssetUrl } from '@studio/hooks'
import { AgentRunPanel } from '../agents/AgentRunPanel'
import { live2dKeys } from '../api/keys'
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
} from '../api/mutations'
import {
  getLive2DProject,
  getLive2DDocument,
  getLive2DVersion,
  listLive2DAudits,
  listLive2DDocuments,
  listLive2DEditRuns,
  listLive2DOperations
} from '../api/queries'
import type { Live2DAuditDto, Live2DDocumentDto, Live2DEditRunDto } from '../api/types'
import { PreparationEditor } from '../components/PreparationEditor'
import { ReadyArtCandidates } from '../components/ReadyArtCandidates'
import { ReadyArtUpload } from '../components/ReadyArtUpload'
import { SourceArtCard } from '../components/SourceArtCard'
import { SuitabilityReport } from '../components/SuitabilityReport'
import { VisionConsentDialog, type VisionConsentInput } from '../components/VisionConsentDialog'
import {
  canCompletePreparation,
  DEFAULT_PREPARATION_TARGET,
  latestAudit,
  pendingCheckIds,
  preparationAuditSubject,
  preparationDecisionsComplete,
  preparationPlanHash,
  preparationSubjectMatchesAudit,
  readPreparationDocumentView,
  readPreparationPlan,
  readPreparationTarget,
  type PreparationDraft,
  type PreparationPlan
} from './preparation-view'
import styles from './PreparationPage.module.scss'

export interface PreparationPageProps {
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

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

function shortId(value: string): string {
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value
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

export const PreparationPage: React.FC<PreparationPageProps> = ({ versionId, onDirtyChange }) => {
  const queryClient = useQueryClient()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [pageError, setPageError] = React.useState<string | null>(null)
  const [editorDirty, setEditorDirty] = React.useState(false)
  const [activeRuns, setActiveRuns] = React.useState<RunPanelEntry[]>([])
  const [visionOpen, setVisionOpen] = React.useState(false)
  const [visionError, setVisionError] = React.useState<string | null>(null)
  const [readyArtCount, setReadyArtCount] = React.useState('2')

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
        <PageHeader title="立绘准备" description="这个版本还没有可编辑的准备文档。" />
        <InlineNotice tone="warning">准备文档不可用，请刷新或切回其他版本。</InlineNotice>
      </div>
    )
  }

  const view = readPreparationDocumentView(document.state)
  const target: TargetRequirements = readPreparationTarget(document.state)
  const plan = view.plan
  const audit: Live2DAuditDto | null = latestAudit(auditsQuery.data ?? [])
  const pending = pendingCheckIds(audit)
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

  const actionStatus = busy !== null ? '正在处理…' : dirty ? '有未保存的修改' : '准备阶段操作'

  return (
    <>
      <WorkbenchLayout
        context={
          <div className={styles.column}>
            <SourceArtCard
              artVersion={sourceArt}
              promptVersionNumber={promptVersionQuery.data?.versionNumber ?? null}
              loading={artVersionsQuery.isPending && artProjectId.length > 0}
              error={artVersionsQuery.isError ? '来源立绘读取失败。' : null}
            />
            <SuitabilityReport audit={audit} busy={busy === 'decision'} error={null} onDecide={decide} />
            <section className={styles.card} aria-label="视觉审计授权">
              <h2 className={styles.cardTitle}>视觉审计授权</h2>
              <p className={styles.muted}>
                脚本审计完全在本机运行；视觉审计需要你选择模型并明确同意发送 {VISION_IMAGE_COUNT} 张主体图。
              </p>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  setVisionError(null)
                  setVisionOpen(true)
                }}
              >
                配置视觉审计
              </Button>
            </section>
          </div>
        }
        inspector={
          <div className={styles.column}>
            <PreparationEditor
              savedState={document.state}
              savedContentHash={document.contentHash}
              busy={busy !== null}
              error={null}
              onDirtyChange={setEditorDirty}
              onSave={saveDraft}
            />
            <section className={styles.card} aria-label="角色设定板">
              <h2 className={styles.cardTitle}>角色设定板</h2>
              <p className={styles.muted}>参考板只帮助修层与绑定，不会作为分层输入，也不能替代分层用立绘。</p>
              {view.characterReferenceBoardAssetId ? (
                <AssetPreview
                  assetId={view.characterReferenceBoardAssetId}
                  label="角色设定板"
                  fallback="设定板预览不可用"
                />
              ) : (
                <p className={styles.muted}>尚未设置角色设定板。</p>
              )}
            </section>
            <section className={styles.card} aria-label="生成控制">
              <h2 className={styles.cardTitle}>生成控制</h2>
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
              <Button
                variant="primary"
                size="sm"
                disabled={!decisionsComplete || !planHash || !chatModel || dirty || busy !== null}
                onClick={generateReadyArt}
              >
                生成分层用立绘候选
              </Button>
              {!chatModel ? (
                <InlineNotice tone="warning">
                  需要启用的对话模型才能生成候选；手动上传不需要 Provider。
                </InlineNotice>
              ) : null}
              {!planHash ? <p className={styles.muted}>先生成准备计划，才能按计划生成候选。</p> : null}
            </section>
          </div>
        }
        actionBar={
          <ActionBar busy={busy !== null} status={actionStatus}>
            <Button
              variant="secondary"
              disabled={busy !== null || !subjectAssetId}
              onClick={startScriptAudit}
            >
              开始脚本审计
            </Button>
            <Button
              variant="secondary"
              disabled={busy !== null || !subjectAssetId}
              onClick={() => {
                setVisionError(null)
                setVisionOpen(true)
              }}
            >
              视觉审计
            </Button>
            <Button
              variant="secondary"
              disabled={!decisionsComplete || dirty || busy !== null}
              onClick={generatePlan}
            >
              生成准备计划
            </Button>
            <Button
              variant="quiet"
              disabled={busy !== null || view.useSourceDirectly}
              onClick={chooseSourceDirectly}
            >
              使用原立绘
            </Button>
            <Button variant="quiet" data-testid="document-undo" disabled={!canUndo} onClick={undo}>
              撤销
            </Button>
            <Button variant="quiet" data-testid="document-redo" disabled={!canRedo} onClick={redo}>
              重做
            </Button>
            <Button variant="primary" disabled={!completeEnabled} onClick={complete}>
              完成准备
            </Button>
          </ActionBar>
        }
      >
        <div className={styles.page} data-testid="preparation-page">
          <PageHeader
            eyebrow="Live2D 立绘准备"
            title="立绘准备"
            description={`第 ${versionQuery.data?.versionNumber ?? '—'} 版 · 来源立绘第 ${versionQuery.data?.sourceArtVersionNumber ?? '—'} 版`}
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

          <section className={styles.card} aria-label="图像对比">
            <header className={styles.cardHeader}>
              <h2 className={styles.cardTitle}>图像对比</h2>
              {view.ready ? <StatusPill label="准备已完成" tone="success" /> : null}
            </header>
            <div className={styles.comparison}>
              <AssetPreview
                assetId={sourceArt?.artworkAssetId ?? null}
                label="来源立绘"
                fallback="来源立绘不可用"
              />
              <span className={styles.arrow} aria-hidden="true">
                →
              </span>
              <AssetPreview
                assetId={
                  view.useSourceDirectly ? (sourceArt?.artworkAssetId ?? null) : view.layerReadyArtAssetId
                }
                label={view.useSourceDirectly ? '直接使用来源立绘' : '分层用立绘'}
                fallback="尚未选择分层用立绘"
              />
            </div>
            {layerReadyMismatch ? (
              <InlineNotice tone="warning">
                当前分层用立绘不在本次审计的主体范围内，请重新审计后再完成准备。
              </InlineNotice>
            ) : null}
          </section>

          <section className={styles.card} aria-label="审计进度">
            <header className={styles.cardHeader}>
              <h2 className={styles.cardTitle}>审计进度</h2>
              {audit ? (
                <StatusPill
                  label={audit.status === 'preview_ready' ? '报告就绪' : audit.status}
                  tone={
                    audit.status === 'preview_ready'
                      ? 'success'
                      : audit.status === 'failed'
                        ? 'danger'
                        : 'accent'
                  }
                />
              ) : null}
            </header>
            {audit ? (
              <dl className={styles.auditMeta}>
                <div>
                  <dt>审计主体</dt>
                  <dd>{shortId(audit.subjectAssetId)}</dd>
                </div>
                <div>
                  <dt>完成时间</dt>
                  <dd>{audit.finishedAt ? formatDateTime(audit.finishedAt) : '尚未完成'}</dd>
                </div>
                <div>
                  <dt>待决策</dt>
                  <dd>{pending.length} 项</dd>
                </div>
              </dl>
            ) : (
              <p className={styles.muted}>还没有审计；先运行脚本审计建立确定性报告。</p>
            )}
          </section>

          <ReadyArtCandidates
            editRuns={allEditRuns}
            busy={busy === 'accept' || busy === 'reject'}
            error={null}
            onAccept={accept}
            onReject={reject}
          />

          <ReadyArtUpload
            busy={busy === 'upload'}
            error={view.target === null ? '先保存准备目标，再上传分层用立绘。' : null}
            auditPending={audit?.status === 'queued' || audit?.status === 'running'}
            disabled={busy !== null || view.target === null}
            onUpload={upload}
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
