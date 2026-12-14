import React from 'react'
import type { PetTaskDto } from '../../api'
import styles from './WorkingStatusBar.module.scss'

export interface WorkingStatusBarProps {
  available: boolean
  items: PetTaskDto[]
  style?: React.CSSProperties
}

const STATUS_LABEL: Record<PetTaskDto['status'], string> = {
  working: '执行中',
  waiting: '等待中',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  unknown: '未知'
}

/** 头顶任务条最多两行活动，第三行只折叠数量。 */
export const WorkingStatusBar: React.FC<WorkingStatusBarProps> = ({ available, items, style }) => (
  <div
    className={styles.bar!}
    data-pet-task-bar="true"
    aria-live="polite"
    {...(style === undefined ? {} : { style })}
  >
    {!available ? (
      <span>任务状态暂不可用</span>
    ) : items.length === 0 ? (
      <span>空闲</span>
    ) : (
      <>
        {items.slice(0, 2).map((item) => (
          <span key={item.id} className={styles.line}>
            {item.projectLabel} · {item.activityLabel ?? STATUS_LABEL[item.status]}
          </span>
        ))}
        {items.length > 2 ? <span className={styles.more}>其余 {items.length - 2} 个</span> : null}
      </>
    )}
  </div>
)
