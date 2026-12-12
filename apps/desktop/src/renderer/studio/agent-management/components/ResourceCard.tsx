import React from 'react'
import styles from './management.module.scss'

export interface ResourceCardProps {
  title: React.ReactNode
  count?: number
  actions?: React.ReactNode
  empty?: React.ReactNode
  children?: React.ReactNode
  className?: string
}

/** 管理面资源卡：52px 卡头（标题 + 计数徽标）+ 分隔线 + 行列表或空态。 */
export const ResourceCard: React.FC<ResourceCardProps> = ({
  title,
  count,
  actions,
  empty,
  children,
  className
}) => {
  const hasChildren = React.Children.count(children) > 0
  return (
    <section className={className ?? styles.card}>
      <header className={styles.cardHead!}>
        <h2 className={styles.cardTitle!}>{title}</h2>
        {actions}
        <span className={styles.barSpacer!} />
        {count === undefined ? null : <span className={styles.cardCount!}>{count}</span>}
      </header>
      {hasChildren ? (
        <div className={styles.cardBody!}>{children}</div>
      ) : (
        <div className={styles.cardEmpty!}>{empty}</div>
      )}
    </section>
  )
}
