import React from 'react'
import { ChevronLeft } from 'lucide-react'
import { Icon } from '@agent2live/ui-kit'
import styles from './WorkbenchTopbar.module.scss'

export interface WorkbenchTopbarProps {
  title: string
  subtitle?: string | null
  actions?: React.ReactNode
  onBack(): void
}

/** 顶栏承载返回入口、标题与右侧操作；返回与角色台保持同一位置和图标。 */
export const WorkbenchTopbar: React.FC<WorkbenchTopbarProps> = ({ title, subtitle, actions, onBack }) => {
  return (
    <header className={styles['wb3-topbar']!} data-testid="wb3-topbar">
      <div className={styles['wb3-topbar-heading']!}>
        <Icon
          interactive
          label="返回角色驾驶舱"
          size={26}
          glyphSize={15}
          strokeWidth={3.2}
          className={styles['wb3-topbar-back']!}
          data-testid="art-back"
          onClick={onBack}
        >
          <ChevronLeft aria-hidden="true" />
        </Icon>
        <h1>{title}</h1>
        {subtitle ? <span>{subtitle}</span> : null}
      </div>
      {actions ? <div className={styles['wb3-topbar-actions']!}>{actions}</div> : null}
    </header>
  )
}
