import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatMessageActions.module.scss'

export interface ChatMessageAction {
  label: string
  icon: React.ReactNode
  onSelect?(): void
}

export interface ChatMessageActionsProps {
  actions: ChatMessageAction[]
  align?: 'start' | 'end'
  label?: string
  className?: string
}

/** 单条消息下方的紧凑操作条。 */
export const ChatMessageActions: React.FC<ChatMessageActionsProps> = ({
  actions,
  align = 'end',
  label = '消息操作',
  className
}) => (
  <div className={cx(styles.row, className)} data-align={align}>
    <div className={styles.toolbar} role="toolbar" aria-label={label} data-chat-message-actions>
      {actions.map((action) => (
        <button
          key={action.label}
          type="button"
          className={styles.action}
          aria-label={action.label}
          title={action.label}
          onClick={action.onSelect}
        >
          <span className={styles.icon} aria-hidden="true">
            {action.icon}
          </span>
        </button>
      ))}
    </div>
  </div>
)
