import React from 'react'
import { X } from 'lucide-react'
import { Icon } from '@agent2live/ui-kit'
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
        <Icon
          interactive
          size={14}
          glyphSize={12}
          label={removeLabel}
          className={styles.chipRemove!}
          onClick={onRemove}
        >
          <X size={12} aria-hidden="true" />
        </Icon>
      )}
    </span>
  )
}
