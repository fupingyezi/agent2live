import React from 'react'
import styles from './management.module.scss'

export interface PageBarProps {
  title: string
  tabs?: React.ReactNode
  search?: React.ReactNode
  actions?: React.ReactNode
}

/** 页面顶栏：白底 56px，左侧页标题与分段切换，右侧搜索与主动作。 */
export const PageBar: React.FC<PageBarProps> = ({ title, tabs, search, actions }) => (
  <header className={styles.bar!}>
    <h1 className={styles.barTitle!}>{title}</h1>
    {tabs}
    <span className={styles.barSpacer!} />
    {search === undefined ? null : <div className={styles.barSearch!}>{search}</div>}
    {actions}
  </header>
)
