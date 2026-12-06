import React from 'react'
import { History, MessageCirclePlus } from 'lucide-react'
import {
  ChatAssistantMark,
  ChatComposer,
  ChatHistory,
  ChatPanel,
  Icon,
  type ChatHistoryItem,
  type ChatModelSelectSlot
} from '@agent2live/ui-kit'
import type { AgentSessionSummaryDto } from '@agent2live/contracts'

export interface AgentChatProps {
  title: string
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
  onRenameSession?(sessionId: string, title: string): void
  onDeleteSession?(sessionId: string): void
  children: React.ReactNode
  modelSelect?: ChatModelSelectSlot
  context?: React.ReactNode
  headerStatus?: React.ReactNode
  composerReferences?: React.ReactNode
  composerHint?: React.ReactNode
  composerDisabled?: boolean
  inputRef?: React.RefObject<HTMLTextAreaElement>
  className?: string
}

const LOCAL_CONVERSATION_ID = 'local-conversation'

function sessionUpdatedAt(value: number): string {
  return new Date(value).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit'
  })
}

function sessionItems(
  sessions: readonly AgentSessionSummaryDto[],
  currentSessionId: string | null,
  draft: string
): ChatHistoryItem[] {
  const local: ChatHistoryItem[] =
    currentSessionId === null
      ? [
          {
            id: LOCAL_CONVERSATION_ID,
            title: '新对话',
            updatedAt: '刚刚',
            current: true,
            draft: draft.trim().length > 0,
            manageable: false
          }
        ]
      : []
  return [
    ...local,
    ...sessions.map((session) => ({
      id: session.id,
      title: session.title,
      updatedAt: sessionUpdatedAt(session.updatedAt),
      current: session.id === currentSessionId,
      draft: session.hasDraft,
      ...(session.activeRunId === null
        ? {}
        : {
            activity: session.lastRunStatus === 'waiting_user' ? ('waiting' as const) : ('running' as const)
          })
    }))
  ]
}

/** 阶段通用的多会话 Agent 卡片；会话创建由宿主在首次发送时触发。 */
export const AgentChat: React.FC<AgentChatProps> = ({
  title,
  sessions,
  currentSessionId,
  draft,
  submitDisabled,
  inputLabel,
  placeholder,
  submitLabel,
  onDraftChange,
  onNew,
  onSelect,
  onSubmit,
  onRenameSession,
  onDeleteSession,
  children,
  modelSelect,
  context,
  headerStatus,
  composerReferences,
  composerHint,
  composerDisabled = false,
  inputRef,
  className
}) => {
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const items = sessionItems(sessions, currentSessionId, draft)
  const openSession = (id: string): void => {
    const item = items.find((candidate) => candidate.id === id)
    if (item?.current === true) {
      setHistoryOpen(false)
      return
    }
    onSelect(id)
    setHistoryOpen(false)
  }
  return (
    <ChatPanel
      title={title}
      {...(className === undefined ? {} : { className })}
      subtitle={historyOpen ? `共 ${String(items.length)} 条` : '当前对话'}
      leading={<ChatAssistantMark />}
      mode={historyOpen ? 'history' : 'thread'}
      {...(context === undefined ? {} : { context })}
      history={
        <ChatHistory
          groups={[{ id: 'recent', label: '当前阶段', items }]}
          onSelect={openSession}
          {...(onRenameSession === undefined ? {} : { onRename: onRenameSession })}
          {...(onDeleteSession === undefined ? {} : { onDelete: onDeleteSession })}
        />
      }
      headerActions={
        <>
          {headerStatus}
          <Icon
            interactive
            label="历史消息"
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
          disabled={composerDisabled}
          submitDisabled={submitDisabled}
          {...(inputRef === undefined ? {} : { inputRef })}
          onSubmit={() => {
            setHistoryOpen(false)
            onSubmit()
          }}
        />
      }
    >
      {children}
    </ChatPanel>
  )
}
