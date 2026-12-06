import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatNoticeCard.module.scss'

export interface ChatNoticeCardProps {
  /** warning 用于权限与风险提示，accent 用于需要用户确认的提问。 */
  tone?: 'warning' | 'accent'
  title: string
  meta?: string
  icon?: React.ReactNode
  actions?: React.ReactNode
  note?: React.ReactNode
  children: React.ReactNode
  className?: string
}

/** 贴在输入框上方或对话里的提示卡：一句标题、一段说明、一排小动作。 */
export const ChatNoticeCard: React.FC<ChatNoticeCardProps> = ({
  tone = 'accent',
  title,
  meta,
  icon,
  actions,
  note,
  children,
  className
}) => {
  const titleId = React.useId()
  return (
    <section
      className={cx(styles.card, className)}
      aria-labelledby={titleId}
      data-chat-notice-card
      data-tone={tone}
    >
      <header className={styles.header}>
        {icon === undefined ? null : (
          <span className={styles.icon} aria-hidden="true">
            {icon}
          </span>
        )}
        <h3 id={titleId} className={styles.title}>
          {title}
        </h3>
        <span className={styles.spacer} />
        {meta === undefined ? null : <span className={styles.meta}>{meta}</span>}
      </header>
      <div className={styles.body}>{children}</div>
      {actions === undefined ? null : <div className={styles.actions}>{actions}</div>}
      {note === undefined ? null : <p className={styles.note}>{note}</p>}
    </section>
  )
}
