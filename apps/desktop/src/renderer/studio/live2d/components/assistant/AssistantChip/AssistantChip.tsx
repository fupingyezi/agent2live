import React from 'react'
import { X } from 'lucide-react'
import styles from './AssistantChip.module.scss'

export interface AssistantChipProps {
  icon?: React.ReactNode
  children: React.ReactNode
  onRemove?(): void
  removeLabel?: string
}

/** 输入区上方的上下文胶囊；只有可移除时才渲染移除按钮。 */
export const AssistantChip: React.FC<AssistantChipProps> = ({
  icon,
  children,
  onRemove,
  removeLabel = '移除上下文'
}) => {
  return (
    <span className={styles.chip}>
      {icon}
      {children}
      {onRemove === undefined ? null : (
        <button type="button" className={styles.chipRemove} aria-label={removeLabel} onClick={onRemove}>
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </span>
  )
}
