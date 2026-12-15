import React from 'react'
import { Clock3, History, MessageCirclePlus, MoreHorizontal, Send, X } from 'lucide-react'
import {
  Button,
  Banner,
  ChatAssistantMark,
  ChatComposer,
  ChatHistory,
  ChatPanel,
  ConfirmModal,
  Icon,
  Input,
  Menu,
  Modal,
  type ChatHistoryGroup,
  type ChatHistoryItem,
  type ChatModelSelectSlot,
  type MenuGroup
} from '@agent2live/ui-kit'
import type { AgentSessionSummaryDto } from '@agent2live/contracts'

export interface AgentChatProps {
  title: string
  /** 覆盖线程模式的默认副标题；历史模式始终展示会话总数。 */
  subtitle?: string
  sessions: AgentSessionSummaryDto[]
  currentSessionId: string | null
  draft: string
  submitDisabled: boolean
  inputLabel: string
  placeholder: string
  submitLabel: string
  onDraftChange(value: string): void
  onNew(): void
  onSelect(sessionId: string): void
  onSubmit(): void
  onClose?(): void
  onRenameSession?(sessionId: string, title: string): void
  onDeleteSession?(sessionId: string): void
  onManageModels?(): void
  children: React.ReactNode
  modelSelect?: ChatModelSelectSlot
  context?: React.ReactNode
  headerStatus?: React.ReactNode
  dock?: React.ReactNode
  composerReferences?: React.ReactNode
  composerHint?: React.ReactNode
  inputRef?: React.RefObject<HTMLTextAreaElement>
  steer?: AgentChatSteer
  className?: string
}

export interface AgentChatSteer {
  enabled: boolean
  busy?: boolean
  onSend(text: string): Promise<boolean>
  onStop(): void
}

interface PendingSteerBannerProps {
  text: string
  busy: boolean
  onSend(text: string): Promise<boolean>
  onSent(): void
}

/** 运行中待发送的引导文本条；发送成功后由宿主清空待发送文本。 */
const PendingSteerBanner: React.FC<PendingSteerBannerProps> = ({ text, busy, onSend, onSent }) => (
  <Banner
    layout="pending"
    tone="neutral"
    icon={<Clock3 size={16} />}
    meta="当前任务运行中 · 发送后立即引导"
    action={
      <Icon
        interactive
        label="发送引导"
        size={26}
        glyphSize={14}
        disabled={busy}
        onClick={() => {
          void onSend(text).then((sent) => {
            if (sent) onSent()
          })
        }}
      >
        <Send />
      </Icon>
    }
  >
    {text}
  </Banner>
)

const LOCAL_CONVERSATION_ID = 'local-conversation'

const HISTORY_RECENT_LIMIT = 20

interface HistoryRow extends ChatHistoryItem {
  updatedAtValue: number
}

function sessionTime(value: number): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function sessionDate(value: number): string {
  const date = new Date(value)
  return `${String(date.getMonth() + 1)}-${String(date.getDate())}`
}

