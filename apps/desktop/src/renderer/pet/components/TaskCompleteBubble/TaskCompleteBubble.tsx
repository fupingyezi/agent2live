import React from 'react'
import { Check, X } from 'lucide-react'
import { Button } from '@agent2live/ui-kit'
import type { PetTaskCompletion } from '../../hooks'
import { taskSourceLabel } from '../task-display'
import styles from './TaskCompleteBubble.module.scss'

export interface TaskCompleteBubbleProps {
  completions: PetTaskCompletion[]
  style?: React.CSSProperties
  onDismiss(id: string): void
}

/** 多个完成事件聚合成一条提醒，关闭时一并移除当前批次。 */
export const TaskCompleteBubble: React.FC<TaskCompleteBubbleProps> = ({ completions, style, onDismiss }) => {
  if (completions.length === 0) return null
  const first = completions[0]!
  const line1 = `${taskSourceLabel(first.source)} · ${first.projectLabel}`
  const line2 = completions.length === 1 ? '任务已完成' : `${completions.length} 个任务已完成`
  return (
    <div
      className={styles.bubble!}
      data-pet-complete-bubble="true"
      role="status"
      aria-live="polite"
      {...(style === undefined ? {} : { style })}
    >
      <span className={styles.mark!} aria-hidden="true">
        <Check size={14} aria-hidden="true" />
      </span>
      <span className={styles.lines!}>
        <span className={styles.meta!}>{line1}</span>
        <span className={styles.title!}>{line2}</span>
      </span>
      <Button
        size="icon"
        variant="secondary"
        className={styles.close!}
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
