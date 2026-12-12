import React from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronLeft } from 'lucide-react'
import { Icon } from '@agent2live/ui-kit'
import styles from './management.module.scss'

export interface PageBarProps {
  title: string
  backTo?: string
  note?: React.ReactNode
  tabs?: React.ReactNode
  search?: React.ReactNode
  actions?: React.ReactNode
}

/** 页面顶栏：白底 56px，左侧可选返回键与页标题，随后附注，右侧搜索与主动作。 */
export const PageBar: React.FC<PageBarProps> = ({ title, backTo, note, tabs, search, actions }) => {
  const navigate = useNavigate()
  return (
    <header className={styles.bar!}>
      {backTo === undefined ? null : (
        <Icon
          interactive
          label="返回设置"
          size={26}
          glyphSize={15}
          strokeWidth={3.2}
          className={styles.barBack!}
          data-testid="page-bar-back"
          onClick={() => void navigate(backTo)}
        >
          <ChevronLeft aria-hidden="true" />
        </Icon>
      )}
      <h1 className={styles.barTitle!}>{title}</h1>
      {note === undefined ? null : (
        <span className={styles.barNote!}>
          <span className={styles.barNoteDivider!} aria-hidden="true" />
          {note}
        </span>
      )}
      {tabs}
      <span className={styles.barSpacer!} />
      {search === undefined ? null : <div className={styles.barSearch!}>{search}</div>}
      {actions}
    </header>
  )
}
