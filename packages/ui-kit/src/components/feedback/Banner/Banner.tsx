import React from 'react'
import { usePresence } from '../../../internal/presence'
import { cx } from '../../../internal/polymorphic'
import styles from './Banner.module.scss'

export type BannerTone = 'info' | 'neutral' | 'success' | 'warning' | 'danger'

export type BannerLayout = 'inline' | 'stacked' | 'pending'

export interface BannerProps {
  tone?: BannerTone
  title?: React.ReactNode
  meta?: React.ReactNode
  icon?: React.ReactNode
  layout?: BannerLayout
  children?: React.ReactNode
  action?: React.ReactNode
  open?: boolean
  className?: string
}

export const Banner: React.FC<BannerProps> = ({
  tone = 'info',
  title,
  meta,
  icon,
  layout = 'inline',
  children,
  action,
  open = true,
  className
}) => {
  const presence = usePresence(open)
  if (!presence.rendered) return null

  const statusRole = tone === 'danger' ? 'alert' : 'status'
  const content =
    layout === 'inline' ? (
      <div className={styles.copy} role={tone === 'danger' ? 'alert' : 'status'}>
        {title ? <strong className={styles.title}>{title}</strong> : null}
        {children ? <span className={styles.message}>{children}</span> : null}
      </div>
    ) : layout === 'pending' ? (
      <>
        {icon === undefined ? null : (
          <span className={styles.icon} aria-hidden="true">
            {icon}
          </span>
        )}
        <div className={styles.pendingCopy}>
          {children === undefined ? null : <span className={styles.pendingMessage}>{children}</span>}
          {meta === undefined ? null : <span className={styles.pendingMeta}>{meta}</span>}
        </div>
      </>
    ) : (
      <>
        <div className={styles.header}>
          {icon === undefined ? null : (
            <span className={styles.icon} aria-hidden="true">
              {icon}
            </span>
          )}
          {title === undefined ? null : <strong className={styles.headerTitle}>{title}</strong>}
          <span className={styles.spacer} />
          {meta === undefined ? null : <span className={styles.meta}>{meta}</span>}
        </div>
        {children === undefined ? null : <div className={styles.body}>{children}</div>}
      </>
    )

  return (
    <div
      className={cx(styles.banner, className)}
      data-banner
      data-state={presence.phase}
      data-tone={tone}
      data-layout={layout}
      role={layout === 'inline' ? undefined : statusRole}
      aria-hidden={presence.phase === 'exit' ? 'true' : undefined}
      onAnimationEnd={() => {
        if (presence.phase === 'exit') presence.completeTransition()
      }}
    >
      {content}
      {action ? <div className={styles.action}>{action}</div> : null}
    </div>
  )
}
