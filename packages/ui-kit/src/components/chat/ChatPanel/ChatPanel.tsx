import React from 'react'
import { renderPortalInto } from '../../../internal/portal'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatPanel.module.scss'

export interface ChatPanelProps {
  title: React.ReactNode
  subtitle?: React.ReactNode
  leading?: React.ReactNode
  headerActions?: React.ReactNode
  context?: React.ReactNode
  mode?: 'thread' | 'history'
  history?: React.ReactNode
  children: React.ReactNode
  dock?: React.ReactNode
  composer?: React.ReactNode
  label?: string
  className?: string
}

const ChatInteractionDockContext = React.createContext<HTMLDivElement | null | undefined>(undefined)

export interface ChatInteractionDockProps {
  children: React.ReactNode
}

/** 运行内的待处理交互直接投影到所属对话的输入区；独立运行面板保留原位。 */
export const ChatInteractionDock: React.FC<ChatInteractionDockProps> = ({ children }) => {
  const target = React.useContext(ChatInteractionDockContext)
  if (target === undefined) return <>{children}</>
  return target === null ? null : renderPortalInto(children, target)
}

/** 固定卡头与输入区的可滚动对话面板。 */
export const ChatPanel: React.FC<ChatPanelProps> = ({
  title,
  subtitle,
  leading,
  headerActions,
  context,
  mode = 'thread',
  history,
  children,
  dock,
  composer,
  label,
  className
}) => {
  const [interactionDock, setInteractionDock] = React.useState<HTMLDivElement | null>(null)
  const accessibleLabel = label ?? (typeof title === 'string' ? title : '对话')
  return (
    <section className={cx(styles.panel, className)} aria-label={accessibleLabel}>
      <header className={styles.header}>
        {leading === undefined ? null : <span className={styles.leading}>{leading}</span>}
        <div className={styles.heading}>
          <h2 className={styles.title}>{title}</h2>
          {subtitle === undefined ? null : <span className={styles.subtitle}>{subtitle}</span>}
        </div>
        <span className={styles.spacer} aria-hidden="true" />
        {headerActions === undefined ? null : (
          <div className={styles.actions} data-chat-header-actions>
            {headerActions}
          </div>
        )}
      </header>
      {mode === 'thread' && context !== undefined ? context : null}
      <div
        className={styles.flow}
        data-mode={mode}
        data-chat-flow
        {...(mode === 'thread' ? { role: 'log', 'aria-label': `${accessibleLabel}对话` } : {})}
      >
        <ChatInteractionDockContext.Provider value={interactionDock}>
          {mode === 'history' ? (history ?? children) : children}
        </ChatInteractionDockContext.Provider>
      </div>
      {dock === undefined ? null : (
        <div className={styles.dock} data-chat-dock>
          {dock}
        </div>
      )}
      <div className={styles.interactionDock} data-chat-interaction-dock ref={setInteractionDock} />
      {composer}
    </section>
  )
}
