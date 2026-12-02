import React from 'react'
import { usePresence } from '../../../internal/presence'
import { cx } from '../../../internal/polymorphic'
import styles from './Banner.module.scss'

export type BannerTone = 'info' | 'success' | 'warning' | 'danger'

export interface BannerProps {
  tone?: BannerTone
  title?: React.ReactNode
  children?: React.ReactNode
  action?: React.ReactNode
  open?: boolean
  className?: string
}

export const Banner: React.FC<BannerProps> = ({
  tone = 'info',
  title,
  children,
  action,
  open = true,
  className
}) => {
  const presence = usePresence(open)
  if (!presence.rendered) return null

  return (
    <div
      className={cx(styles.banner, className)}
      data-banner
      data-state={presence.phase}
      data-tone={tone}
      aria-hidden={presence.phase === 'exit' ? 'true' : undefined}
      onAnimationEnd={() => {
        if (presence.phase === 'exit') presence.completeTransition()
      }}
    >
      <div className={styles.copy} role={tone === 'danger' ? 'alert' : 'status'}>
        {title ? <strong className={styles.title}>{title}</strong> : null}
        {children ? <span className={styles.message}>{children}</span> : null}
      </div>
      {action ? <div className={styles.action}>{action}</div> : null}
    </div>
  )
}
