import React, { useEffect, useRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import { Popover } from '../../overlays/Popover'
import styles from './Menu.module.scss'

export interface MenuItem {
  id: string
  label: React.ReactNode
  description?: React.ReactNode
  tone?: 'default' | 'danger'
  disabled?: boolean
  onSelect(): void
}

export interface MenuGroup {
  id: string
  label?: React.ReactNode
  items: MenuItem[]
}

export interface MenuProps {
  trigger: React.ReactElement
  label: string
  groups: MenuGroup[]
  placement?: 'bottom-start' | 'bottom-end'
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?(open: boolean): void
  className?: string
}

export const Menu: React.FC<MenuProps> = ({
  trigger,
  label,
  groups,
  placement = 'bottom-start',
  open,
  defaultOpen = false,
  onOpenChange,
  className
}) => {
  const [innerOpen, setInnerOpen] = useState(defaultOpen)
  const current = open ?? innerOpen
  const menuRef = useRef<HTMLDivElement>(null)

  const changeOpen = (next: boolean): void => {
    if (open === undefined) setInnerOpen(next)
    onOpenChange?.(next)
  }

  useEffect(() => {
    if (!current) return
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
    first?.focus()
  }, [current])

  return (
    <Popover
      trigger={trigger}
      label={label}
      placement={placement}
      open={current}
      onOpenChange={changeOpen}
      {...(className === undefined ? {} : { className })}
    >
      <div
        ref={menuRef}
        className={styles.menu}
        role="menu"
        aria-label={label}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
          )
          const index = items.indexOf(document.activeElement as HTMLButtonElement)
          const delta = event.key === 'ArrowDown' ? 1 : -1
          items[(index + delta + items.length) % items.length]?.focus()
        }}
      >
        {groups.map((group) => (
          <div key={group.id} className={styles.group} role="group">
            {group.label ? <span className={styles.groupLabel}>{group.label}</span> : null}
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                data-tone={item.tone ?? 'default'}
                className={cx(styles.item, item.tone === 'danger' && styles.danger)}
                onClick={() => {
                  item.onSelect()
                  changeOpen(false)
                }}
              >
                <span className={styles.itemLabel}>{item.label}</span>
                {item.description ? <span className={styles.description}>{item.description}</span> : null}
              </button>
            ))}
          </div>
        ))}
      </div>
    </Popover>
  )
}
