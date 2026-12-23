import React from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Ellipsis } from 'lucide-react'
import {
  ActionBar,
  Banner,
  Button,
  ChatMessage,
  Icon,
  InlineNotice,
  Menu,
  TabList,
  Thumbnail,
  useNotification
} from '@agent2live/ui-kit'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  buildBoardReferencePlan,
  isTerminalRunStatus,
  plannedBoardImageCount,
  type AgentRunStatus,
  type BoardExpressionRetryAction,
  type BoardReferenceAsset
} from '@agent2live/contracts'
import {
  interruptAgentRun,
  listArtVersions,
  listProviders,
  queryKeys,
  steerAgentRun,
  type ArtVersionDto
} from '@studio/api'
import { failureText, StudioError, StudioLoading, WorkbenchLayout } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import { live2dKeys } from '../../api/keys'
import type { Live2DEditRunDto } from '../../api/types'
import {
  acceptEditRun,
  rejectEditRun,
  replaceLive2DBoardPrompt,
  setLive2DStage,
  startLive2DBoardPrompt,
  uploadLive2DPreparationSource
} from '../../api/mutations'
import {
  getLive2DDocument,
  getLive2DProject,
  getLive2DVersion,
  listLive2DDocuments,
  listLive2DEditRuns
} from '../../api/queries'
import {
  AgentChat,
  AgentModelSelect,
  agentMessageAuthorProps,
  agentMessageDisplays,
  MessageActions,
  useAgentSessions
} from '@renderer/shared'
import type { AgentMessageDisplay } from '@renderer/shared'
import { AGENT_ENTRYPOINTS } from '../../agent-entrypoints'
import { AgentRunPanel } from '../../components/assistant'
import {
  BoardCompareModal,
  BoardGenerationModal,
  FullPromptModal,
  ProposalModal
} from '../../components/modals'
import { AssetCanvas } from '../../components/preparation'
import { live2dHref } from '../../view-state'
import {
  boardPromptDiff,
  boardPromptSections,
  boardPromptStats,
  live2dPreparationPromptIsStale,
  readLive2DPreparationV2
} from './preparation-view'
import styles from './PreparationView.module.scss'

export interface PreparationViewProps {
  versionId: string
  onDirtyChange?: (dirty: boolean) => void
  onActivityChange?: (activity: 'idle' | 'writing_prompt' | 'generating_board') => void
}

type AssetMode = 'source' | 'board'

type BadgeTone = 'neutral' | 'warning' | 'accent'

interface BarAction {
  label: string
  variant: 'primary' | 'secondary'
  disabled?: boolean
  onClick(): void
}

interface BarModel {
  status: string
  meta: string | null
  actions: BarAction[]
}

interface FooterLink {
  label: string
  disabled?: boolean
  onClick(): void
}

interface FooterModel {
  text: string
  link: FooterLink | null
}

interface GeneratingCardProps {
  progress: number | null
}

interface ViewTabsProps {
  value: AssetMode
  onValueChange(value: AssetMode): void
}

interface BadgeProps {
  tone: BadgeTone
  children: React.ReactNode
}

const PROMPT_PROPOSAL_SCHEMAS = [LIVE2D_BOARD_PROMPT_SCHEMA]

const BOARD_CANDIDATE_SCHEMAS = [LIVE2D_BOARD_GENERATION_SCHEMA]

function actionFailureTitle(action: string): string {
  switch (action) {
    case 'prompt':
      return '提示词生成失败'
    case 'board':
      return '角色板生成失败'
    case 'save-prompt':
      return '提示词保存失败'
    case 'upload-source':
      return '来源立绘上传失败'
    case 'enter-layers':
      return '进入分层失败'
    case 'cancel':
    case 'cancel-generation':
      return '取消操作失败'
    case 'accept':
    case 'reject':
      return '操作失败'
    default:
      return '操作失败'
  }
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function artSizeText(artVersion: ArtVersionDto): string | null {
  const width = positiveNumber(artVersion.validation.width)
  const height = positiveNumber(artVersion.validation.height)
  return width !== null && height !== null ? `${width} × ${height}` : null
}

/** 来源确认时间用相对日期，和页面上的版本信息保持同一阅读层级。 */
function formatArtworkTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const startOfDay = (candidate: Date): number =>
    new Date(candidate.getFullYear(), candidate.getMonth(), candidate.getDate()).getTime()
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000)
  if (days === 0) return `今天 ${time}`
  if (days === 1) return `昨天 ${time}`
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
}

interface BoardPreviewItemProps {
  assetId: string
  label: string
  role: string
  main?: boolean
  selected: boolean
  onSelect(assetId: string): void
}

const BoardPreviewItem: React.FC<BoardPreviewItemProps> = ({
  assetId,
  label,
  role,
  main = false,
  selected,
  onSelect
}) => {
  const { url } = useAssetUrl(assetId)
  return (
    <figure
      className={styles.referenceItem}
      data-testid={main ? 'board-main-item' : 'board-reference-item'}
      data-role={role}
      data-selected={selected ? 'true' : 'false'}
    >
      <Button
        variant="quiet"
        size="sm"
        className={styles.referenceButton!}
        disabled={url === null}
        aria-label={main ? `查看${label}` : `查看参考图 ${label}`}
        aria-pressed={selected}
        onClick={() => onSelect(assetId)}
      >
        {url === null ? (
          <span className={styles.referencePlaceholder} aria-hidden="true" />
        ) : (
          <Thumbnail
            className={styles.referenceImage}
            src={url}
            alt={main ? `${label}缩略图` : `参考图 ${label}`}
          />
        )}
      </Button>
      <figcaption className={styles.referenceLabel}>{label}</figcaption>
    </figure>
  )
}

