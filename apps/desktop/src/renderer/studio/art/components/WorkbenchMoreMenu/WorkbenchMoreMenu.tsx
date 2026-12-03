import React, { useState } from 'react'
import { Icon, Menu } from '@agent2live/ui-kit'
import styles from './WorkbenchMoreMenu.module.scss'

export interface WorkbenchMoreMenuProps {
  onOpenProjectInfo(): void
  onOpenVersionHistory(): void
}

export const WorkbenchMoreMenu: React.FC<WorkbenchMoreMenuProps> = ({
  onOpenProjectInfo,
  onOpenVersionHistory
}) => {
  const [open, setOpen] = useState(false)

  const choose = (action: () => void): void => {
    setOpen(false)
    action()
  }

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      placement="bottom-end"
      label="更多"
      trigger={
        <Icon interactive label="更多" className={styles['wb3-more-button']!}>
          <span className={styles['wb3-more-dot']!} aria-hidden="true" />
          <span className={styles['wb3-more-dot']!} aria-hidden="true" />
          <span className={styles['wb3-more-dot']!} aria-hidden="true" />
        </Icon>
      }
      groups={[
        {
          id: 'workbench',
          items: [
            {
              id: 'project-info',
              label: '项目信息',
              description: '角色与当前内容',
              onSelect: () => choose(onOpenProjectInfo)
            },
            {
              id: 'version-history',
              label: '版本历史',
              description: '查看提示词修改记录',
              onSelect: () => choose(onOpenVersionHistory)
            }
          ]
        }
      ]}
    />
  )
}
