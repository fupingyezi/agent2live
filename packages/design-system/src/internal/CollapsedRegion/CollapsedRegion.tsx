import React from 'react'
import { cx } from '../polymorphic'
import styles from './CollapsedRegion.module.scss'

export interface CollapsedRegionProps {
  open: boolean
  children: React.ReactNode
  id?: string
  className?: string
}

export const CollapsedRegion: React.FC<CollapsedRegionProps> = ({
  open,
  children,
  id,
  className
}) => {
  return (
    <div className={cx(styles.region, className)} data-state={open ? 'open' : 'closed'}>
      <div
        id={id}
        ref={(element) => {
          if (element === null) return
          if (open) element.removeAttribute('inert')
          else element.setAttribute('inert', '')
        }}
        className={styles.content}
        aria-hidden={open ? undefined : 'true'}
      >
        <div className={styles.contentInner}>{children}</div>
      </div>
    </div>
  )
}
