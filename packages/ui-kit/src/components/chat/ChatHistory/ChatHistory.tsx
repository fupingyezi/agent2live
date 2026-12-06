import React from 'react'
import { ChevronRight, Pencil, Trash2 } from 'lucide-react'
import { Icon } from '../../foundation/Icon'
import styles from './ChatHistory.module.scss'

export interface ChatHistoryItem {
  id: string
  title: string
  updatedAt: React.ReactNode
  current?: boolean
  draft?: boolean
  activity?: 'running' | 'waiting' | 'error'
  /** 本地未落库的对话没有可管理行，隐藏重命名与删除。 */
  manageable?: boolean
}

export interface ChatHistoryGroup {
  id: string
  label: React.ReactNode
  items: ChatHistoryItem[]
}

export interface ChatHistoryFooterAction {
  label: React.ReactNode
  meta?: React.ReactNode
  onSelect(): void
}

export interface ChatHistoryProps {
  groups: ChatHistoryGroup[]
  label?: string
  empty?: React.ReactNode
  footerAction?: ChatHistoryFooterAction
  onSelect?(id: string): void
  onRename?(id: string, title: string): void
  onDelete?(id: string): void
  className?: string
}

/** 按时间分组的对话历史，选择与行内管理使用独立键盘目标。 */
export const ChatHistory: React.FC<ChatHistoryProps> = ({
  groups,
  label = '对话历史',
  empty = '没有其他对话',
  footerAction,
  onSelect,
  onRename,
  onDelete,
  className
}) => {
  const [editingId, setEditingId] = React.useState<string>()
  const [titleDraft, setTitleDraft] = React.useState('')
  const historyId = React.useId()
  const cancelledRef = React.useRef(false)
  const hasItems = groups.some((group) => group.items.length > 0)

  const beginRename = (item: ChatHistoryItem): void => {
    cancelledRef.current = false
    setEditingId(item.id)
    setTitleDraft(item.title)
  }

  const finishRename = (item: ChatHistoryItem): void => {
    if (cancelledRef.current) {
      cancelledRef.current = false
      setEditingId(undefined)
      return
    }
    if (editingId !== item.id) return
    const title = titleDraft.trim()
    if (title !== '') onRename?.(item.id, title)
    setEditingId(undefined)
  }

  const cancelRename = (): void => {
    cancelledRef.current = true
    setEditingId(undefined)
  }

  if (!hasItems) {
    return <div className={styles.empty}>{empty}</div>
  }

  return (
    <nav className={className} aria-label={label} data-chat-history>
      {groups.map((group) => (
        <section key={group.id} className={styles.group} aria-labelledby={`${historyId}-${group.id}`}>
          <h3 id={`${historyId}-${group.id}`} className={styles.groupLabel}>
            {group.label}
          </h3>
          <ul className={styles.list}>
            {group.items.map((item) => (
              <li
                key={item.id}
                className={styles.row}
                data-chat-history-row
                {...(item.current ? { 'aria-current': 'page' as const } : {})}
              >
                <span className={styles.marker} aria-hidden="true" />
                {editingId === item.id ? (
                  <input
                    className={styles.renameInput}
                    aria-label="对话标题"
                    value={titleDraft}
                    autoFocus
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onBlur={() => finishRename(item)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        event.currentTarget.blur()
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelRename()
                        event.currentTarget.blur()
                      }
                    }}
                  />
                ) : (
                  <button type="button" className={styles.title} onClick={() => onSelect?.(item.id)}>
                    {item.title}
                  </button>
                )}
                {item.current ? <span className={styles.current}>当前</span> : null}
                {item.draft ? (
                  <span className={styles.draft} role="img" aria-label="有未发送草稿" title="有未发送草稿" />
                ) : null}
                {item.activity === undefined ? null : (
                  <span className={styles.current} role="status">
                    {item.activity === 'running' ? '运行中' : item.activity === 'waiting' ? '等待中' : '失败'}
                  </span>
                )}
                <span className={styles.time}>{item.updatedAt}</span>
                {item.manageable === false ? null : (
                  <span className={styles.actions}>
                    <Icon
                      interactive
                      label={`重命名 ${item.title}`}
                      size={22}
                      glyphSize={12}
                      onClick={() => beginRename(item)}
                    >
                      <Pencil />
                    </Icon>
                    <Icon
                      interactive
                      label={`删除 ${item.title}`}
                      size={22}
                      glyphSize={12}
                      onClick={() => onDelete?.(item.id)}
                    >
                      <Trash2 />
                    </Icon>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {footerAction === undefined ? null : (
        <div className={styles.footer}>
          <button type="button" className={styles.footerButton} onClick={footerAction.onSelect}>
            <span>{footerAction.label}</span>
            {footerAction.meta === undefined ? null : (
              <span className={styles.footerMeta}>{footerAction.meta}</span>
            )}
            <ChevronRight size={12} aria-hidden="true" />
          </button>
        </div>
      )}
    </nav>
  )
}
