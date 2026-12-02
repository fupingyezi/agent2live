import React, { useId, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import { usePresence } from '../../../internal/presence'
import styles from './Tooltip.module.scss'

export interface TooltipProps {
  label: React.ReactNode
  children: React.ReactNode
  className?: string
}

export const Tooltip: React.FC<TooltipProps> = ({ label, children, className }) => {
  const id = useId()
  const [open, setOpen] = useState(false)
  const presence = usePresence(open)
  return (
    <span
      className={cx(styles.tooltipWrap, className)}
      aria-describedby={open ? id : undefined}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      {children}
      {presence.rendered ? (
        <span
          id={id}
          role="tooltip"
          className={styles.tooltip}
          data-state={presence.phase}
          aria-hidden={presence.phase === 'exit' ? 'true' : undefined}
          onAnimationEnd={() => {
            if (presence.phase === 'exit') presence.completeTransition()
          }}
        >
          {label}
        </span>
      ) : null}
    </span>
  )
}
