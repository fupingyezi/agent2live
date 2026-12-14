import React from 'react'
import { X } from 'lucide-react'
import { Button } from '@agent2live/ui-kit'
import type { PetTaskCompletion } from '../../hooks'
import styles from './TaskCompleteBubble.module.scss'

export interface TaskCompleteBubbleProps {
  completions: PetTaskCompletion[]
  style?: React.CSSProperties
  onDismiss(id: string): void
}

/** 多个完成事件聚合成一条提醒，关闭时一并移除当前批次。 */
export const TaskCompleteBubble: React.FC<TaskCompleteBubbleProps> = ({ completions, style, onDismiss }) => {
  if (completions.length === 0) return null
  const text =
    completions.length === 1 ? `${completions[0]!.projectLabel} 已完成` : `${completions.length} 个任务已完成`
  return (
    <div
      className={styles.bubble!}
      data-pet-complete-bubble="true"
      role="status"
      aria-live="polite"
      {...(style === undefined ? {} : { style })}
    >
      <span className={styles.text!}>{text}</span>
      <Button
        size="icon"
        variant="quiet"
        aria-label="收起提醒"
        onClick={() => {
          for (const completion of completions) onDismiss(completion.id)
        }}
      >
        <X size={14} aria-hidden="true" />
      </Button>
    </div>
  )
}
