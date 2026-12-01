import React from 'react'
import { X } from 'lucide-react'
import styles from './AssistantPanel.module.scss'

export interface AssistantUserMessageProps {
  children: React.ReactNode
  testId?: string
}

export const AssistantUserMessage: React.FC<AssistantUserMessageProps> = ({ children, testId }) => {
  return (
    <div className={styles.userRow}>
      <p className={styles.userBubble} {...(testId === undefined ? {} : { 'data-testid': testId })}>
        {children}
      </p>
    </div>
  )
}

export interface AssistantAgentMessageProps {
  name: string
  avatar: string
  children: React.ReactNode
  tone?: 'normal' | 'error'
  textTestId?: string
}

export const AssistantAgentMessage: React.FC<AssistantAgentMessageProps> = ({
  name,
  avatar,
  children,
  tone = 'normal',
  textTestId
}) => {
  return (
    <div className={styles.agentMessage}>
      <div className={styles.agentMeta}>
        <span className={styles.avatar} aria-hidden="true">
          {avatar}
        </span>
        <span>{name}</span>
      </div>
      <p
        className={tone === 'error' ? styles.errorText : styles.agentText}
        {...(textTestId === undefined ? {} : { 'data-testid': textTestId })}
      >
        {children}
      </p>
    </div>
  )
}

export interface AssistantTypingMessageProps {
  label: string
  name?: string
  avatar?: string
}

export const AssistantTypingMessage: React.FC<AssistantTypingMessageProps> = ({
  label,
  name = '正在写',
  avatar = 'A'
}) => {
  return (
    <div className={styles.agentMessage}>
      <div className={styles.agentMeta}>
        <span className={styles.avatar} aria-hidden="true">
          {avatar}
        </span>
        <span>{name}</span>
      </div>
      <div className={styles.typingBubble} aria-label={label}>
        <span />
        <span />
        <span />
      </div>
    </div>
  )
}

export interface AssistantChipProps {
  icon?: React.ReactNode
  children: React.ReactNode
  onRemove?(): void
  removeLabel?: string
}

export const AssistantChip: React.FC<AssistantChipProps> = ({
  icon,
  children,
  onRemove,
  removeLabel = '移除上下文'
}) => {
  return (
    <span className={styles.chip}>
      {icon}
      {children}
      {onRemove === undefined ? null : (
        <button type="button" className={styles.chipRemove} aria-label={removeLabel} onClick={onRemove}>
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </span>
  )
}
