import React from 'react'
import styles from './AssistantPanel.module.scss'

export interface AssistantPanelProps {
  title: string
  /** 卡片头部右侧的状态或操作区。 */
  headerTrailing?: React.ReactNode
  /** 头部下方、对话流上方的阶段专属区块。 */
  subheader?: React.ReactNode
  panelLabel?: string
  flowLabel: string
  testId?: string
  className?: string
  composer?: React.ReactNode
  children: React.ReactNode
}

/** 各阶段共用的 AI 助手卡片：卡头、对话流与输入区只在这里定义一次。 */
export const AssistantPanel: React.FC<AssistantPanelProps> = ({
  title,
  headerTrailing = null,
  subheader = null,
  panelLabel,
  flowLabel,
  testId,
  className,
  composer = null,
  children
}) => {
  return (
    <section
      className={className === undefined ? styles.panel : `${styles.panel} ${className}`}
      aria-label={panelLabel ?? title}
      {...(testId === undefined ? {} : { 'data-testid': testId })}
    >
      <header className={styles.header}>
        <h2 className={styles.title}>{title}</h2>
        <span className={styles.spacer} aria-hidden="true" />
        {headerTrailing}
      </header>
      {subheader}
      <div className={styles.flow} role="log" aria-label={flowLabel}>
        {children}
      </div>
      {composer}
    </section>
  )
}
