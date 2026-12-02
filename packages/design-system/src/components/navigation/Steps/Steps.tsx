import React from 'react'
import { Check } from 'lucide-react'
import { cx } from '../../../internal/polymorphic'
import styles from './Steps.module.scss'

export type StepStatus = 'complete' | 'current' | 'upcoming'

export interface StepItem {
  id: string
  label: React.ReactNode
  status: StepStatus
}

export interface StepsProps {
  label: string
  items: StepItem[]
  className?: string
}

export const Steps: React.FC<StepsProps> = ({ label, items, className }) => (
  <ol className={cx(styles.steps, className)} aria-label={label}>
    {items.map((item, index) => (
      <li key={item.id} data-state={item.status}>
        <span className={styles.marker} aria-hidden="true">
          {item.status === 'complete' ? <Check size={12} /> : index + 1}
        </span>
        <span className={styles.label}>{item.label}</span>
      </li>
    ))}
  </ol>
)
