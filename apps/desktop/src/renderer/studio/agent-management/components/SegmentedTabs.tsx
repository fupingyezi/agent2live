import React, { useRef } from 'react'
import styles from './management.module.scss'

export interface SegmentedTabItem {
  id: string
  label: string
}

export interface SegmentedTabsProps {
  items: SegmentedTabItem[]
  value: string
  label: string
  onChange(id: string): void
  compact?: boolean
}

/** 分段切换：胶囊容器 + 白底选中项，方向键与 Home/End 移动焦点；compact 用于弹窗内的小尺寸。 */
export const SegmentedTabs: React.FC<SegmentedTabsProps> = ({
  items,
  value,
  label,
  onChange,
  compact = false
}) => {
  const refs = useRef<Array<HTMLButtonElement | null>>([])

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const index = refs.current.indexOf(event.target as HTMLButtonElement)
    if (index < 0) return
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length
    onChange(items[next]!.id)
    refs.current[next]?.focus()
  }

  const container = compact ? `${styles.segmented} ${styles.segmentedCompact}` : styles.segmented

  return (
    <div className={container} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {items.map((item, index) => (
        <button
          key={item.id}
          ref={(node) => {
            refs.current[index] = node
          }}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          tabIndex={value === item.id ? 0 : -1}
          className={styles.segmentItem!}
          onClick={() => onChange(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}