function proposalPrompt(run: Live2DEditRunDto | null): string | null {
  const value = run?.candidateState?.boardPrompt
  return typeof value === 'string' && value.length > 0 ? value : null
}

function proposalFeedback(run: Live2DEditRunDto | null): string {
  const value = run?.context.feedback
  return typeof value === 'string' ? value.trim() : ''
}

function proposalOrdinal(runs: readonly Live2DEditRunDto[], id: string | null): number {
  if (id === null) return 1
  const proposals = runs
    .filter((run) => PROMPT_PROPOSAL_SCHEMAS.includes(run.proposalSchema))
    .slice()
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
  const index = proposals.findIndex((run) => run.id === id)
  return index >= 0 ? index + 1 : Math.max(1, proposals.length)
}

const GeneratingCard: React.FC<GeneratingCardProps> = ({ progress }) => (
  <div className={styles.generatingCard} aria-label="正在生成角色板">
    <div className={styles.generatingSkeleton} />
    <strong>正在生成角色板</strong>
    {progress === null ? null : <span>{progress}%</span>}
  </div>
)

const ViewTabs: React.FC<ViewTabsProps> = ({ value, onValueChange }) => (
  <TabList
    variant="segmented"
    size="sm"
    label="图片视图"
    value={value}
    onValueChange={(id) => onValueChange(id as AssetMode)}
    items={[
      { id: 'source', label: '来源立绘' },
      { id: 'board', label: '角色板' }
    ]}
  />
)

const Badge: React.FC<BadgeProps> = ({ tone, children }) => (
  <span className={styles.badge} data-tone={tone}>
    {children}
  </span>
)

/** 子任务结算提示只读展示，不提供复制、重发与重试操作。 */
function preparationMessageActions(
  message: AgentMessageDisplay,
  retryTarget: AgentMessageDisplay | undefined,
  start: (intent: string) => void
): React.ReactNode {
  if (message.role === 'system') return null
  if (message.role === 'user') {
    return <MessageActions role="user" text={message.text} onResend={start} />
  }
  return (
    <MessageActions
      role="assistant"
      text={message.text}
      {...(retryTarget === undefined ? {} : { onRetry: () => start(retryTarget.text) })}
    />
  )
}

