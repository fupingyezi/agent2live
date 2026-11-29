import React from 'react'
import shared from '../live2d-layout.module.scss'
import styles from './ContextBanner.module.scss'

export interface ContextBannerProps {
  tone: 'info' | 'success' | 'warning' | 'danger'
  title: string
  description: React.ReactNode
  action?: React.ReactNode
}

const TONE_CLASSES = {
  info: undefined,
  success: styles.toneSuccess,
  warning: styles.toneWarning,
  danger: styles.toneDanger
} as const

/** 上下文提示以色调底色表达轻重，标题给出结论，操作保留可执行的下一步。 */
export const ContextBanner: React.FC<ContextBannerProps> = ({ tone, title, description, action }) => {
  return (
    <section
      className={`${styles.banner} ${TONE_CLASSES[tone] ?? ''}`}
      data-tone={tone}
      data-testid="context-banner"
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      <div className={styles.content}>
        <p className={styles.title}>{title}</p>
        <div className={`${styles.description} ${shared.wrappingText}`}>{description}</div>
      </div>
      {action ? <div className={styles.action}>{action}</div> : null}
    </section>
  )
}
