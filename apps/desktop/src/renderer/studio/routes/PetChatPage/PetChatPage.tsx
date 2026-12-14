import React from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { ChevronLeft } from 'lucide-react'
import { ChatMessage, Icon, InlineNotice, type EmptyProps } from '@agent2live/ui-kit'
import {
  AgentChat,
  AgentModelSelect,
  MessageActions,
  agentMessageDisplays,
  connectionDisplayName,
  sanitizeAgentContent
} from '@renderer/shared'
import { projectRunLedger } from '@studio/agent-run'
import { StudioError, StudioLoading, StudioPageTopbar } from '@studio/components'
import { usePetChat } from '@studio/pets'
import styles from './PetChatPage.module.scss'

function liveAnswer(events: ReturnType<typeof usePetChat>['run']['events']): string {
  return projectRunLedger(events)
    .filter((node) => node.kind === 'assistant' && node.body !== null)
    .map((node) => sanitizeAgentContent(node.body ?? ''))
    .filter((text) => text.length > 0)
    .join('\n')
}

interface PetChatViewProps {
  id: string
  state: ReturnType<typeof usePetChat>
}

const PetChatView: React.FC<PetChatViewProps> = ({ id, state }) => {
  const navigate = useNavigate()
  const { pet, personaName, chat, send, busy, error, run } = state
  const displays = agentMessageDisplays(chat.messages, { intentKey: 'intent' })
  const connection = chat.providers.find((candidate) => candidate.id === chat.model?.connectionId)
  const model = connection?.models.find((candidate) => candidate.id === chat.model?.modelId)
  const modelLabel =
    connection === undefined || model === undefined
      ? '未配置模型'
      : `${connectionDisplayName(connection)} · ${model.name ?? model.id}`
  const streaming = run.status === 'connecting' || run.status === 'streaming' || run.status === 'reconnecting'
  const answer = liveAnswer(run.events)
  const submitDisabled = chat.draft.trim().length === 0 || busy || streaming

  if (pet === undefined) return null
  return (
    <div className="studio-page-frame">
      <StudioPageTopbar
        title={`桌宠 / ${pet.name} / 聊天记录`}
        leading={
          <Icon
            interactive
            label="返回桌宠设置"
            size={26}
            glyphSize={15}
            strokeWidth={3.2}
            className={styles.back ?? ''}
            data-testid="pet-chat-back"
            onClick={() => navigate(`/pets/${id}`)}
          >
            <ChevronLeft aria-hidden="true" />
          </Icon>
        }
      />
      {error === null ? null : <InlineNotice tone="danger">{error}</InlineNotice>}
      <div className={styles.meta}>
        <span>{pet.name}</span>
        <span>{personaName ?? '人格未读取'}</span>
        <span>{modelLabel}</span>
        <span>{streaming || busy ? '回复中' : '空闲'}</span>
      </div>
      <AgentChat
        title="聊天记录"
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
        onSubmit={() => void send(chat.draft)}
        onRenameSession={(sessionId, title) => void chat.renameSession(sessionId, title)}
        onDeleteSession={(sessionId) => void chat.archiveSession(sessionId)}
        onManageModels={() => navigate('/agents?tab=models')}
        composerDisabled={submitDisabled}
        modelSelect={() => (
          <AgentModelSelect
            providers={chat.providers}
            value={chat.model}
            disabled={busy || streaming}
            onValueChange={chat.setModel}
            onManage={() => navigate('/agents?tab=models')}
          />
        )}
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
              {...(message.role === 'assistant' ? { author: '助手' } : {})}
              actions={
                message.role === 'user' ? (
                  <MessageActions role="user" text={message.text} onResend={(text) => void send(text)} />
                ) : (
                  <MessageActions
                    role="assistant"
                    text={message.text}
                    {...(retryTarget === undefined ? {} : { onRetry: () => void send(retryTarget.text) })}
                  />
                )
              }
            >
              {message.text}
            </ChatMessage>
          )
        })}
        {answer.length > 0 ? (
          <ChatMessage align="start" author="助手">
            {answer}
          </ChatMessage>
        ) : streaming ? (
          <ChatMessage align="start" author="助手">
            正在回复…
          </ChatMessage>
        ) : null}
      </AgentChat>
    </div>
  )
}

export const PetChatPage: React.FC<EmptyProps> = () => {
  const { id = '' } = useParams()
  const state = usePetChat(id)
  const { petQuery } = state
  if (petQuery.isPending) return <StudioLoading label="正在加载聊天记录…" />
  if (petQuery.isError) {
    return <StudioError error={petQuery.error} onRetry={() => void petQuery.refetch()} />
  }
  return <PetChatView id={id} state={state} />
}
