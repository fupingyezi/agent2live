import React from 'react'
import shared from '../live2d-layout.module.scss'
import styles from './StageInfoBar.module.scss'

export interface StageInfoBarProps {
  title: React.ReactNode
  metadata: Array<{ label: string; value: React.ReactNode }>
  actions?: React.ReactNode
  /** 嵌入已有的页头容器时改用 div，避免出现嵌套的 banner 地标。 */
  as?: 'header' | 'div'
}

/** 阶段页的标题行：轻分隔线承载标题、标签值元信息和右侧操作，不占用卡片层级。 */
export const StageInfoBar: React.FC<StageInfoBarProps> = ({
  title,
  metadata,
  actions,
  as: Tag = 'header'
}) => {
  return (
    <Tag className={`${shared.dividerRow} ${styles.bar}`} data-testid="stage-info-bar">
      <h1 className={styles.title}>{title}</h1>
      <dl className={styles.metadata}>
        {metadata.map((entry) => (
          <div key={entry.label} className={styles.metadataItem}>
            <dt className={shared.metaLabel}>{entry.label}</dt>
            <dd className={`${styles.metadataValue} ${shared.wrappingText}`}>{entry.value}</dd>
          </div>
        ))}
      </dl>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </Tag>
  )
}
