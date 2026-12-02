import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Icon.module.scss'

export type IconSize = 14 | 16 | 18 | 22 | 26

export type IconTone = 'current' | 'secondary' | 'accent' | 'warning' | 'danger'

export interface IconProps {
  children: React.ReactNode
  size?: IconSize
  tone?: IconTone
  label?: string
  className?: string
}

export const Icon: React.FC<IconProps> = ({ children, size = 16, tone = 'current', label, className }) => (
  <span
    className={cx(styles.icon, className)}
    style={{ '--a2l-icon-size': `${String(size)}px` } as React.CSSProperties}
    data-size={size}
    data-tone={tone}
    role={label ? 'img' : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : 'true'}
  >
    {children}
  </span>
)
