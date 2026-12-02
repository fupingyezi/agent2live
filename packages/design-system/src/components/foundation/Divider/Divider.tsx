import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Divider.module.scss'

export interface DividerProps {
  orientation?: 'horizontal' | 'vertical'
  className?: string
}

export const Divider: React.FC<DividerProps> = ({ orientation = 'horizontal', className }) => (
  <div
    className={cx(styles.divider, styles[orientation], className)}
    role="separator"
    aria-orientation={orientation}
  />
)
