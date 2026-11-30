import React from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Ellipsis, Plus, Send } from 'lucide-react'
import {
  ActionBar,
  Button,
  IconButton,
  InlineNotice,
  Popover,
  Textarea,
  useNotification,
  WorkbenchLayout
} from '@agent2live/design-system'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  isTerminalRunStatus,
  type AgentRunStatus
} from '@agent2live/contracts'
import { listArtVersions, queryKeys, type ArtVersionDto } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import { live2dKeys } from '../../api/keys'
import type { Live2DEditRunDto } from '../../api/types'
import {
  acceptEditRun,
  interruptAgentRun,
  rejectEditRun,
  replaceLive2DBoardPrompt,
  startLive2DBoardGeneration,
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
import { AgentRunPanel } from '../../components/assistant'
import { BoardCompareDialog, FullPromptDialog, ProposalDialog } from '../../components/dialogs'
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
  onStatusChange?: (label: string | null) => void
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

interface AgentMessageProps {
  text: string
  tone?: 'normal' | 'error'
}

interface UserMessageProps {
  text: string
}

interface TypingMessageProps {
  label: string
}

interface GeneratingCardProps {
  progress: number | null
  promptHash: string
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

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 240)
  return '操作失败'
}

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
    case 'cancel':
    case 'cancel-generation':
      return '取消操作失败'
    case 'accept':
    case 'reject':
      return '候选操作失败'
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

