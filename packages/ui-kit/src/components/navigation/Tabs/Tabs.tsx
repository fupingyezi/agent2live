import React, { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Tabs.module.scss'

export interface TabItem {
  id: string
  label: React.ReactNode
  content?: React.ReactNode
  disabled?: boolean
}

export interface TabsProps {
  items: TabItem[]
  label: string
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  className?: string
}

interface TabIndicatorGeometry {
  left: number
  width: number
}

export const Tabs: React.FC<TabsProps> = ({
  items,
  label,
  value,
  defaultValue,
  onValueChange,
  className
}) => {
  const baseId = useId()
  const tabListRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const first = items.find((item) => !item.disabled)?.id ?? ''
  const [innerValue, setInnerValue] = useState(defaultValue ?? first)
  const [indicator, setIndicator] = useState<TabIndicatorGeometry>({ left: 0, width: 0 })
  const active = value === undefined ? innerValue : value
  const activeItem = items.find((item) => item.id === active)

  const updateIndicator = useCallback(() => {
    const list = tabListRef.current
    const tab = tabRefs.current.get(active)
    if (!list || !tab) {
      setIndicator((current) => (current.left === 0 && current.width === 0 ? current : { left: 0, width: 0 }))
      return
    }
    const listRect = list.getBoundingClientRect()
    const tabRect = tab.getBoundingClientRect()
    const next = {
      left: tabRect.left - listRect.left,
      width: tabRect.width
    }
    setIndicator((current) => (current.left === next.left && current.width === next.width ? current : next))
  }, [active, items])

  useLayoutEffect(() => {
    updateIndicator()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(updateIndicator) : undefined
    if (observer && tabListRef.current) observer.observe(tabListRef.current)
    for (const tab of tabRefs.current.values()) observer?.observe(tab)
    window.addEventListener('resize', updateIndicator)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateIndicator)
    }
  }, [updateIndicator])

  const select = (next: string): void => {
    if (value === undefined) setInnerValue(next)
    onValueChange?.(next)
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const enabled = items.filter((item) => !item.disabled)
    const index = enabled.findIndex((item) => item.id === active)
    if (index < 0) return
    const delta = event.key === 'ArrowRight' ? 1 : -1
    const next = enabled[(index + delta + enabled.length) % enabled.length]!
    select(next.id)
    document.getElementById(`${baseId}-tab-${next.id}`)?.focus()
  }

  return (
    <div className={cx(styles.tabs, className)}>
      <div
        ref={tabListRef}
        role="tablist"
        aria-label={label}
        className={styles.tabList}
        style={
          {
            '--tab-indicator-left': `${String(indicator.left)}px`,
            '--tab-indicator-width': `${String(indicator.width)}px`
          } as React.CSSProperties
        }
        onKeyDown={onKeyDown}
      >
        {items.map((item) => {
          const selected = item.id === active
          return (
            <button
              key={item.id}
              id={`${baseId}-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              disabled={item.disabled}
              className={styles.tab}
              data-state={selected ? 'active' : 'default'}
              ref={(element) => {
                if (element) tabRefs.current.set(item.id, element)
                else tabRefs.current.delete(item.id)
              }}
              onClick={() => select(item.id)}
            >
              {item.label}
            </button>
          )
        })}
      </div>
      {activeItem ? (
        <div
          role="tabpanel"
          id={`${baseId}-panel-${activeItem.id}`}
          aria-labelledby={`${baseId}-tab-${activeItem.id}`}
          className={styles.tabPanel}
        >
          {activeItem.content}
        </div>
      ) : null}
    </div>
  )
}
