import React from 'react'
import { PageBar } from './PageBar'
import styles from './management.module.scss'

export interface ManagementPageProps {
  title: string
  tabs?: React.ReactNode
  search?: React.ReactNode
  actions?: React.ReactNode
  children?: React.ReactNode
}

/** 管理面页面骨架：吸顶页头 + 浅灰内容区，内容区纵向间距 16px。 */
export const ManagementPage: React.FC<ManagementPageProps> = ({ title, tabs, search, actions, children }) => (
  <div className={styles.page!}>
    <PageBar title={title} tabs={tabs} search={search} actions={actions} />
    <div className={styles.content!}>{children}</div>
  </div>
)