export const PreparationView: React.FC<PreparationViewProps> = ({
  versionId,
  onDirtyChange,
  onActivityChange
}) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const params = useParams<{ characterId?: string }>()
  const { notify } = useNotification()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [activeRuns, setActiveRuns] = React.useState<
    Array<{ id: string; label: string; sessionId?: string }>
  >([])
  const [boardProgress, setBoardProgress] = React.useState<number | null>(null)
  const [lastPromptFeedback, setLastPromptFeedback] = React.useState('')
  const [promptFailed, setPromptFailed] = React.useState(false)
  const [promptStartedAt, setPromptStartedAt] = React.useState<number | null>(null)
  const [promptElapsedSeconds, setPromptElapsedSeconds] = React.useState(0)
  const [assetMode, setAssetMode] = React.useState<AssetMode>('source')
  const [selectedReferenceAssetId, setSelectedReferenceAssetId] = React.useState<string | null>(null)
  const [proposalRunId, setProposalRunId] = React.useState<string | null>(null)
  const [promptModalOpen, setPromptModalOpen] = React.useState(false)
  const [promptEditing, setPromptEditing] = React.useState(false)
  const [promptDraft, setPromptDraft] = React.useState('')
  const [compareOpen, setCompareOpen] = React.useState(false)
  const [boardModalOpen, setBoardModalOpen] = React.useState(false)
  const [retryActions, setRetryActions] = React.useState<BoardExpressionRetryAction[] | null>(null)
  const uploadRef = React.useRef<HTMLInputElement>(null)
  const composerRef = React.useRef<HTMLTextAreaElement>(null)
  const editorRef = React.useRef<HTMLTextAreaElement>(null)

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
  const documentsQuery = useQuery({
    queryKey: live2dKeys.documents(versionId),
    queryFn: ({ signal }) => listLive2DDocuments(versionId, signal)
  })
  const documentId = documentsQuery.data?.find((candidate) => candidate.kind === 'preparation')?.id ?? ''
  const documentQuery = useQuery({
    queryKey: live2dKeys.document(documentId),
    queryFn: ({ signal }) => getLive2DDocument(documentId, signal),
    enabled: documentId.length > 0
  })
  const editRunsQuery = useQuery({
    queryKey: live2dKeys.editRuns(documentId),
    queryFn: ({ signal }) => listLive2DEditRuns(documentId, signal),
    enabled: documentId.length > 0
  })
  const providersQuery = useQuery({
    queryKey: queryKeys.providers,
    queryFn: ({ signal }) => listProviders(signal)
  })
  const chat = useAgentSessions({
    entrypoint: AGENT_ENTRYPOINTS.prepare,
    scopeKind: 'live2dDocument',
    scopeId: documentId
  })

  const preparationDocument = documentQuery.data
  const view = readLive2DPreparationV2(preparationDocument?.state ?? {})
  const sourceAssetId = view.source.assetId ?? sourceArt?.artworkAssetId ?? null
  const promptProposal =
    editRunsQuery.data?.find(
      (run) => run.status === 'preview_ready' && PROMPT_PROPOSAL_SCHEMAS.includes(run.proposalSchema)
    ) ?? null
  const stalePromptProposal =
    promptProposal === null
      ? (editRunsQuery.data?.find(
          (run) => run.status === 'stale' && PROMPT_PROPOSAL_SCHEMAS.includes(run.proposalSchema)
        ) ?? null)
      : null
  const boardCandidate =
    editRunsQuery.data?.find(
      (run) => run.status === 'preview_ready' && BOARD_CANDIDATE_SCHEMAS.includes(run.proposalSchema)
    ) ?? null
  const promptRunning = activeRuns.some((run) => run.label === '角色板提示词')
  const boardGenerating = activeRuns.some((run) => run.label === '角色板生成')
  const promptStale = live2dPreparationPromptIsStale(view)
  const sourceMissing = sourceAssetId === null
  const interactionLocked = sourceMissing || busy !== null || promptRunning || boardGenerating
  const boardAssetId = boardCandidate?.afterAssetIds[0] ?? view.boardArtAssetId
  const boardCandidateView =
    boardCandidate?.candidateState === null || boardCandidate === null
      ? null
      : readLive2DPreparationV2(boardCandidate.candidateState)
  const boardReferenceAssets =
    assetMode === 'board' ? (boardCandidateView?.boardReferenceAssets ?? view.boardReferenceAssets) : []
  const boardReferencePlan = buildBoardReferencePlan(view.boardPrompt ?? '', view.target)
  const plannedBoardImages = plannedBoardImageCount(boardReferencePlan)
  const boardExpressionFailures = boardCandidateView?.boardExpressionFailures ?? view.boardExpressionFailures
  const selectedReference =
    boardReferenceAssets.find((reference) => reference.assetId === selectedReferenceAssetId) ?? null
  const shownAssetId = assetMode === 'board' ? (selectedReference?.assetId ?? boardAssetId) : sourceAssetId
  const shownAssetLabel = assetMode === 'board' ? (selectedReference?.label ?? '角色板') : '来源立绘'
  const shownAssetUrl = useAssetUrl(shownAssetId)
  const referenceAssetKey = boardReferenceAssets.map((reference) => reference.assetId).join('|')
  const promptSections = boardPromptSections(view.boardPrompt)
  const promptStats = boardPromptStats(view.boardPrompt)
  const previewSections = promptSections.slice(0, 2)
  const promptProposalId = promptProposal?.id ?? null
  const activeProposal =
    editRunsQuery.data?.find(
      (run) => run.id === proposalRunId && PROMPT_PROPOSAL_SCHEMAS.includes(run.proposalSchema)
    ) ?? null
  const activeProposalPrompt = proposalPrompt(activeProposal)
  const activeProposalFeedback = proposalFeedback(activeProposal)
  const activeProposalExpired = activeProposal?.status === 'stale'
  const activeProposalNumber = proposalOrdinal(editRunsQuery.data ?? [], activeProposal?.id ?? null)
  const activeProposalDiff = boardPromptDiff(view.boardPrompt, activeProposalPrompt)
  const proposalRunCount =
    editRunsQuery.data?.filter((run) => PROMPT_PROPOSAL_SCHEMAS.includes(run.proposalSchema)).length ?? 0
  const promptDirty = promptEditing && promptDraft !== (view.boardPrompt ?? '')

  React.useEffect(() => {
    onDirtyChange?.(promptDirty)
  }, [onDirtyChange, promptDirty])

  React.useEffect(() => {
    onActivityChange?.(boardGenerating ? 'generating_board' : promptRunning ? 'writing_prompt' : 'idle')
  }, [boardGenerating, onActivityChange, promptRunning])

  React.useEffect(() => {
    return () => onActivityChange?.('idle')
  }, [onActivityChange])

  React.useEffect(() => {
    if (promptProposalId === null) return
    setProposalRunId(promptProposalId)
    setPromptModalOpen(false)
    setPromptEditing(false)
  }, [promptProposalId])

  React.useEffect(() => {
    if (view.boardArtAssetId !== null) setAssetMode('board')
    else if (view.boardPrompt !== null) setAssetMode('board')
    else setAssetMode('source')
  }, [view.boardArtAssetId, view.boardPrompt])

  React.useEffect(() => {
    setSelectedReferenceAssetId(null)
  }, [assetMode, boardAssetId, referenceAssetKey])

  const selectReference = (assetId: string): void => {
    setSelectedReferenceAssetId((current) => (current === assetId ? null : assetId))
  }

  React.useEffect(() => {
    if (!promptRunning || promptStartedAt === null) {
      setPromptElapsedSeconds(0)
      return
    }
    const update = (): void => {
      setPromptElapsedSeconds(Math.max(0, Math.floor((Date.now() - promptStartedAt) / 1000)))
    }
    update()
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  }, [promptRunning, promptStartedAt])

  React.useEffect(() => {
    if (promptEditing) editorRef.current?.focus()
  }, [promptEditing])

  const invalidate = React.useCallback(async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: live2dKeys.document(documentId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.editRuns(documentId) })
    ])
  }, [documentId, queryClient, versionId])

  const runAction = async <T,>(name: string, action: () => Promise<T>): Promise<T | null> => {
    setBusy(name)
    try {
      return await action()
    } catch (error) {
      notify({ tone: 'danger', title: actionFailureTitle(name), message: failureText(error) })
      return null
    } finally {
      setBusy(null)
    }
  }

  const startPrompt = (input = chat.draft): void => {
    if (preparationDocument === undefined) return
    void runAction('prompt', async () => {
      const submitted = input.trim()
      setLastPromptFeedback(submitted)
      setPromptFailed(false)
      const started = await startLive2DBoardPrompt(preparationDocument.id, {
        feedback: submitted,
        ...(chat.currentSessionId === null ? {} : { sessionId: chat.currentSessionId }),
        ...(chat.model === null ? {} : { model: chat.model })
      })
      chat.commitSend(started.sessionId)
      setActiveRuns((current) => [
        ...current,
        { id: started.agentRunId, label: '角色板提示词', sessionId: started.sessionId }
      ])
      setPromptStartedAt(Date.now())
    })
  }

  const openBoardGeneration = (actions?: BoardExpressionRetryAction[]): void => {
    if (view.boardPromptHash === null) return
    setRetryActions(actions ?? null)
    setBoardModalOpen(true)
  }

  const accept = (run: Live2DEditRunDto): void => {
    if (preparationDocument === undefined) return
    void runAction('accept', async () => {
      await acceptEditRun(preparationDocument.id, run.id, preparationDocument.rowVersion)
      setProposalRunId(null)
      await invalidate()
    })
  }

  const reject = (run: Live2DEditRunDto): void => {
    if (preparationDocument === undefined) return
    void runAction('reject', async () => {
      await rejectEditRun(preparationDocument.id, run.id)
      setProposalRunId(null)
      await invalidate()
    })
  }

  const savePrompt = (prompt: string): void => {
    if (preparationDocument === undefined) return
    void runAction('save-prompt', async () => {
      await replaceLive2DBoardPrompt(preparationDocument.id, { prompt }, preparationDocument.rowVersion)
      setPromptModalOpen(false)
      setPromptEditing(false)
      await invalidate()
    })
  }

  const uploadSource = (file: File): void => {
    if (preparationDocument === undefined) return
    void runAction('upload-source', async () => {
      await uploadLive2DPreparationSource(preparationDocument.id, file, preparationDocument.rowVersion)
      await invalidate()
    })
  }

  const cancelPrompt = (): void => {
    const run = activeRuns.find((candidate) => candidate.label === '角色板提示词')
    if (run === undefined) return
    void runAction('cancel', async () => {
      await interruptAgentRun(run.id)
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(run.id) })
      setPromptStartedAt(null)
      setActiveRuns((current) => current.filter((candidate) => candidate.id !== run.id))
    })
  }

  const cancelGeneration = (): void => {
    const run = activeRuns.find((candidate) => candidate.label === '角色板生成')
    if (run === undefined) return
    void runAction('cancel-generation', async () => {
      await interruptAgentRun(run.id)
      setBoardProgress(null)
      setActiveRuns((current) => current.filter((candidate) => candidate.id !== run.id))
    })
  }

  const activePromptRun = activeRuns.find((run) => run.label === '角色板提示词') ?? null

  const submitPromptSteer = async (text = chat.draft): Promise<boolean> => {
    const trimmed = text.trim()
    if (activePromptRun === null || trimmed.length === 0) return false
    const sent = await runAction('steer', async () => {
      await steerAgentRun(activePromptRun.id, { text: trimmed })
      chat.setDraft('')
      return true
    })
    return sent === true
  }

  const settleRun = (runId: string, status: AgentRunStatus): void => {
    if (!isTerminalRunStatus(status)) return
    setBoardProgress(null)
    const run = activeRuns.find((candidate) => candidate.id === runId)
    setActiveRuns((current) => current.filter((candidate) => candidate.id !== runId))
    if (run?.label === '角色板提示词') {
      setPromptStartedAt(null)
      setPromptFailed(status === 'failed' || status === 'unknown_outcome')
      if (status === 'failed' || status === 'unknown_outcome') chat.setDraft(lastPromptFeedback)
      void chat.refresh()
    } else if (status !== 'completed' && status !== 'cancelled') {
      notify({
        tone: 'danger',
        title: '角色板生成未完成',
        message: `运行状态：${status}`
      })
    }
    void invalidate()
  }

  const openPromptModal = (): void => {
    if (view.boardPrompt === null) return
    setProposalRunId(null)
    setPromptModalOpen(true)
    setPromptEditing(false)
  }

  const closePromptModal = (): void => {
    setPromptModalOpen(false)
    setPromptEditing(false)
  }

  const beginPromptEdit = (): void => {
    setPromptDraft(view.boardPrompt ?? '')
    setPromptEditing(true)
  }

  const cancelPromptEdit = (): void => {
    setPromptEditing(false)
    setPromptDraft('')
  }

  const confirmPromptEdit = (): void => {
    savePrompt(promptDraft)
  }

  const rejectActiveProposal = (): void => {
    if (activeProposal !== null) reject(activeProposal)
  }

  const applyActiveProposal = (): void => {
    if (activeProposal !== null) accept(activeProposal)
  }

  const retryExpiredProposal = (): void => {
    const input = activeProposalFeedback
    setProposalRunId(null)
    startPrompt(input)
  }

  const openOriginal = (): void => {
    if (shownAssetUrl.url === null) return
    window.open(shownAssetUrl.url, '_blank', 'noopener,noreferrer')
  }

  const downloadShown = (): void => {
    if (shownAssetUrl.url === null) return
    const anchor = window.document.createElement('a')
    anchor.href = shownAssetUrl.url
    anchor.download = `${shownAssetLabel}.png`
    anchor.rel = 'noopener'
    window.document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  }

  const focusComposer = (): void => {
    composerRef.current?.focus()
  }

  const changeInput = (): void => {
    if (chat.draft.length === 0) chat.setDraft(lastPromptFeedback)
    focusComposer()
  }

  const chooseSource = (): void => {
    if (artProjectId.length === 0) return
    navigate(
      `/characters/${encodeURIComponent(params.characterId ?? '')}/art?project=${encodeURIComponent(artProjectId)}`
    )
  }

  const enterLayers = (): void => {
    void runAction('enter-layers', async () => {
      const version = await getLive2DVersion(versionId)
      await setLive2DStage(versionId, 'layers', version.rowVersion)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: live2dKeys.version(versionId) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.versions(version.live2dProjectId) })
      ])
      navigate(
        live2dHref({
          characterId: params.characterId ?? '',
          projectId,
          versionId,
          stage: 'layers'
        })
      )
    })
  }

  const startNewConversation = (): void => {
    chat.startNewSession()
    setLastPromptFeedback('')
    setPromptFailed(false)
    setActiveRuns((current) => current.filter((run) => run.label !== '角色板提示词'))
  }

  const selectConversation = (id: string): void => {
    chat.selectSession(id)
    setLastPromptFeedback('')
    setPromptFailed(false)
    const activeRunId = chat.sessions.find((session) => session.id === id)?.activeRunId ?? null
    if (activeRunId === null) return
    setActiveRuns((current) =>
      current.some((run) => run.id === activeRunId)
        ? current
        : [...current, { id: activeRunId, label: '角色板提示词', sessionId: id }]
    )
  }

  const busyNow = busy !== null

  let bar: BarModel
  if (activeProposal !== null) {
    bar = activeProposalExpired
      ? {
          status: '提案已过期',
          meta: '提示词已被改动',
          actions: [
            { label: '关闭', variant: 'secondary', disabled: busyNow, onClick: () => setProposalRunId(null) },
            { label: '重新生成提案', variant: 'primary', disabled: busyNow, onClick: retryExpiredProposal }
          ]
        }
      : {
          status: '提示词提案待应用',
          meta: '提案不改动当前角色板',
          actions: [
            { label: '放弃', variant: 'secondary', disabled: busyNow, onClick: rejectActiveProposal },
            {
              label: '应用全部',
              variant: 'primary',
              disabled: busyNow || activeProposalPrompt === null,
              onClick: applyActiveProposal
            }
          ]
        }
  } else if (promptModalOpen) {
    bar = promptEditing
      ? {
          status: '编辑中　未保存',
          meta: '改动替换当前提示词',
          actions: [
            { label: '取消', variant: 'secondary', disabled: busyNow, onClick: cancelPromptEdit },
            { label: '确认替换', variant: 'primary', disabled: busyNow, onClick: confirmPromptEdit }
          ]
        }
      : {
          status: `完整提示词　${String(promptStats.chars)} 字`,
          meta: proposalRunCount > 0 ? `第 ${String(proposalRunCount)} 次提案` : '手动编辑',
          actions: [
            { label: '关闭', variant: 'secondary', disabled: busyNow, onClick: closePromptModal },
            { label: '编辑提示词', variant: 'primary', disabled: busyNow, onClick: beginPromptEdit }
          ]
        }
  } else if (sourceMissing) {
    bar = {
      status: '来源立绘未确认',
      meta: '选择已确认的来源立绘',
      actions: [
        {
          label: '上传本地图片',
          variant: 'secondary',
          disabled: busyNow,
          onClick: () => uploadRef.current?.click()
        },
        {
          label: '从立绘工作台选择',
          variant: 'primary',
          disabled: busyNow || artProjectId.length === 0,
          onClick: chooseSource
        }
      ]
    }
  } else if (promptRunning) {
    bar = {
      status: '正在写提示词',
      meta: `已用时 ${String(promptElapsedSeconds)} 秒`,
      actions: [{ label: '取消', variant: 'secondary', disabled: busyNow, onClick: cancelPrompt }]
    }
  } else if (boardGenerating) {
    bar = {
      status: boardProgress === null ? '正在生成角色板' : `正在生成角色板 ${String(boardProgress)}%`,
      meta: null,
      actions: [{ label: '取消生成', variant: 'secondary', disabled: busyNow, onClick: cancelGeneration }]
    }
  } else if (promptFailed) {
    bar = {
      status: '提示词生成失败',
      meta: '输入已保留',
      actions: [
        { label: '修改输入', variant: 'secondary', disabled: busyNow, onClick: changeInput },
        {
          label: '重试',
          variant: 'primary',
          disabled: busyNow || sourceMissing,
          onClick: () => startPrompt(lastPromptFeedback)
        }
      ]
    }
  } else if (boardCandidate !== null) {
    bar = {
      status: '角色板待接受',
      meta: '接受后替换当前角色板',
      actions: [
        {
          label: '放弃',
          variant: 'secondary',
          disabled: busyNow,
          onClick: () => reject(boardCandidate)
        },
        {
          label: '接受角色板',
          variant: 'primary',
          disabled: busyNow,
          onClick: () => accept(boardCandidate)
        }
      ]
    }
  } else if (promptProposal !== null) {
    bar = {
      status: '提示词提案待应用',
      meta: '提案不改动当前角色板',
      actions: [
        {
          label: '放弃',
          variant: 'secondary',
          disabled: busyNow,
          onClick: () => reject(promptProposal)
        },
        {
          label: '查看提案',
          variant: 'primary',
          disabled: busyNow,
          onClick: () => setProposalRunId(promptProposal.id)
        }
      ]
    }
  } else if (promptStale) {
    bar = {
      status: '角色板对应的提示词已过期',
      meta: '当前角色板仍可进入分层',
      actions: [
        { label: '进入分层', variant: 'secondary', disabled: busyNow, onClick: enterLayers },
        { label: '重新生成角色板', variant: 'primary', disabled: busyNow, onClick: openBoardGeneration }
      ]
    }
  } else if (view.boardPrompt === null) {
    bar = {
      status: '角色板提示词未生成',
      meta: '在下方描述角色板',
      actions: [
        {
          label: '写提示词',
          variant: 'primary',
          disabled: busyNow || sourceMissing,
          onClick: () => startPrompt()
        }
      ]
    }
  } else if (view.boardArtAssetId === null) {
    bar = {
      status: '提示词已应用　角色板未生成',
      meta: '生成角色板后可进入分层',
      actions: [
        { label: '查看提示词', variant: 'secondary', disabled: busyNow, onClick: openPromptModal },
        {
          label: '生成角色板',
          variant: 'primary',
          disabled: busyNow || view.boardPromptHash === null,
          onClick: openBoardGeneration
        }
      ]
    }
  } else {
    bar = {
      status: '当前角色板',
      meta: null,
      actions: [
        { label: '生成角色板', variant: 'secondary', disabled: busyNow, onClick: openBoardGeneration },
        { label: '进入分层', variant: 'primary', disabled: busyNow, onClick: enterLayers }
      ]
    }
  }

  let headerBadge: { tone: BadgeTone; label: string } | null = null
  if (assetMode === 'board') {
    if (boardCandidate !== null) headerBadge = { tone: 'warning', label: '待接受' }
    else if (view.boardArtAssetId !== null && promptStale) {
      headerBadge = { tone: 'warning', label: '提示词已过期' }
    } else if (view.boardArtAssetId !== null) headerBadge = { tone: 'accent', label: '当前' }
  } else if (sourceArt !== null) {
    headerBadge = { tone: 'neutral', label: `第 ${String(sourceArt.versionNumber)} 版` }
  } else if (sourceAssetId !== null) {
    headerBadge = { tone: 'neutral', label: '本地图片' }
  }

  let footer: FooterModel
  if (assetMode === 'board') {
    if (boardGenerating) {
      footer = { text: '正在生成', link: null }
    } else if (boardCandidate !== null && boardAssetId !== null) {
      footer = {
        text: '新角色板',
        link:
          view.boardArtAssetId === null ? null : { label: '对比当前', onClick: () => setCompareOpen(true) }
      }
    } else if (view.boardArtAssetId !== null) {
      footer = {
        text: '当前角色板',
        link: { label: '下载', onClick: downloadShown, disabled: shownAssetUrl.url === null }
      }
    } else if (view.boardPrompt !== null) {
      footer = { text: '角色板待生成', link: { label: '看提示词', onClick: openPromptModal } }
    } else {
      footer = { text: '角色板待生成', link: null }
    }
  } else if (sourceArt !== null) {
    const parts = [`第 ${String(sourceArt.versionNumber)} 版`]
    const size = artSizeText(sourceArt)
    if (size !== null) parts.push(size)
    parts.push(`确认 ${formatArtworkTime(sourceArt.createdAt)}`)
    footer = {
      text: parts.join('　'),
      link: { label: '查看原图', onClick: openOriginal, disabled: shownAssetUrl.url === null }
    }
  } else {
    footer = {
      text: '来源立绘未确认',
      link: artProjectId.length > 0 ? { label: '去立绘工作台', onClick: chooseSource } : null
    }
  }

  let promptMeta: string
  if (view.boardPrompt === null) {
    promptMeta = promptRunning ? '正在写' : promptFailed ? '生成失败' : '未设定'
  } else {
    promptMeta = `${String(promptStats.chars)} 字　${String(promptStats.sections)} 段`
  }

  const canSend = chat.draft.trim().length > 0 && !interactionLocked
  const promptRunningId = activePromptRun?.id ?? null
  const displays = agentMessageDisplays(chat.messages, {
    intentKey: 'feedback',
    fallbackIntent: lastPromptFeedback
  })
  const promptCard = (
    <section
      className={styles.promptCard}
      aria-label="角色板提示词"
      data-state={boardGenerating ? 'frozen' : promptStale ? 'old' : 'default'}
    >
      <div className={styles.promptCardHead}>
        <span className={styles.promptMarker} aria-hidden="true" />
        <strong className={styles.promptTitle}>角色板提示词</strong>
        <Button
          variant="quiet"
          className={styles.promptLink!}
          disabled={view.boardPrompt === null}
          onClick={openPromptModal}
        >
          查看完整提示词
          <ChevronRight size={14} aria-hidden="true" />
        </Button>
      </div>
      <div className={styles.promptText}>
        {view.boardPrompt === null ? (
          <p className={styles.promptPlaceholder}>描述角色板，整理成完整提示词。</p>
        ) : previewSections.length === 0 ? (
          <p className={styles.promptPreview}>{view.boardPrompt}</p>
        ) : (
          previewSections.map((section, index) => (
            <p key={`${section.title ?? 'paragraph'}-${String(index)}`} className={styles.promptPreview}>
              {section.text}
            </p>
          ))
        )}
      </div>
      {promptStale ? <p className={styles.oldPromptNote}>当前角色板对应的提示词已过期</p> : null}
      <span className={styles.promptMeta}>{promptMeta}</span>
    </section>
  )

  const sourceLookupPending =
    versionQuery.isPending ||
    (projectId.length > 0 && projectQuery.isPending) ||
    (artProjectId.length > 0 && artVersionsQuery.isPending)
  if (sourceLookupPending || documentsQuery.isPending || documentId.length === 0) {
    return <StudioLoading label="正在加载立绘准备…" />
  }
  if (versionQuery.isError) {
    return <StudioError error={versionQuery.error} onRetry={() => void versionQuery.refetch()} />
  }
  if (documentsQuery.isError) {
    return <StudioError error={documentsQuery.error} onRetry={() => void documentsQuery.refetch()} />
  }
  if (documentQuery.isPending) return <StudioLoading label="正在加载准备内容…" />
  if (documentQuery.isError || preparationDocument === undefined) {
    return (
      <StudioError
        error={documentQuery.error ?? new Error('准备内容不可用')}
        onRetry={() => void documentQuery.refetch()}
      />
    )
  }

  return (
    <>
      <WorkbenchLayout
        className={styles.workbench ?? ''}
        layout="cards"
        inspectorLabel="提示词对话"
        inspectorSize="384px"
        inspector={
          <AgentChat
            title="提示词对话"
            className={styles.chatPanel ?? ''}
            sessions={chat.sessions}
            currentSessionId={chat.currentSessionId}
            draft={chat.draft}
            submitDisabled={!canSend}
            inputLabel="描述角色板"
            placeholder="描述角色板的具体需求"
            submitLabel={promptRunningId === null ? '发送' : '发送引导'}
            onDraftChange={chat.setDraft}
            onNew={startNewConversation}
            onSelect={selectConversation}
            onSubmit={() => {
              if (promptRunningId === null) startPrompt()
              else void submitPromptSteer()
            }}
            onRenameSession={chat.renameSession}
            onDeleteSession={chat.archiveSession}
            onManageModels={() => navigate('/agents?tab=models')}
            steer={{
              enabled: promptRunningId !== null,
              busy: busy !== null,
              onSend: submitPromptSteer,
              onStop: cancelPrompt
            }}
            context={promptCard}
            dock={
              stalePromptProposal !== null && activeProposal === null ? (
                <Banner tone="warning" title="提示词提案已过期">
                  重新生成后再接受，旧提案不会写回文档。
                </Banner>
              ) : null
            }
            modelSelect={() => (
              <AgentModelSelect
                providers={chat.providers}
                value={chat.model}
                disabled={interactionLocked}
                onValueChange={chat.setModel}
                onManage={() => navigate('/agents?tab=models')}
              />
            )}
            inputRef={composerRef}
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
                  {...agentMessageAuthorProps(message.role, '助手')}
                  actions={preparationMessageActions(message, retryTarget, startPrompt)}
                >
                  {message.text}
                </ChatMessage>
              )
            })}
            {promptRunning ? (
              <ChatMessage align="start" author="助手">
                <span aria-label="正在写提示词">正在写提示词…</span>
              </ChatMessage>
            ) : null}
            {boardGenerating ? (
              <ChatMessage align="start" author="助手">
                正在生成角色板。
              </ChatMessage>
            ) : null}
            {promptFailed ? (
              <ChatMessage align="start" author="助手">
                <span data-testid="prep-chat-error">请求失败，输入已保留，可重新发送。</span>
              </ChatMessage>
            ) : null}
            {displays.length === 0 && !promptRunning && !boardGenerating && !promptFailed ? (
              <ChatMessage align="start" author="助手">
                {promptStale
                  ? '提示词已更新，可重新生成角色板。'
                  : view.boardPrompt !== null
                    ? boardCandidate === null
                      ? '描述需要调整的内容，生成后查看差异。'
                      : '新角色板已就绪，确认后替换当前版本。'
                    : sourceMissing
                      ? '来源立绘尚未确认，可前往立绘工作台选择。'
                      : '描述希望的角色外观，整理为角色板提示词。'}
              </ChatMessage>
            ) : null}
            {activeRuns
              .filter(
                (run) =>
                  run.label === '角色板提示词' &&
                  (run.sessionId === undefined || run.sessionId === chat.currentSessionId)
              )
              .map((run) => (
                <span key={run.id} className={styles.runMonitor}>
                  <AgentRunPanel
                    runId={run.id}
                    title="生成角色板提示词"
                    name="助手"
                    editRun={null}
                    onRunStatusChange={(status) => settleRun(run.id, status)}
                  />
                </span>
              ))}
          </AgentChat>
        }
        actionBar={
          <ActionBar className={styles.actionBar ?? ''}>
            {bar.actions.map((action) => (
              <Button
                key={action.label}
                variant={action.variant}
                className={styles.barButton ?? ''}
                disabled={action.disabled === true}
                onClick={action.onClick}
              >
                {action.label}
              </Button>
            ))}
          </ActionBar>
        }
      >
        <div className={styles.page} data-testid="preparation-page">
          <section className={styles.imageCard}>
            <header className={styles.cardHeader}>
              <ViewTabs value={assetMode} onValueChange={setAssetMode} />
              <span className={styles.headerSpacer} />
              {headerBadge !== null ? <Badge tone={headerBadge.tone}>{headerBadge.label}</Badge> : null}
              <Menu
                label="更多图片操作"
                placement="bottom-end"
                trigger={
                  <Icon interactive label="更多图片操作" className={styles.cardMore ?? ''}>
                    <Ellipsis size={16} aria-hidden="true" />
                  </Icon>
                }
                groups={[
                  {
                    id: 'image-actions',
                    items: [
                      {
                        id: 'open-original',
                        label: '查看原图',
                        description: '打开当前图片',
                        disabled: shownAssetUrl.url === null,
                        onSelect: openOriginal
                      },
                      {
                        id: 'download',
                        label: '下载',
                        description: '保存当前图片',
                        disabled: shownAssetUrl.url === null,
                        onSelect: downloadShown
                      }
                    ]
                  }
                ]}
              />
            </header>
            <div className={styles.imageStage} role="tabpanel" aria-label={shownAssetLabel}>
              {boardGenerating ? (
                <GeneratingCard progress={boardProgress} />
              ) : assetMode === 'board' && boardAssetId === null ? (
                <div className={styles.emptyCard}>
                  <span className={styles.emptyIcon} aria-hidden="true" />
                  <strong>角色板未生成</strong>
                  <span>
                    {view.boardPrompt === null ? '先写提示词，再生成角色板' : '用底栏生成按钮生成角色板'}
                  </span>
                </div>
              ) : shownAssetId === null ? (
                <div className={styles.emptyCard}>
                  <span className={styles.emptyIcon} aria-hidden="true" />
                  <strong>来源立绘未确认</strong>
                  <span>准备阶段接受已确认的来源立绘</span>
                </div>
              ) : (
                <AssetCanvas assetId={shownAssetId} label={shownAssetLabel} empty="图片不可用" />
              )}
            </div>
            {assetMode === 'board' && boardAssetId !== null ? (
              <section
                className={styles.referenceStrip}
                aria-label="角色板图片"
                data-testid="board-reference-strip"
              >
                <BoardPreviewItem
                  assetId={boardAssetId}
                  label="主视图"
                  role="main"
                  main
                  selected={selectedReference === null}
                  onSelect={() => setSelectedReferenceAssetId(null)}
                />
                {boardReferenceAssets.map((reference, index) => (
                  <BoardPreviewItem
                    key={`${reference.role}:${reference.expressionKey ?? reference.label}:${String(index)}`}
                    assetId={reference.assetId}
                    label={reference.label}
                    role={reference.role}
                    selected={selectedReference?.assetId === reference.assetId}
                    onSelect={selectReference}
                  />
                ))}
              </section>
            ) : null}
            <footer className={styles.imageMeta}>
              <span>{footer.text}</span>
              {footer.link !== null ? (
                <Button
                  variant="quiet"
                  className={styles.footerLink!}
                  disabled={footer.link.disabled === true}
                  onClick={footer.link.onClick}
                >
                  {footer.link.label}
                </Button>
              ) : null}
            </footer>
            {assetMode === 'board' && boardExpressionFailures.length > 0 ? (
              <div className={styles.boardFailureNotice} data-testid="board-expression-failures">
                <InlineNotice tone="warning">
                  主图可用，表情未齐：
                  {boardExpressionFailures
                    .map((failure) => `${failure.label}（${failure.reason}）`)
                    .join('；')}
                </InlineNotice>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={
                    busyNow || promptStale || boardCandidate !== null || view.boardArtContentHash === null
                  }
                  onClick={() =>
                    openBoardGeneration(
                      boardExpressionFailures.map((failure) => ({
                        actionKey: failure.actionKey,
                        label: failure.label
                      }))
                    )
                  }
                >
                  重试未完成表情
                </Button>
              </div>
            ) : null}
          </section>
          <input
            ref={uploadRef}
            type="file"
            accept="image/png,image/jpeg"
            className={styles.fileInput}
            aria-label="上传本地图片"
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file !== undefined) uploadSource(file)
              event.target.value = ''
            }}
          />
          {activeRuns
            .filter((run) => run.label === '角色板生成')
            .map((run) => (
              <span key={run.id} className={styles.runMonitor}>
                <AgentRunPanel
                  runId={run.id}
                  title="生成角色板"
                  name="助手"
                  editRun={null}
                  onRunStatusChange={(status) => settleRun(run.id, status)}
                  onProgressChange={setBoardProgress}
                />
              </span>
            ))}
        </div>
      </WorkbenchLayout>

      <ProposalModal
        open={activeProposal !== null}
        prompt={activeProposalPrompt}
        feedback={activeProposalFeedback}
        refinement={view.boardPrompt !== null}
        diff={activeProposalDiff}
        promptNumber={activeProposalNumber}
        expired={activeProposalExpired}
        busy={busyNow}
        onClose={() => setProposalRunId(null)}
        onApply={applyActiveProposal}
        onReject={rejectActiveProposal}
        onRetry={retryExpiredProposal}
      />
      <FullPromptModal
        open={promptModalOpen}
        sections={promptSections}
        stats={promptStats}
        editing={promptEditing}
        draft={promptDraft}
        proposalNumber={proposalRunCount > 0 ? proposalRunCount : null}
        sourceVersionNumber={sourceArt?.versionNumber ?? 0}
        busy={busyNow}
        editorRef={editorRef}
        onClose={closePromptModal}
        onBeginEdit={beginPromptEdit}
        onCancelEdit={cancelPromptEdit}
        onDraftChange={setPromptDraft}
        onConfirm={confirmPromptEdit}
      />
      <BoardCompareModal
        open={compareOpen}
        currentAssetId={view.boardArtAssetId}
        candidateAssetId={boardCandidate?.afterAssetIds[0] ?? null}
        onClose={() => setCompareOpen(false)}
      />
      <BoardGenerationModal
        open={boardModalOpen}
        documentId={documentId}
        boardPromptHash={view.boardPromptHash}
        plannedImages={plannedBoardImages}
        expressionRetry={
          retryActions === null || view.boardArtContentHash === null
            ? null
            : { mainHash: view.boardArtContentHash, actions: retryActions }
        }
        providers={providersQuery.data ?? []}
        providersLoading={providersQuery.isPending}
        providersError={providersQuery.isError ? failureText(providersQuery.error) : null}
        onClose={() => {
          setBoardModalOpen(false)
          setRetryActions(null)
        }}
        onStarted={(agentRunId) => {
          setBoardProgress(null)
          setActiveRuns((current) => [...current, { id: agentRunId, label: '角色板生成' }])
        }}
      />
    </>
  )
}
