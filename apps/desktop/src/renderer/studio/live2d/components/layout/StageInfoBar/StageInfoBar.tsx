import React from 'react'
import shared from '../live2d-layout.module.scss'
import styles from './StageInfoBar.module.scss'

export interface StageInfoBarProps {
  title: React.ReactNode
  metadata: Array<{ label?: string; value: React.ReactNode }>
  actions?: React.ReactNode
  /** 嵌入已有的页头容器时改用 div，避免出现嵌套的 banner 地标。 */
  as?: 'header' | 'div'
  /** 紧凑事实行把元信息排成单行徽标，供画布优先的页面使用。 */
  variant?: 'stacked' | 'facts'
}

/** 阶段页的标题行：轻分隔线承载标题、标签值元信息和右侧操作，不占用卡片层级。 */
export const StageInfoBar: React.FC<StageInfoBarProps> = ({
  title,
  metadata,
  actions,
  as: Tag = 'header',
  variant = 'stacked'
}) => {
  if (variant === 'facts') {
    return (
      <Tag className={`${shared.dividerRow} ${styles.bar} ${styles.factsBar}`} data-testid="stage-info-bar">
        <h1 className={styles.title}>{title}</h1>
        <ul className={styles.facts}>
          {metadata.map((entry, index) => (
            <li key={entry.label ?? String(index)} className={styles.fact}>
              {entry.label !== undefined ? <span className={styles.factLabel}>{entry.label}</span> : null}
              <span className={`${styles.factValue} ${shared.wrappingText}`}>{entry.value}</span>
            </li>
          ))}
        </ul>
        {actions ? <div className={styles.actions}>{actions}</div> : null}
      </Tag>
    )
  }

  return (
    <Tag className={`${shared.dividerRow} ${styles.bar}`} data-testid="stage-info-bar">
      <h1 className={styles.title}>{title}</h1>
      <dl className={styles.metadata}>
        {metadata.map((entry, index) => (
          <div key={entry.label ?? String(index)} className={styles.metadataItem}>
            <dt className={shared.metaLabel}>{entry.label}</dt>
            <dd className={`${styles.metadataValue} ${shared.wrappingText}`}>{entry.value}</dd>
          </div>
        ))}
      </dl>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </Tag>
  )
}
