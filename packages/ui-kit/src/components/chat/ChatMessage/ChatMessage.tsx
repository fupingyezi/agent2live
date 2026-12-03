import React from 'react'
import { ChatAssistantMark } from '../ChatAssistantMark'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatMessage.module.scss'

export interface ChatMessageProps {
  align: 'start' | 'end'
  author?: string
  avatar?: React.ReactNode
  leading?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
  className?: string
}

/** 用户或助手消息的单行语义容器。 */
export const ChatMessage: React.FC<ChatMessageProps> = ({
  align,
  author,
  avatar,
  leading,
  actions,
  children,
  className
}) => (
  <article className={cx(styles.message, className)} data-align={align}>
    {author === undefined ? null : (
      <div className={styles.meta}>
        {avatar ?? <ChatAssistantMark />}
        <span>{author}</span>
      </div>
    )}
    {leading}
    <p className={styles.bubble}>{children}</p>
    {actions === undefined ? null : <div className={styles.actions}>{actions}</div>}
  </article>
)
