import React from 'react'
import { Activity, MessageCircle, MessagesSquare } from 'lucide-react'
import { Button, Tooltip } from '@agent2live/ui-kit'
import styles from './pet.module.scss'

export type PetHoverPanel = 'chat' | 'status' | 'conversation'

export interface PetHoverMenuProps {
  visible: boolean
  enabled: Record<PetHoverPanel, boolean>
  activePanel: PetHoverPanel | null
  onSelect(panel: PetHoverPanel): void
}

const ITEMS: Array<{
  id: PetHoverPanel
  label: string
  disabledReason?: string
  icon: React.ReactNode
}> = [
  { id: 'chat', label: '聊天', icon: <MessageCircle size={16} aria-hidden="true" /> },
  {
    id: 'status',
    label: '任务状态',
    disabledReason: '任务监听未接入',
    icon: <Activity size={16} aria-hidden="true" />
  },
  { id: 'conversation', label: '完整对话', icon: <MessagesSquare size={16} aria-hidden="true" /> }
]

export const PetHoverMenu: React.FC<PetHoverMenuProps> = ({ visible, enabled, activePanel, onSelect }) => (
  <nav
    className={styles.hoverMenu!}
    data-state={visible ? 'visible' : 'hidden'}
    data-interactive="true"
    aria-label="桌宠快捷入口"
    aria-hidden={visible ? undefined : 'true'}
  >
    {ITEMS.map((item) => {
      const label = enabled[item.id] ? item.label : (item.disabledReason ?? item.label)
      const button = (
        <Button
          size="icon"
          variant="secondary"
          className={styles.hoverButton!}
          aria-label={item.label}
          aria-expanded={activePanel === item.id}
          disabled={!enabled[item.id]}
          tabIndex={visible ? 0 : -1}
          onClick={() => onSelect(item.id)}
        >
          {item.icon}
        </Button>
      )
      // 快捷聊天打开时列体直接悬在入口上方，提示气泡会盖住输入框，此时不再展示。
      return activePanel === 'chat' ? (
        <React.Fragment key={item.id}>{button}</React.Fragment>
      ) : (
        <Tooltip key={item.id} label={label}>
          {button}
        </Tooltip>
      )
    })}
  </nav>
)
