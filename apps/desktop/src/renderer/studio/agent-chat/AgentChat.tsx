import React from 'react'
import { History, MessageCirclePlus, MoreHorizontal } from 'lucide-react'
import {
  ChatAssistantMark,
  ChatComposer,
  ChatHistory,
  ChatPanel,
  Icon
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
  children: React.ReactNode
  composerReferences?: React.ReactNode
  emptyState?: React.ReactNode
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
  children,
  composerReferences,
  emptyState
}) => {
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const items = sessions.map((session) => ({
    id: session.id,
    title: session.title,
    updatedAt: new Date(session.updatedAt).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit'
    }),
    current: session.id === currentSessionId,
    draft: session.hasDraft,
    ...(session.activeRunId === null
      ? {}
      : {
          activity:
            session.lastRunStatus === 'waiting_user'
              ? ('waiting' as const)
              : ('running' as const)
        })
  }))
  return (
    <ChatPanel
      title={title}
      subtitle={historyOpen ? `共 ${String(sessions.length)} 条` : '当前对话'}
      leading={<ChatAssistantMark />}
      mode={historyOpen ? 'history' : 'thread'}
      history={
        <ChatHistory
          groups={items.length === 0 ? [] : [{ id: 'recent', label: '当前阶段', items }]}
          onSelect={(id) => {
            onSelect(id)
            setHistoryOpen(false)
          }}
        />
      }
      headerActions={
        <>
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
            label="新会话"
            size={26}
            glyphSize={16}
            onClick={onNew}
          >
            <MessageCirclePlus />
          </Icon>
          <Icon interactive label="更多" size={26} glyphSize={16}>
            <MoreHorizontal />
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
          submitLabel={submitLabel}
          submitDisabled={submitDisabled}
          onSubmit={onSubmit}
        />
      }
    >
      {sessions.length === 0 && sessions.every((session) => session.id !== currentSessionId)
        ? (emptyState ?? null)
        : null}
      {children}
    </ChatPanel>
  )
}
