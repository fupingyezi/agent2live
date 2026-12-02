import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Badge.module.scss'

export interface BadgeProps {
  value: number
  max?: number
  label?: string
  className?: string
}

export const Badge: React.FC<BadgeProps> = ({ value, max = 99, label, className }) => {
  const overflow = value > max
  return (
    <span
      className={cx(styles.badge, overflow && styles.overflow, className)}
      data-size="18"
      data-state={overflow ? 'overflow' : 'default'}
      aria-label={label}
    >
      {overflow ? `${String(max)}+` : value}
    </span>
  )
}
