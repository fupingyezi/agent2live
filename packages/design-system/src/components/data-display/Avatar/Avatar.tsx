import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Avatar.module.scss'

export interface AvatarProps {
  src?: string
  alt?: string
  name?: string
  size?: 28 | 36 | 48
  stacked?: boolean
  className?: string
}

function initials(name: string | undefined): string {
  const value = name?.trim() ?? ''
  if (value.length === 0) return '—'
  return Array.from(value)[0] ?? '—'
}

export const Avatar: React.FC<AvatarProps> = ({
  src,
  alt,
  name,
  size = 36,
  stacked = false,
  className
}) => (
  <span
    className={cx(styles.avatar, stacked && styles.stacked, className)}
    data-size={size}
    data-stacked={stacked ? 'true' : undefined}
    title={name}
  >
    {src ? <img src={src} alt={alt ?? name ?? ''} /> : <span>{initials(name)}</span>}
  </span>
)
