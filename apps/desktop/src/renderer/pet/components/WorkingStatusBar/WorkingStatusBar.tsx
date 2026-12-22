import React from 'react'
import { ChevronRight } from 'lucide-react'
import type { PetTaskDto } from '../../api'
import { TASK_SOURCE_LABEL, TASK_STRIP_STATUS_LABEL, taskRowTime } from '../task-display'
import styles from './WorkingStatusBar.module.scss'

export interface WorkingStatusBarProps {
  available: boolean
  items: PetTaskDto[]
  style?: React.CSSProperties
}

/** 头顶任务条最多两行活动，第三行只折叠数量；空闲时不占用头顶空间。 */
export const WorkingStatusBar: React.FC<WorkingStatusBarProps> = ({ available, items, style }) => {
  if (available && items.length === 0) return null
  return (
    <div
      className={styles.bar!}
      data-pet-task-bar="true"
      aria-live="polite"
      {...(style === undefined ? {} : { style })}
    >
      {!available ? (
        <span className={styles.note}>任务状态暂不可用</span>
      ) : (
        <>
          {items.slice(0, 2).map((item) => (
            <div key={item.id} className={styles.row}>
              <span className={styles.dot} data-status={item.status} aria-hidden="true" />
              <span className={styles.agent}>{TASK_SOURCE_LABEL[item.source]}</span>
              <span className={styles.project}>· {item.projectLabel}</span>
              <span className={styles.state}>{TASK_STRIP_STATUS_LABEL[item.status]}</span>
              <span className={styles.time}>{taskRowTime(item)}</span>
            </div>
          ))}
          {items.length > 2 ? (
            <div className={styles.more}>
              <span>其余 {items.length - 2} 个</span>
              <ChevronRight size={14} className={styles.moreIcon} aria-hidden="true" />
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
