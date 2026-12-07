import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatResultCard.module.scss'

export interface ChatResultCardProps {
  title: React.ReactNode
  meta?: React.ReactNode
  icon?: React.ReactNode
  actions?: React.ReactNode
  children?: React.ReactNode
  className?: string
}

/** 对话中的结构化结果卡，承载标题、摘要和后续动作。 */
export const ChatResultCard: React.FC<ChatResultCardProps> = ({
  title,
  meta,
  icon,
  actions,
  children,
  className
}) => {
  const titleId = React.useId()
  return (
    <section className={cx(styles.card, className)} aria-labelledby={titleId} data-chat-result-card>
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
      {children === undefined || children === null ? null : <div className={styles.body}>{children}</div>}
      {actions === undefined ? null : <div className={styles.actions}>{actions}</div>}
    </section>
  )
}
