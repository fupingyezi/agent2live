import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Pill.module.scss'

export type PillTone = 'neutral' | 'accent' | 'warning'

export interface PillProps extends React.HTMLAttributes<HTMLSpanElement> {
  children: React.ReactNode
  tone?: PillTone
}

export const Pill: React.FC<PillProps> = ({ tone = 'neutral', className, children, ...rest }) => (
  <span className={cx(styles.pill, className)} data-size="26" data-state={tone} {...rest}>
    {children}
  </span>
)
