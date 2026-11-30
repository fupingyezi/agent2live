import React from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Ellipsis, Plus, Send } from 'lucide-react'
import {
  ActionBar,
  Button,
  Dialog,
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
import { live2dHref } from '../../view-state'
import {
  boardPromptDiff,
  boardPromptSections,
  boardPromptStats,
  live2dPreparationPromptIsStale,
  readLive2DPreparationV2,
  type BoardPromptDiff,
  type BoardPromptSection,
  type BoardPromptStats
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

interface AssetCanvasProps {
  assetId: string | null
  label: string
  empty: string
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

interface ProposalDialogProps {
  open: boolean
  prompt: string | null
  feedback: string
  refinement: boolean
  diff: BoardPromptDiff
  promptNumber: number
  expired: boolean
  busy: boolean
  onClose(): void
  onApply(): void
  onReject(): void
  onRetry(): void
}

interface FullPromptDialogProps {
  open: boolean
  sections: BoardPromptSection[]
  stats: BoardPromptStats
  editing: boolean
  draft: string
  proposalNumber: number | null
  sourceVersionNumber: number
  busy: boolean
  editorRef: React.RefObject<HTMLTextAreaElement>
  onClose(): void
  onBeginEdit(): void
  onCancelEdit(): void
  onDraftChange(value: string): void
  onConfirm(): void
}

interface BoardCompareDialogProps {
  open: boolean
  currentAssetId: string | null
  candidateAssetId: string | null
  onClose(): void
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

function diffStatsText(diff: BoardPromptDiff): string {
  if (diff.addedCount === 0 && diff.removedCount === 0) return '无改动'
  if (diff.removedCount === 0 && diff.unchangedCount === 0) return `整段 +${diff.addedCount} 段`
  const parts: string[] = []
  if (diff.addedCount > 0) parts.push(`+${diff.addedCount} 段`)
  if (diff.removedCount > 0) parts.push(`−${diff.removedCount} 段`)
  return parts.join('　')
}

const AssetCanvas: React.FC<AssetCanvasProps> = ({ assetId, label, empty }) => {
  const { url, isLoading } = useAssetUrl(assetId)
  if (isLoading) return <p className={styles.muted}>加载中…</p>
  if (url === null) return <p className={styles.muted}>{empty}</p>
  return <img className={styles.canvasImage} src={url} alt={label} />
}

const AgentMessage: React.FC<AgentMessageProps> = ({ text, tone = 'normal' }) => (
  <div className={styles.messageRow}>
    <span className={styles.agentAvatar} aria-hidden="true">
      A
    </span>
    <div className={styles.agentColumn}>
      <span className={styles.agentName}>Agent</span>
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
      <span className={styles.agentName}>Agent　正在写</span>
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

const ProposalDialog: React.FC<ProposalDialogProps> = ({
  open,
  prompt,
  feedback,
  refinement,
  diff,
  promptNumber,
  expired,
  busy,
  onClose,
  onApply,
  onReject,
  onRetry
}) => (
  <Dialog
    open={open}
    onOpenChange={(next) => {
      if (!next && !busy) onClose()
    }}
    title="提示词提案"
    description={
      <>
        <span>{`第 ${promptNumber} 次　${refinement ? '按你的反馈改' : '按来源立绘来写'}`}</span>
        <span className={styles.dialogStat}>{diffStatsText(diff)}</span>
      </>
    }
    busy={busy}
    className={styles.proposalDialog ?? ''}
    footer={
      <div className={styles.dialogFooterRow}>
        <p className={styles.dialogNote}>应用只更新这份提示词，不会开始生图</p>
        <Button variant="quiet" className={styles.dialogSecondary ?? ''} disabled={busy} onClick={onReject}>
          放弃
        </Button>
        <Button
          variant="primary"
          className={styles.dialogPrimary ?? ''}
          disabled={busy || expired || prompt === null}
          onClick={onApply}
        >
          应用全部
        </Button>
      </div>
    }
  >
    <div className={styles.proposalBody}>
      {refinement && feedback.length > 0 ? (
        <div className={styles.quoteRow}>
          <span className={styles.quoteKey}>你的反馈</span>
          <span className={styles.quoteValue}>{feedback}</span>
        </div>
      ) : null}
      {expired ? (
        <div className={styles.expiredBar}>
          <span className={styles.expiredText}>提示词已经被别的操作改过，这份提案不能应用。</span>
          <button type="button" className={styles.expiredAction} onClick={onRetry}>
            重新让 AI 改一次
          </button>
        </div>
      ) : null}
      <div className={styles.diffScroll}>
        {diff.blocks.length === 0 ? (
          <InlineNotice tone="info">这段提示词没有改动。</InlineNotice>
        ) : (
          diff.blocks.map((block, index) => (
            <section
              key={`${block.kind}-${String(index)}`}
              className={styles.diffBlock}
              data-kind={block.kind}
            >
              <div className={styles.diffHead}>
                <span className={styles.diffSymbol}>{block.kind === 'added' ? '+' : '−'}</span>
                <span className={styles.diffTitle}>{block.title ?? `第 ${String(index + 1)} 段`}</span>
                <span className={styles.diffBadge}>{block.kind === 'added' ? '新增' : '删除'}</span>
              </div>
              <p className={styles.diffText}>{block.text}</p>
            </section>
          ))
        )}
        {diff.unchangedCount > 0 ? (
          <p className={styles.foldedNote}>另外 {diff.unchangedCount} 段保持原样，已折叠</p>
        ) : null}
      </div>
    </div>
  </Dialog>
)

const FullPromptDialog: React.FC<FullPromptDialogProps> = ({
  open,
  sections,
  stats,
  editing,
  draft,
  proposalNumber,
  sourceVersionNumber,
  busy,
  editorRef,
  onClose,
  onBeginEdit,
  onCancelEdit,
  onDraftChange,
  onConfirm
}) => (
  <Dialog
    open={open}
    onOpenChange={(next) => {
      if (!next && !busy) onClose()
    }}
    title="角色板提示词"
    description={
      <>
        <span>
          {stats.chars} 字　{stats.sections} 段
        </span>
        <span className={styles.dialogBadge} data-tone={editing ? 'warning' : 'accent'}>
          {editing ? '编辑中' : '当前'}
        </span>
      </>
    }
    busy={busy}
    className={styles.promptDialog ?? ''}
    footer={
      editing ? (
        <div className={styles.dialogFooterRow}>
          <p className={styles.dialogNote}>确认后直接替换当前提示词，不产生版本</p>
          <Button
            variant="quiet"
            className={styles.dialogSecondary ?? ''}
            disabled={busy}
            onClick={onCancelEdit}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className={styles.dialogPrimary ?? ''}
            disabled={busy}
            onClick={onConfirm}
          >
            确认替换
          </Button>
        </div>
      ) : (
        <div className={styles.dialogFooterRow}>
          <p className={styles.dialogNote}>
            {proposalNumber === null
              ? `来源立绘 第 ${sourceVersionNumber} 版`
              : `第 ${proposalNumber} 次提案　来源立绘 第 ${sourceVersionNumber} 版`}
          </p>
          <Button variant="quiet" className={styles.dialogSecondary ?? ''} disabled={busy} onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="primary"
            className={styles.dialogPrimary ?? ''}
            disabled={busy}
            onClick={onBeginEdit}
          >
            编辑提示词
          </Button>
        </div>
      )
    }
  >
    <div className={styles.promptBody}>
      {editing ? (
        <div className={styles.editorShell}>
          <Textarea
            ref={editorRef}
            aria-label="角色板提示词"
            className={styles.promptEditor ?? ''}
            rows={18}
            maxLength={30_000}
            value={draft}
            onValueChange={onDraftChange}
          />
        </div>
      ) : sections.length === 0 ? (
        <p className={styles.muted}>还没有角色板提示词。</p>
      ) : (
        <div className={styles.fullPromptBlocks}>
          {sections.map((section, index) => (
            <section
              key={`${section.title ?? 'paragraph'}-${String(index)}`}
              className={styles.promptSection}
            >
              {section.title !== null ? (
                <h3 className={styles.promptSectionTitle}>【{section.title}】</h3>
              ) : null}
              <p className={section.title !== null ? styles.promptSectionText : styles.promptParagraph}>
                {section.text}
              </p>
            </section>
          ))}
        </div>
      )}
    </div>
  </Dialog>
)

const BoardCompareDialog: React.FC<BoardCompareDialogProps> = ({
  open,
  currentAssetId,
  candidateAssetId,
  onClose
}) => (
  <Dialog
    open={open}
    onOpenChange={(next) => {
      if (!next) onClose()
    }}
    title="对比角色板"
    description="候选接受后才会替换当前角色板"
    className={styles.compareDialog ?? ''}
    footer={
      <Button variant="quiet" className={styles.dialogSecondary ?? ''} onClick={onClose}>
        关闭
      </Button>
    }
  >
    <div className={styles.compareGrid}>
      <figure className={styles.compareFigure}>
        <figcaption>当前角色板</figcaption>
        <div className={styles.compareViewport}>
          <AssetCanvas assetId={currentAssetId} label="当前角色板" empty="还没有当前角色板" />
        </div>
      </figure>
      <figure className={styles.compareFigure}>
        <figcaption>候选角色板</figcaption>
        <div className={styles.compareViewport}>
          <AssetCanvas assetId={candidateAssetId} label="候选角色板" empty="候选角色板不可用" />
        </div>
      </figure>
    </div>
  </Dialog>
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
      if (activeProposalExpired) return '提示词已改'
      return view.boardPrompt === null ? '提案待应用' : '准备文档已保存'
    }
    if (promptRunning) return '正在写提示词'
    if (boardGenerating) return '正在生成角色板'
    if (boardCandidate !== null) return '角色板候选待接受'
    if (promptFailed) return '写提示词失败'
    if (sourceMissing) return '准备文档未建立'
    if (promptStale) return '提示词已改'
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
        message: `Agent 运行状态：${status}`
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
            { label: '重新让 AI 改', variant: 'primary', disabled: busyNow, onClick: retryExpiredProposal }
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
          meta: '改动直接替换当前提示词',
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
      status: '还没有来源立绘',
      meta: '准备只接确认过的一版',
      actions: [
        {
          label: '上传本地图片',
          variant: 'secondary',
          disabled: busyNow,
          onClick: () => uploadRef.current?.click()
        },
        {
          label: '从立绘工作台选一版',
          variant: 'primary',
          disabled: busyNow || artProjectId.length === 0,
          onClick: chooseSource
        }
      ]
    }
  } else if (promptRunning) {
    bar = {
      status: '正在写提示词',
      meta: `已跑 ${String(promptElapsedSeconds)} 秒`,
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
      status: '提示词没有写出来',
      meta: '输入还在',
      actions: [
        { label: '改输入', variant: 'secondary', disabled: busyNow, onClick: changeInput },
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
      status: '新角色板待接受　当前角色板还在',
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
      status: '提示词改过　当前角色板来自旧提示词',
      meta: `提示词 ${promptHashShort}`,
      actions: [
        { label: '进入分层', variant: 'secondary', disabled: busyNow, onClick: enterLayers },
        { label: '重新生成角色板', variant: 'primary', disabled: busyNow, onClick: generateBoard }
      ]
    }
  } else if (view.boardPrompt === null) {
    bar = {
      status: '还没有角色板提示词',
      meta: '在下面说一段',
      actions: [
        {
          label: '让 Agent 写提示词',
          variant: 'primary',
          disabled: busyNow || sourceMissing,
          onClick: () => startPrompt()
        }
      ]
    }
  } else if (view.boardArtAssetId === null) {
    bar = {
      status: '提示词已应用　还没生成角色板',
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
      status: `当前角色板　第 ${String(view.boardGenerationCount)} 次生成`,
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
      headerBadge = { tone: 'warning', label: '来自旧提示词' }
    } else if (view.boardArtAssetId !== null) headerBadge = { tone: 'accent', label: '当前' }
  } else if (sourceArt !== null) {
    headerBadge = { tone: 'neutral', label: `第 ${String(sourceArt.versionNumber)} 版` }
  } else if (sourceAssetId !== null) {
    headerBadge = { tone: 'neutral', label: '本地图片' }
  }

  let footer: FooterModel
  if (assetMode === 'board') {
    if (boardGenerating) {
      footer = { text: `生成中　使用 提示词 ${promptHashShort}`, link: null }
    } else if (boardCandidate !== null && boardAssetId !== null) {
      footer = {
        text: `候选　第 ${String(view.boardGenerationCount + 1)} 次生成　提示词 ${promptHashShort}`,
        link:
          view.boardArtAssetId === null ? null : { label: '对比当前', onClick: () => setCompareOpen(true) }
      }
    } else if (view.boardArtAssetId !== null) {
      footer = {
        text: `当前　第 ${String(view.boardGenerationCount)} 次生成　提示词 ${
          promptStale ? generationHashShort : promptHashShort
        }`,
        link: { label: '下载', onClick: downloadShown, disabled: shownAssetUrl.url === null }
      }
    } else if (view.boardPrompt !== null) {
      footer = { text: '还没生成角色板', link: { label: '看提示词', onClick: openPromptDialog } }
    } else {
      footer = { text: '还没生成角色板', link: null }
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
      text: '还没有来源立绘',
      link: artProjectId.length > 0 ? { label: '去立绘工作台', onClick: chooseSource } : null
    }
  }

  let promptMeta: string
  if (view.boardPrompt === null) {
    promptMeta = promptRunning ? '正在写' : promptFailed ? '没有写出来' : '未设定'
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
        inspectorLabel="与 Agent 对话"
        inspectorSize="384px"
        inspector={
          <div className={styles.chatCard}>
            <header className={styles.chatHeader}>
              <h2>与 Agent 对话</h2>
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
                  <p className={styles.promptPlaceholder}>在下面说一段，Agent 写成完整提示词。</p>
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
              {promptStale ? <p className={styles.oldPromptNote}>当前角色板仍是按旧提示词生成的</p> : null}
              <span className={styles.promptMeta}>{promptMeta}</span>
            </section>
            <div className={styles.conversation}>
              {stalePromptProposal !== null && activeProposal === null ? (
                <div role="alert">
                  <InlineNotice tone="warning">提示词提案已过期，请重新让 AI 修改。</InlineNotice>
                </div>
              ) : null}
              <div className={styles.conversationSpacer} aria-hidden="true" />
              {promptRunning ? (
                <>
                  {lastPromptFeedback.length > 0 ? <UserMessage text={lastPromptFeedback} /> : null}
                  <TypingMessage label="Agent 正在写提示词" />
                </>
              ) : boardGenerating ? (
                <AgentMessage text="正在生成角色板，提示词已经冻结。" />
              ) : promptFailed ? (
                <>
                  <AgentMessage text="说说想要的角色板，我读来源立绘写成完整提示词。" />
                  {lastPromptFeedback.length > 0 ? <UserMessage text={lastPromptFeedback} /> : null}
                  <AgentMessage text="请求超时，输入还在。改一下再发一次。" tone="error" />
                </>
              ) : promptStale ? (
                <AgentMessage text="改好了，重新生成会按新提示词出图。" />
              ) : view.boardPrompt !== null ? (
                <>
                  <AgentMessage text="提示词应用好了。底栏生成角色板时按这一版出图。" />
                  {showFeedbackBubble ? <UserMessage text={lastPromptFeedback} /> : null}
                  <AgentMessage
                    text={
                      boardCandidate === null
                        ? '想改哪里直接说，我改好整段先给你看差异。'
                        : '新角色板出来了，接受之后才替换当前。'
                    }
                  />
                </>
              ) : sourceMissing ? (
                <AgentMessage text="还没有来源立绘。去立绘工作台确认一版，回来就能写提示词。" />
              ) : (
                <AgentMessage text="说说想要的角色板，我读来源立绘写成完整提示词。" />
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
                    placeholder="描述角色板，或说哪里不满意"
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
                    aria-label="发送给 Agent"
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
                  <strong>还没有角色板</strong>
                  <span>
                    {view.boardPrompt === null
                      ? '先让 Agent 写提示词，再用它生成一版'
                      : '点底栏的生成按钮，会用当前提示词出一版'}
                  </span>
                </div>
              ) : shownAssetId === null ? (
                <div className={styles.emptyCard}>
                  <span className={styles.emptyIcon} aria-hidden="true" />
                  <strong>还没有来源立绘</strong>
                  <span>准备只接已经确认的一版立绘</span>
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
