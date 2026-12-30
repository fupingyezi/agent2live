import React from 'react'
import { X } from 'lucide-react'
import { Banner, Button, ChatMessage, Icon } from '@agent2live/ui-kit'
import {
  AgentChat,
  AgentModelSelect,
  agentMessageAuthorProps,
  MessageActions,
  dialogueMessageDisplays,
  type AgentMessageDisplay,
  type AgentSessionsController
} from '@renderer/shared'
import type { PetChatRunController } from '../../hooks'
import styles from './ConversationPanel.module.scss'

export interface ConversationPanelProps {
  chat: AgentSessionsController
  run: PetChatRunController
  personaName: string
  style?: React.CSSProperties
  onClose(): void
}

interface MessageListProps {
  displays: AgentMessageDisplay[]
  run: PetChatRunController
}

/** 消息流：用户消息右对齐，助手消息基于上一条用户消息提供重试。 */
const MessageList: React.FC<MessageListProps> = ({ displays, run }) => (
  <>
    {displays.map((message, index) => {
      const retryTarget = displays
        .slice(0, index)
        .reverse()
        .find((candidate) => candidate.role === 'user')
      return (
        <ChatMessage
          key={message.renderKey ?? message.id}
          align={message.role === 'user' ? 'end' : 'start'}
          {...agentMessageAuthorProps(message.role, '助手')}
          actions={
            message.role === 'system' ? null : message.role === 'user' ? (
              <MessageActions role="user" text={message.text} onResend={(text) => void run.send(text)} />
            ) : (
              <MessageActions
                role="assistant"
                text={message.text}
                {...(retryTarget === undefined ? {} : { onRetry: () => void run.send(retryTarget.text) })}
              />
            )
          }
        >
          {message.text}
        </ChatMessage>
      )
    })}
    {!run.settled && run.text.length > 0 ? (
      <ChatMessage align="start" author="助手">
        {run.text}
      </ChatMessage>
    ) : !run.settled && run.status === 'thinking' ? (
      <ChatMessage align="start" author="助手">
        正在回复…
      </ChatMessage>
    ) : null}
  </>
)

const ConversationPanel: React.FC<ConversationPanelProps> = ({ chat, run, personaName, style, onClose }) => {
  const displays = dialogueMessageDisplays(chat.messages)
  const busy = run.status === 'sending' || run.status === 'thinking' || run.status === 'streaming'
  const submitDisabled = busy || chat.draft.trim().length === 0

  return (
    <section
      className={styles.panel!}
      data-pet-panel="conversation"
      data-interactive="true"
      aria-label="完整对话"
      {...(style === undefined ? {} : { style })}
    >
      {run.error === null ? null : (
        <Banner
          tone="danger"
          title="对话失败"
          action={
            <Button size="sm" variant="quiet" onClick={() => void window.agent2live.showStudio()}>
              打开设置
            </Button>
          }
        >
          {run.error}
        </Banner>
      )}
      <AgentChat
        title={`与${personaName}对话`}
        className={styles.chat ?? ''}
        sessions={chat.sessions}
        currentSessionId={chat.currentSessionId}
        draft={chat.draft}
        submitDisabled={submitDisabled}
        inputLabel="消息"
        placeholder="与桌宠对话"
        submitLabel="发送"
        onDraftChange={chat.setDraft}
        onNew={chat.startNewSession}
        onSelect={chat.selectSession}
        onSubmit={() => void run.send(chat.draft)}
        onClose={onClose}
        onRenameSession={(sessionId, title) => void chat.renameSession(sessionId, title)}
        onDeleteSession={(sessionId) => void chat.archiveSession(sessionId)}
        onManageModels={() => void window.agent2live.showStudio()}
        modelSelect={() => (
          <AgentModelSelect
            providers={chat.providers}
            value={chat.model}
            disabled={busy}
            onValueChange={chat.setModel}
            onManage={() => void window.agent2live.showStudio()}
          />
        )}
      >
        <MessageList displays={displays} run={run} />
      </AgentChat>
    </section>
  )
}

export { ConversationPanel }