function promptHashLabel(value: string | null): string {
  return value === null ? '未生成' : value.slice(0, 6)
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

const AgentMessage: React.FC<AgentMessageProps> = ({ text, tone = 'normal' }) => (
  <div className={styles.messageRow}>
    <span className={styles.agentAvatar} aria-hidden="true">
      A
    </span>
    <div className={styles.agentColumn}>
      <span className={styles.agentName}>助手</span>
      <p className={tone === 'error' ? styles.errorBubble : styles.agentBubble}>{text}</p>
    </div>
  </div>
)

const UserMessage: React.FC<UserMessageProps> = ({ text }) => (
  <div className={styles.userRow}>
    <p className={styles.userBubble}>{text}</p>
  </div>
)

const TypingMessage: React.FC<TypingMessageProps> = ({ label }) => (
  <div className={styles.messageRow}>
    <span className={styles.agentAvatar} aria-hidden="true">
      A
    </span>
    <div className={styles.agentColumn}>
      <span className={styles.agentName}>正在写</span>
      <div className={styles.typingBubble} aria-label={label}>
        <span />
        <span />
        <span />
      </div>
    </div>
  </div>
)

const GeneratingCard: React.FC<GeneratingCardProps> = ({ progress, promptHash }) => (
  <div className={styles.generatingCard} aria-label="正在生成角色板">
    <div className={styles.generatingSkeleton} />
    <strong>正在生成角色板</strong>
    <span>
      {progress === null ? '' : `${progress}%　`}提示词 {promptHash} 已冻结
    </span>
  </div>
)

const ViewTabs: React.FC<ViewTabsProps> = ({ value, onValueChange }) => (
  <div className={styles.segmented} role="tablist" aria-label="图片视图">
    <button
      type="button"
      role="tab"
      aria-selected={value === 'source'}
      data-state={value === 'source' ? 'selected' : 'idle'}
      className={styles.segment}
      onClick={() => onValueChange('source')}
    >
      来源立绘
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={value === 'board'}
      data-state={value === 'board' ? 'selected' : 'idle'}
      className={styles.segment}
      onClick={() => onValueChange('board')}
    >
      角色板
    </button>
  </div>
)

const Badge: React.FC<BadgeProps> = ({ tone, children }) => (
  <span className={styles.badge} data-tone={tone}>
    {children}
  </span>
)

export const PreparationView: React.FC<PreparationViewProps> = ({
  versionId,
  onDirtyChange,
  onActivityChange,
  onStatusChange
}) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const params = useParams<{ characterId?: string }>()
  const { notify } = useNotification()
  const [feedback, setFeedback] = React.useState('')
  const [busy, setBusy] = React.useState<string | null>(null)
  const [activeRuns, setActiveRuns] = React.useState<Array<{ id: string; label: string }>>([])
  const [boardProgress, setBoardProgress] = React.useState<number | null>(null)
  const [lastPromptFeedback, setLastPromptFeedback] = React.useState('')
  const [promptFailed, setPromptFailed] = React.useState(false)
  const [promptStartedAt, setPromptStartedAt] = React.useState<number | null>(null)
  const [promptElapsedSeconds, setPromptElapsedSeconds] = React.useState(0)
  const [assetMode, setAssetMode] = React.useState<AssetMode>('source')
  const [proposalRunId, setProposalRunId] = React.useState<string | null>(null)
  const [promptDialogOpen, setPromptDialogOpen] = React.useState(false)
  const [promptEditing, setPromptEditing] = React.useState(false)
  const [promptDraft, setPromptDraft] = React.useState('')
  const [compareOpen, setCompareOpen] = React.useState(false)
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
  const shownAssetId = assetMode === 'board' ? boardAssetId : sourceAssetId
  const shownAssetUrl = useAssetUrl(shownAssetId)
  const promptSections = boardPromptSections(view.boardPrompt)
  const promptStats = boardPromptStats(view.boardPrompt)
  const previewSections = promptSections.slice(0, 2)
  const promptHashShort = promptHashLabel(view.boardPromptHash)
  const generationHashShort = promptHashLabel(view.boardPromptHashAtGeneration)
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

  const statusLabel = (() => {
    if (promptEditing) return '编辑中　未保存'
    if (activeProposal !== null) {
      if (activeProposalExpired) return '提示词已更新'
      return view.boardPrompt === null ? '提案待应用' : '准备文档已保存'
    }
    if (promptRunning) return '正在写提示词'
    if (boardGenerating) return '正在生成角色板'
    if (boardCandidate !== null) return '角色板候选待接受'
    if (promptFailed) return '提示词生成失败'
    if (sourceMissing) return '准备文档未建立'
    if (promptStale) return '提示词已更新'
    if (promptProposal !== null) {
      return view.boardPrompt === null ? '提案待应用' : '准备文档已保存'
    }
    if (view.boardPrompt !== null && view.boardArtAssetId === null) return '提示词已应用'
    return '准备文档已保存'
  })()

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
    onStatusChange?.(statusLabel)
  }, [onStatusChange, statusLabel])

  React.useEffect(() => {
    return () => onStatusChange?.(null)
  }, [onStatusChange])

  React.useEffect(() => {
    if (promptProposalId === null) return
    setProposalRunId(promptProposalId)
    setPromptDialogOpen(false)
    setPromptEditing(false)
  }, [promptProposalId])

  React.useEffect(() => {
    if (view.boardArtAssetId !== null) setAssetMode('board')
    else if (view.boardPrompt !== null) setAssetMode('board')
    else setAssetMode('source')
  }, [view.boardArtAssetId, view.boardPrompt])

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

  const startPrompt = (input = feedback): void => {
    if (preparationDocument === undefined) return
    void runAction('prompt', async () => {
      const submitted = input.trim()
      setLastPromptFeedback(submitted)
      setPromptFailed(false)
      const started = await startLive2DBoardPrompt(preparationDocument.id, { feedback: submitted })
      setActiveRuns((current) => [...current, { id: started.agentRunId, label: '角色板提示词' }])
      setPromptStartedAt(Date.now())
      setFeedback('')
    })
  }

  const generateBoard = (): void => {
    if (preparationDocument === undefined || view.boardPromptHash === null) return
    void runAction('board', async () => {
      setBoardProgress(null)
      const started = await startLive2DBoardGeneration(preparationDocument.id, {
        boardPromptHash: view.boardPromptHash!
      })
      setActiveRuns((current) => [...current, { id: started.agentRunId, label: '角色板生成' }])
    })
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
      setPromptDialogOpen(false)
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

  const settleRun = (runId: string, status: AgentRunStatus): void => {
    if (!isTerminalRunStatus(status)) return
    setBoardProgress(null)
    const run = activeRuns.find((candidate) => candidate.id === runId)
    setActiveRuns((current) => current.filter((candidate) => candidate.id !== runId))
    if (run?.label === '角色板提示词') {
      setPromptStartedAt(null)
      setPromptFailed(status === 'failed' || status === 'unknown_outcome')
      if (status === 'failed' || status === 'unknown_outcome') setFeedback(lastPromptFeedback)
    } else if (status !== 'completed' && status !== 'cancelled') {
      notify({
        tone: 'danger',
        title: '角色板生成未完成',
        message: `运行状态：${status}`
      })
    }
    void invalidate()
  }

  const openPromptDialog = (): void => {
    if (view.boardPrompt === null) return
    setProposalRunId(null)
    setPromptDialogOpen(true)
    setPromptEditing(false)
  }

  const closePromptDialog = (): void => {
    setPromptDialogOpen(false)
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
    anchor.download = assetMode === 'board' ? '角色板.png' : '来源立绘.png'
    anchor.rel = 'noopener'
    window.document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  }

  const focusComposer = (): void => {
    composerRef.current?.focus()
  }

  const changeInput = (): void => {
    if (feedback.length === 0) setFeedback(lastPromptFeedback)
    focusComposer()
  }

  const chooseSource = (): void => {
    if (artProjectId.length === 0) return
    navigate(
      `/characters/${encodeURIComponent(params.characterId ?? '')}/art?project=${encodeURIComponent(artProjectId)}`
    )
  }

  const enterLayers = (): void => {
    navigate(
      live2dHref({
        characterId: params.characterId ?? '',
        projectId,
        versionId,
        stage: 'layers'
      })
    )
  }

  const clearConversation = (): void => {
    setFeedback('')
    setLastPromptFeedback('')
    setPromptFailed(false)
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
  } else if (promptDialogOpen) {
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
            { label: '关闭', variant: 'secondary', disabled: busyNow, onClick: closePromptDialog },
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
      meta: `提示词 ${promptHashShort} 已冻结`,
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
      status: '角色板候选待接受',
      meta: `提示词 ${promptHashShort}`,
      actions: [
        {
          label: '放弃候选',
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
      meta: `提示词 ${promptHashShort}`,
      actions: [
        { label: '进入分层', variant: 'secondary', disabled: busyNow, onClick: enterLayers },
        { label: '重新生成角色板', variant: 'primary', disabled: busyNow, onClick: generateBoard }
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
      meta: `提示词 ${promptHashShort}`,
      actions: [
        { label: '查看提示词', variant: 'secondary', disabled: busyNow, onClick: openPromptDialog },
        {
          label: '生成角色板',
          variant: 'primary',
          disabled: busyNow || view.boardPromptHash === null,
          onClick: generateBoard
        }
      ]
    }
  } else {
    bar = {
      status: '当前角色板',
      meta: `提示词 ${promptHashShort}`,
      actions: [
        { label: '生成角色板', variant: 'secondary', disabled: busyNow, onClick: generateBoard },
        { label: '进入分层', variant: 'primary', disabled: busyNow, onClick: enterLayers }
      ]
    }
  }

  let headerBadge: { tone: BadgeTone; label: string } | null = null
  if (assetMode === 'board') {
    if (boardCandidate !== null) headerBadge = { tone: 'warning', label: '候选' }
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
      footer = { text: `正在生成　提示词 ${promptHashShort}`, link: null }
    } else if (boardCandidate !== null && boardAssetId !== null) {
      footer = {
        text: `候选角色板　提示词 ${promptHashShort}`,
        link:
          view.boardArtAssetId === null ? null : { label: '对比当前', onClick: () => setCompareOpen(true) }
      }
    } else if (view.boardArtAssetId !== null) {
      footer = {
        text: `当前角色板　提示词 ${promptStale ? generationHashShort : promptHashShort}`,
        link: { label: '下载', onClick: downloadShown, disabled: shownAssetUrl.url === null }
      }
    } else if (view.boardPrompt !== null) {
      footer = { text: '角色板待生成', link: { label: '看提示词', onClick: openPromptDialog } }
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
  } else if (promptStale) {
    promptMeta = `当前 ${promptHashShort}　生成用 ${generationHashShort}`
  } else {
    promptMeta = `${String(promptStats.chars)} 字　${String(promptStats.sections)} 段　${promptHashShort}${
      boardGenerating ? '　已冻结' : ''
    }`
  }

  const showFeedbackBubble =
    (boardCandidate !== null || promptProposal !== null) && lastPromptFeedback.length > 0
  const composerFrozen = sourceMissing || promptRunning || boardGenerating
  const canSend = feedback.trim().length > 0 && !interactionLocked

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
  if (documentQuery.isPending) return <StudioLoading label="正在加载准备文档…" />
  if (documentQuery.isError || preparationDocument === undefined) {
    return (
      <StudioError
        error={documentQuery.error ?? new Error('准备文档不可用')}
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
          <div className={styles.chatCard}>
            <header className={styles.chatHeader}>
              <h2>提示词对话</h2>
              <button
                type="button"
                className={styles.clearButton}
                disabled={busyNow}
                onClick={clearConversation}
              >
                清空
              </button>
            </header>
            <section
              className={styles.promptCard}
              aria-label="角色板提示词"
              data-state={boardGenerating ? 'frozen' : promptStale ? 'old' : 'default'}
            >
              <div className={styles.promptCardHead}>
                <span className={styles.promptMarker} aria-hidden="true" />
                <strong className={styles.promptTitle}>角色板提示词</strong>
                <button
                  type="button"
                  className={styles.promptLink}
                  disabled={view.boardPrompt === null}
                  onClick={openPromptDialog}
                >
                  查看完整提示词
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
              <div className={styles.promptText}>
                {view.boardPrompt === null ? (
                  <p className={styles.promptPlaceholder}>描述角色板，整理成完整提示词。</p>
                ) : previewSections.length === 0 ? (
                  <p className={styles.promptPreview}>{view.boardPrompt}</p>
                ) : (
                  previewSections.map((section, index) => (
                    <p
                      key={`${section.title ?? 'paragraph'}-${String(index)}`}
                      className={styles.promptPreview}
                    >
                      {section.text}
                    </p>
                  ))
                )}
              </div>
              {promptStale ? <p className={styles.oldPromptNote}>当前角色板对应的提示词已过期</p> : null}
              <span className={styles.promptMeta}>{promptMeta}</span>
            </section>
            <div className={styles.conversation}>
              {stalePromptProposal !== null && activeProposal === null ? (
                <div role="alert">
                  <InlineNotice tone="warning">提示词提案已过期，请重新生成。</InlineNotice>
                </div>
              ) : null}
              <div className={styles.conversationSpacer} aria-hidden="true" />
              {promptRunning ? (
                <>
                  {lastPromptFeedback.length > 0 ? <UserMessage text={lastPromptFeedback} /> : null}
                  <TypingMessage label="正在写提示词" />
                </>
              ) : boardGenerating ? (
                <AgentMessage text="正在生成角色板。" />
              ) : promptFailed ? (
                <>
                  <AgentMessage text="描述想要的角色板，参考来源立绘写成提示词。" />
                  {lastPromptFeedback.length > 0 ? <UserMessage text={lastPromptFeedback} /> : null}
                  <AgentMessage text="请求超时，输入已保留，重新发送即可。" tone="error" />
                </>
              ) : promptStale ? (
                <AgentMessage text="提示词已更新，可重新生成角色板。" />
              ) : view.boardPrompt !== null ? (
                <>
                  <AgentMessage text="提示词已应用，底栏可生成角色板。" />
                  {showFeedbackBubble ? <UserMessage text={lastPromptFeedback} /> : null}
                  <AgentMessage
                    text={
                      boardCandidate === null
                        ? '说明需要修改的地方，先看整段差异。'
                        : '角色板候选已生成，接受后替换当前角色板。'
                    }
                  />
                </>
              ) : sourceMissing ? (
                <AgentMessage text="来源立绘未确认，请先在立绘工作台选择。" />
              ) : (
                <AgentMessage text="描述想要的角色板，参考来源立绘写成提示词。" />
              )}
              {activeRuns
                .filter((run) => run.label === '角色板提示词')
                .map((run) => (
                  <span key={run.id} className={styles.runMonitor}>
                    <AgentRunPanel
                      runId={run.id}
                      title="正在写角色板提示词"
                      editRun={null}
                      onRunStatusChange={(status) => settleRun(run.id, status)}
                    />
                  </span>
                ))}
            </div>
            <div className={styles.composer}>
              <div className={styles.composerBox} data-state={composerFrozen ? 'frozen' : 'idle'}>
                {composerFrozen ? (
                  <span className={styles.composerPlaceholder}>暂时不能输入</span>
                ) : (
                  <Textarea
                    ref={composerRef}
                    aria-label="描述角色板"
                    className={styles.composerInput ?? ''}
                    rows={1}
                    maxLength={4_000}
                    placeholder="描述角色板的具体需求"
                    disabled={interactionLocked}
                    value={feedback}
                    onValueChange={setFeedback}
                  />
                )}
                <div className={styles.composerTools}>
                  <span className={styles.composerPlus} aria-hidden="true">
                    <Plus size={14} />
                  </span>
                  <button
                    type="button"
                    className={styles.sendButton}
                    data-active={!composerFrozen && canSend ? 'true' : 'false'}
                    aria-label="发送"
                    disabled={composerFrozen || !canSend}
                    onClick={() => startPrompt()}
                  >
                    <Send size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        }
        actionBar={
          <ActionBar
            className={styles.actionBar ?? ''}
            status={
              <>
                <span className={styles.barStatus}>{bar.status}</span>
                {bar.meta !== null ? (
                  <>
                    <span className={styles.statusDivider} aria-hidden="true" />
                    <span className={styles.barMeta}>{bar.meta}</span>
                  </>
                ) : null}
              </>
            }
          >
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
              <Popover
                label="更多图片操作"
                placement="bottom-end"
                trigger={
                  <IconButton label="更多图片操作" variant="quiet" className={styles.cardMore ?? ''}>
                    <Ellipsis size={16} aria-hidden="true" />
                  </IconButton>
                }
              >
                <div className={styles.mediaMenu}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className={styles.mediaMenuItem ?? ''}
                    disabled={shownAssetUrl.url === null}
                    onClick={openOriginal}
                  >
                    查看原图
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className={styles.mediaMenuItem ?? ''}
                    disabled={shownAssetUrl.url === null}
                    onClick={downloadShown}
                  >
                    下载
                  </Button>
                </div>
              </Popover>
            </header>
            <div
              className={styles.imageStage}
              role="tabpanel"
              aria-label={assetMode === 'board' ? '角色板' : '来源立绘'}
            >
              {boardGenerating ? (
                <GeneratingCard progress={boardProgress} promptHash={promptHashShort} />
              ) : assetMode === 'board' && boardAssetId === null ? (
                <div className={styles.emptyCard}>
                  <span className={styles.emptyIcon} aria-hidden="true" />
                  <strong>角色板未生成</strong>
                  <span>
                    {view.boardPrompt === null
                      ? '先写提示词，再生成角色板'
                      : '点击底栏的生成按钮，用当前提示词生成角色板'}
                  </span>
                </div>
              ) : shownAssetId === null ? (
                <div className={styles.emptyCard}>
                  <span className={styles.emptyIcon} aria-hidden="true" />
                  <strong>来源立绘未确认</strong>
                  <span>准备阶段接受已确认的来源立绘</span>
                </div>
              ) : (
                <AssetCanvas
                  assetId={shownAssetId}
                  label={assetMode === 'board' ? '角色板' : '来源立绘'}
                  empty="图片不可用"
                />
              )}
            </div>
            <footer className={styles.imageMeta}>
              <span>{footer.text}</span>
              {footer.link !== null ? (
                <button
                  type="button"
                  className={styles.footerLink}
                  disabled={footer.link.disabled === true}
                  onClick={footer.link.onClick}
                >
                  {footer.link.label}
                </button>
              ) : null}
            </footer>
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
                  title="正在生成角色板"
                  editRun={null}
                  onRunStatusChange={(status) => settleRun(run.id, status)}
                  onProgressChange={setBoardProgress}
                />
              </span>
            ))}
        </div>
      </WorkbenchLayout>

      <ProposalDialog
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
      <FullPromptDialog
        open={promptDialogOpen}
        sections={promptSections}
        stats={promptStats}
        editing={promptEditing}
        draft={promptDraft}
        proposalNumber={proposalRunCount > 0 ? proposalRunCount : null}
        sourceVersionNumber={sourceArt?.versionNumber ?? 0}
        busy={busyNow}
        editorRef={editorRef}
        onClose={closePromptDialog}
        onBeginEdit={beginPromptEdit}
        onCancelEdit={cancelPromptEdit}
        onDraftChange={setPromptDraft}
        onConfirm={confirmPromptEdit}
      />
      <BoardCompareDialog
        open={compareOpen}
        currentAssetId={view.boardArtAssetId}
        candidateAssetId={boardCandidate?.afterAssetIds[0] ?? null}
        onClose={() => setCompareOpen(false)}
      />
    </>
  )
}
