import React from 'react'
import { Button, Tooltip } from '@agent2live/ui-kit'
import { Activity, MessageCircle, MessagesSquare } from 'lucide-react'
import styles from './pet.module.scss'

export type PetHoverPanel = 'chat' | 'status' | 'conversation'

export interface PetHoverMenuProps {
  visible: boolean
  enabled: Record<PetHoverPanel, boolean>
  onSelect(panel: PetHoverPanel): void
}

const ITEMS: Array<{
  id: PetHoverPanel
  label: string
  icon: React.ReactNode
}> = [
  { id: 'chat', label: '聊天', icon: <MessageCircle size={16} /> },
  { id: 'status', label: '任务状态', icon: <Activity size={16} /> },
  { id: 'conversation', label: '完整对话', icon: <MessagesSquare size={16} /> }
]

export const PetHoverMenu: React.FC<PetHoverMenuProps> = ({ visible, enabled, onSelect }) => (
  <nav
    className={styles.hoverMenu!}
    data-state={visible ? 'visible' : 'hidden'}
    data-interactive="true"
    aria-label="桌宠快捷入口"
    aria-hidden={visible ? undefined : 'true'}
  >
    {ITEMS.map((item) => (
      <Tooltip key={item.id} label={item.label}>
        <Button
          size="icon"
          variant="secondary"
          className={styles.hoverButton!}
          aria-label={item.label}
          disabled={!enabled[item.id]}
          tabIndex={visible ? 0 : -1}
          onClick={() => onSelect(item.id)}
        >
          {item.icon}
        </Button>
      </Tooltip>
    ))}
  </nav>
)
