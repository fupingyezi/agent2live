import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Loading.module.scss'

export interface LoadingProps {
  label: string
  size?: 14 | 18 | 24
  labelText?: React.ReactNode
  className?: string
}

export const Loading: React.FC<LoadingProps> = ({ label, size = 18, labelText, className }) => (
  <span className={cx(styles.loading, className)} role="status" aria-label={label} data-size={size}>
    <span className={styles.spinner} aria-hidden="true" />
    {labelText ? <span className={styles.label}>{labelText}</span> : null}
  </span>
)