function startOfDay(value: number): number {
  const date = new Date(value)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function dayGroupId(updatedAt: number, now: number): 'today' | 'yesterday' | 'earlier' {
  const day = startOfDay(updatedAt)
  const today = startOfDay(now)
  if (day === today) return 'today'
  if (day === today - 24 * 60 * 60 * 1000) return 'yesterday'
  return 'earlier'
}

const DAY_GROUP_LABELS: Record<'today' | 'yesterday' | 'earlier', string> = {
  today: '今天',
  yesterday: '昨天',
  earlier: '更早'
}

/** 历史时间：当天显示时刻，昨天与更早显示日期。 */
function historyTime(updatedAt: number, now: number): string {
  return dayGroupId(updatedAt, now) === 'today' ? sessionTime(updatedAt) : sessionDate(updatedAt)
}

function historyRows(
  sessions: readonly AgentSessionSummaryDto[],
  currentSessionId: string | null,
  draft: string,
  now: number
): HistoryRow[] {
  const local: HistoryRow[] =
    currentSessionId === null
      ? [
          {
            id: LOCAL_CONVERSATION_ID,
            title: '新对话',
            updatedAt: '刚刚',
            updatedAtValue: now,
            current: true,
            draft: draft.trim().length > 0,
            manageable: false
          }
        ]
      : []
  const persisted = sessions.map((session) => ({
    id: session.id,
    title: session.title,
    updatedAt: historyTime(session.updatedAt, now),
    updatedAtValue: session.updatedAt,
    current: session.id === currentSessionId,
    draft: session.hasDraft,
    ...(session.activeRunId === null
      ? {}
      : {
          activity: session.lastRunStatus === 'waiting_user' ? ('waiting' as const) : ('running' as const)
        })
  }))
  return [...local, ...persisted].sort((left, right) => {
    if (left.current === true && right.current !== true) return -1
    if (right.current === true && left.current !== true) return 1
    return right.updatedAtValue - left.updatedAtValue
  })
}

function historyGroups(rows: readonly HistoryRow[], now: number): ChatHistoryGroup[] {
  const order: Array<'today' | 'yesterday' | 'earlier'> = ['today', 'yesterday', 'earlier']
  return order
    .map((id) => ({
      id,
      label: DAY_GROUP_LABELS[id],
      items: rows.filter((row) => dayGroupId(row.updatedAtValue, now) === id)
    }))
    .filter((group) => group.items.length > 0)
}

/** 阶段通用的多会话 Agent 卡片；会话创建由宿主在首次发送时触发。 */
export const AgentChat: React.FC<AgentChatProps> = ({
  title,
  subtitle,
  sessions,
  currentSessionId,
  draft,
  submitDisabled,
  inputLabel,
  placeholder,
  submitLabel,
  onDraftChange,
  onNew,
  onClose,
  onSelect,
  onSubmit,
  onRenameSession,
  onDeleteSession,
  onManageModels,
  children,
  modelSelect,
  context,
  headerStatus,
  dock,
  composerReferences,
  composerHint,
  inputRef,
  steer,
  className
}) => {
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [historyExpanded, setHistoryExpanded] = React.useState(false)
  const [renameOpen, setRenameOpen] = React.useState(false)
  const [renameDraft, setRenameDraft] = React.useState('')
  const [deleteTarget, setDeleteTarget] = React.useState<string | null>(null)
  const [pendingSteerText, setPendingSteerText] = React.useState<string | null>(null)
  const now = Date.now()
  const allRows = historyRows(sessions, currentSessionId, draft, now)
  const visibleRows =
    historyExpanded || allRows.length <= HISTORY_RECENT_LIMIT
      ? allRows
      : allRows.slice(0, HISTORY_RECENT_LIMIT)
  const groups = historyGroups(visibleRows, now)
  const currentTitle = allRows.find((row) => row.current === true)?.title ?? ''
  const canRename = currentSessionId !== null && onRenameSession !== undefined
  const canDelete = currentSessionId !== null && onDeleteSession !== undefined
  const steering = steer?.enabled === true
  const steerBusy = steer?.busy === true
  const showStop = steering && draft.trim().length === 0
  const pendingSteer =
    steering && pendingSteerText !== null ? (
      <PendingSteerBanner
        text={pendingSteerText}
        busy={steer.busy === true}
        onSend={steer.onSend}
        onSent={() => setPendingSteerText(null)}
      />
    ) : null
  const dockContent =
    pendingSteer === null && dock === undefined ? undefined : (
      <>
        {pendingSteer}
        {dock}
      </>
    )

  const openSession = (id: string): void => {
    const item = allRows.find((candidate) => candidate.id === id)
    if (item?.current === true) {
      setHistoryOpen(false)
      return
    }
    onSelect(id)
    setHistoryOpen(false)
  }

  React.useEffect(() => {
    if (steering || steerBusy || pendingSteerText === null) return
    setPendingSteerText(null)
    if (draft.trim().length === 0) onDraftChange(pendingSteerText)
  }, [draft, onDraftChange, pendingSteerText, steerBusy, steering])

  const moreGroups: MenuGroup[] = [
    {
      id: 'session',
      items: [
        {
          id: 'rename',
          label: '重命名',
          disabled: !canRename,
          onSelect: () => {
            setRenameDraft(currentTitle)
            setRenameOpen(true)
          }
        },
        {
          id: 'delete',
          label: '删除',
          tone: 'danger',
          disabled: !canDelete,
          onSelect: () => {
            setDeleteTarget(currentSessionId)
          }
        }
      ]
    },
    ...(onManageModels === undefined
      ? []
      : [
          {
            id: 'models',
            items: [{ id: 'manage-models', label: '设置模型连接', onSelect: onManageModels }]
          }
        ])
  ]

  return (
    <>
      <ChatPanel
        title={title}
        {...(className === undefined ? {} : { className })}
        subtitle={historyOpen ? `共 ${String(allRows.length)} 条` : (subtitle ?? '当前对话')}
        leading={<ChatAssistantMark />}
        mode={historyOpen ? 'history' : 'thread'}
        {...(context === undefined ? {} : { context })}
        {...(dockContent === undefined ? {} : { dock: dockContent })}
        history={
          <ChatHistory
            groups={groups}
            onSelect={openSession}
            {...(onRenameSession === undefined ? {} : { onRename: onRenameSession })}
            {...(onDeleteSession === undefined ? {} : { onDelete: (id: string) => setDeleteTarget(id) })}
            {...(allRows.length <= HISTORY_RECENT_LIMIT
              ? {}
              : {
                  footerAction: {
                    label: historyExpanded ? '收起' : '查看全部历史',
                    meta: historyExpanded
                      ? `共 ${String(allRows.length)} 条`
                      : `最近 ${String(HISTORY_RECENT_LIMIT)} 条`,
                    onSelect: () => {
                      setHistoryExpanded((value) => !value)
                    }
                  }
                })}
          />
        }
        headerActions={
          <>
            {headerStatus}
            <Icon
              interactive
              label="历史"
              size={26}
              glyphSize={16}
              pressed={historyOpen}
              onClick={() => setHistoryOpen((value) => !value)}
            >
              <History />
            </Icon>
            <Icon
              interactive
              label="新对话"
              size={26}
              glyphSize={16}
              onClick={() => {
                setHistoryOpen(false)
                onNew()
              }}
            >
              <MessageCirclePlus />
            </Icon>
            <Menu
              label="更多"
              placement="bottom-end"
              groups={moreGroups}
              trigger={
                <Icon interactive label="更多" size={26} glyphSize={16}>
                  <MoreHorizontal />
                </Icon>
              }
            />
            <>
              {onClose && (
                <Icon interactive aria-label="收起对话" onClick={onClose}>
                  <X size={16} aria-hidden="true" />
                </Icon>
              )}
            </>
          </>
        }
        composer={
          <ChatComposer
            label={inputLabel}
            placeholder={placeholder}
            value={draft}
            onValueChange={onDraftChange}
            references={composerReferences}
            hint={composerHint}
            modelSelect={modelSelect}
            submitLabel={submitLabel}
            submitDisabled={steering ? steer.busy === true || draft.trim().length === 0 : submitDisabled}
            {...(showStop
              ? {
                  stop: {
                    label: '停止',
                    disabled: steer.busy === true,
                    onStop: steer.onStop
                  }
                }
              : {})}
            {...(inputRef === undefined ? {} : { inputRef })}
            onSubmit={() => {
              setHistoryOpen(false)
              if (!steering) {
                onSubmit()
                return
              }
              const text = draft.trim()
              if (text.length === 0) return
              setPendingSteerText(text)
              onDraftChange('')
            }}
          />
        }
      >
        {children}
      </ChatPanel>
      <Modal
        open={renameOpen}
        onOpenChange={setRenameOpen}
        title="重命名对话"
        footer={
          <>
            <Button variant="quiet" onClick={() => setRenameOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={renameDraft.trim().length === 0}
              onClick={() => {
                if (currentSessionId === null || onRenameSession === undefined) return
                const nextTitle = renameDraft.trim()
                if (nextTitle.length === 0) return
                onRenameSession(currentSessionId, nextTitle)
                setRenameOpen(false)
              }}
            >
              保存
            </Button>
          </>
        }
      >
        <Input aria-label="对话标题" value={renameDraft} maxLength={120} onValueChange={setRenameDraft} />
      </Modal>
      <ConfirmModal
        open={deleteTarget !== null}
        destructive
        title="删除对话？"
        description="仅移除对话记录，不影响已保存的角色内容。"
        confirmLabel="删除"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget
          if (target === null || onDeleteSession === undefined) return
          onDeleteSession(target)
          setDeleteTarget(null)
          if (target === currentSessionId) setHistoryOpen(false)
        }}
      />
    </>
  )
}
