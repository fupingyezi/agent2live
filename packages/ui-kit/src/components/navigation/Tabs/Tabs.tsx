import React, { useId, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import { TabList, type TabItem } from '../TabList'
import styles from './Tabs.module.scss'

export interface TabsProps {
  items: TabItem[]
  label: string
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  className?: string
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
  const first = items.find((item) => !item.disabled)?.id ?? ''
  const [innerValue, setInnerValue] = useState(defaultValue ?? first)
  const active = value === undefined ? innerValue : value
  const activeItem = items.find((item) => item.id === active)

  const select = (next: string): void => {
    if (value === undefined) setInnerValue(next)
    onValueChange?.(next)
  }

  return (
    <div className={cx(styles.tabs, className)}>
      <TabList idPrefix={baseId} items={items} label={label} value={active} onValueChange={select} />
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
