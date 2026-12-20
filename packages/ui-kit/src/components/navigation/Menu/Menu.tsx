import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import { renderPortal } from '../../../internal/portal'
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

export interface MenuPosition {
  x: number
  y: number
}

export interface MenuProps {
  label: string
  groups: MenuGroup[]
  /** 触发式菜单的锚点元素；指针定位菜单不需要。 */
  trigger?: React.ReactElement
  /** 视口坐标；提供时菜单固定在指针位置，作为右键菜单使用。 */
  position?: MenuPosition | null
  placement?: 'bottom-start' | 'bottom-end'
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?(open: boolean): void
  className?: string
}

const POINTER_MARGIN = 8

function clampToViewport(position: MenuPosition, rect: DOMRect | undefined): MenuPosition {
  if (rect === undefined || rect.width === 0 || rect.height === 0) return position
  return {
    x: Math.max(POINTER_MARGIN, Math.min(position.x, window.innerWidth - rect.width - POINTER_MARGIN)),
    y: Math.max(POINTER_MARGIN, Math.min(position.y, window.innerHeight - rect.height - POINTER_MARGIN))
  }
}

interface MenuListProps {
  label: string
  groups: MenuGroup[]
  menuRef: React.Ref<HTMLDivElement>
  onDismiss(): void
}

const MenuList: React.FC<MenuListProps> = ({ label, groups, menuRef, onDismiss }) => (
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
              onDismiss()
            }}
          >
            <span className={styles.itemLabel}>{item.label}</span>
            {item.description ? <span className={styles.description}>{item.description}</span> : null}
          </button>
        ))}
      </div>
    ))}
  </div>
)

/** 指针菜单在视口内的收敛坐标；触发布局还没量出尺寸时先使用原始坐标。 */
function usePointerCoords(
  menuRef: React.RefObject<HTMLDivElement>,
  pointerMode: boolean,
  position: MenuPosition | null | undefined
): MenuPosition | null {
  const [coords, setCoords] = useState<MenuPosition | null>(position ?? null)
  useLayoutEffect(() => {
    if (!pointerMode || position === null || position === undefined) return
    setCoords(clampToViewport(position, menuRef.current?.getBoundingClientRect()))
  }, [menuRef, pointerMode, position])
  return coords
}

/** 打开时聚焦首个可用菜单项；指针菜单还负责外部点击、Esc 关闭与焦点还原。 */
function useMenuFocus(
  menuRef: React.RefObject<HTMLDivElement>,
  open: boolean,
  pointerMode: boolean,
  onDismiss: () => void
): void {
  const restoreRef = useRef<HTMLElement | null>(null)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  useEffect(() => {
    if (!open) return undefined
    restoreRef.current =
      pointerMode && document.activeElement instanceof HTMLElement ? document.activeElement : null
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    if (!pointerMode) return undefined
    const onPointerDown = (event: PointerEvent): void => {
      if (menuRef.current?.contains(event.target as Node)) return
      onDismissRef.current()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onDismissRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      if (restoreRef.current?.isConnected) restoreRef.current.focus()
      restoreRef.current = null
    }
  }, [menuRef, open, pointerMode])
}

export const Menu: React.FC<MenuProps> = ({
  trigger,
  label,
  groups,
  position,
  placement = 'bottom-start',
  open,
  defaultOpen = false,
  onOpenChange,
  className
}) => {
  const [innerOpen, setInnerOpen] = useState(defaultOpen)
  const pointerMode = position !== undefined
  const current = pointerMode ? position !== null : (open ?? innerOpen)
  const menuRef = useRef<HTMLDivElement>(null)
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const coords = usePointerCoords(menuRef, pointerMode, position)

  const changeOpen = (next: boolean): void => {
    if (!pointerMode && open === undefined) setInnerOpen(next)
    onOpenChangeRef.current?.(next)
  }

  const dismiss = (): void => changeOpen(false)

  useMenuFocus(menuRef, current, pointerMode, dismiss)

  if (pointerMode) {
    if (position === null) return null
    const point = coords ?? position
    return renderPortal(
      <div className={cx(styles.pointerMenu, className)} style={{ left: point.x, top: point.y }}>
        <MenuList label={label} groups={groups} menuRef={menuRef} onDismiss={dismiss} />
      </div>
    )
  }

  if (trigger === undefined) return null

  return (
    <Popover
      trigger={trigger}
      label={label}
      placement={placement}
      open={current}
      onOpenChange={changeOpen}
      {...(className === undefined ? {} : { className })}
    >
      <MenuList label={label} groups={groups} menuRef={menuRef} onDismiss={dismiss} />
    </Popover>
  )
}
