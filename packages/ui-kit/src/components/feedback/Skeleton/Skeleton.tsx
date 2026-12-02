import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Skeleton.module.scss'

export interface SkeletonProps {
  variant?: 'text' | 'block' | 'card'
  className?: string
}

export const Skeleton: React.FC<SkeletonProps> = ({ variant = 'text', className }) => (
  <span
    className={cx(styles.skeleton, styles[variant], className)}
    data-testid="skeleton"
    data-variant={variant}
  />
)
