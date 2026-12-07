import React from 'react'
import styles from './Live2DStageState.module.scss'

export interface Live2DStageStateProps {
  state: 'empty' | 'invalid'
  icon: React.ReactNode
  title: string
  description: string
  action: React.ReactNode
  testId: string
}

/** 阶段级空态与错误态只保留一个状态来源，避免画布、侧栏和底栏各自解释同一份缺失。 */
export const Live2DStageState: React.FC<Live2DStageStateProps> = ({
  state,
  icon,
  title,
  description,
  action,
  testId
}) => {
  const titleId = React.useId()
  const descriptionId = React.useId()

  return (
    <main
      className={styles.page}
      data-state={state}
      data-testid={testId}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <div className={styles.content}>
        <div className={styles.mark} aria-hidden="true">
          {icon}
        </div>
        <h2 id={titleId} className={styles.title}>
          {title}
        </h2>
        <p id={descriptionId} className={styles.description}>
          {description}
        </p>
        <div className={styles.action}>{action}</div>
      </div>
    </main>
  )
}
