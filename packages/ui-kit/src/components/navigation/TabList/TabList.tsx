import React, { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './TabList.module.scss'

export interface TabItem {
  id: string
  label: React.ReactNode
  content?: React.ReactNode
  disabled?: boolean
  testId?: string
}

export interface TabListProps {
  items: TabItem[]
  label: string
  value: string
  onValueChange(value: string): void
  idPrefix?: string
  className?: string
  variant?: 'underline' | 'segmented'
  size?: 'md' | 'sm'
}

interface TabIndicatorGeometry {
  left: number
  width: number
}

export const TabList: React.FC<TabListProps> = ({
  items,
  label,
  value,
  onValueChange,
  idPrefix,
  className,
  variant = 'underline',
  size = 'md'
}) => {
  const generatedId = useId()
  const resolvedIdPrefix = idPrefix ?? generatedId
  const tabListRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const [indicator, setIndicator] = useState<TabIndicatorGeometry>({ left: 0, width: 0 })

  const updateIndicator = useCallback(() => {
    const list = tabListRef.current
    const tab = tabRefs.current.get(value)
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
  }, [items, value])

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

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const enabled = items.filter((item) => !item.disabled)
    if (enabled.length === 0) return
    const index = enabled.findIndex((item) => item.id === value)
    if (index < 0 && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return
    const next =
      event.key === 'Home'
        ? enabled[0]!
        : event.key === 'End'
          ? enabled[enabled.length - 1]!
          : enabled[(index + (event.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length]!
    onValueChange(next.id)
    document.getElementById(`${resolvedIdPrefix}-tab-${next.id}`)?.focus()
  }

  return (
    <div
      ref={tabListRef}
      role="tablist"
      aria-label={label}
      data-variant={variant}
      data-size={variant === 'segmented' ? size : undefined}
      className={cx(
        styles.tabList,
        variant === 'segmented' ? styles.segmented : styles.underline,
        variant === 'segmented' && size === 'sm' && styles.small,
        className
      )}
      style={
        {
          '--tab-indicator-left': `${String(indicator.left)}px`,
          '--tab-indicator-width': `${String(indicator.width)}px`
        } as React.CSSProperties
      }
      onKeyDown={onKeyDown}
    >
      {items.map((item) => {
        const selected = item.id === value
        return (
          <button
            key={item.id}
            id={`${resolvedIdPrefix}-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            data-testid={item.testId}
            className={styles.tab}
            data-state={selected ? 'active' : 'default'}
            ref={(element) => {
              if (element) tabRefs.current.set(item.id, element)
              else tabRefs.current.delete(item.id)
            }}
            onClick={() => onValueChange(item.id)}
          >
            {item.label}
          </button>
        )
      })}
    </div>
  )
}
