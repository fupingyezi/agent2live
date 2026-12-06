import React, { forwardRef, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { usePresence } from '../../../internal/presence'
import { cx } from '../../../internal/polymorphic'
import { renderPortalInto } from '../../../internal/portal'
import styles from './Select.module.scss'

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
  reason?: string
  badge?: string
  badgeTone?: 'accent' | 'muted'
}

export interface SelectGroup {
  label?: string
  options: SelectOption[]
}

export type SelectSize = 'default' | 'sm'

export type SelectTone = 'default' | 'accent'

export type SelectMenuWidth = 'anchor' | 'content'

export interface SelectProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'value' | 'defaultValue' | 'children' | 'onChange' | 'role'
  > {
  value?: string
  defaultValue?: string
  invalid?: boolean
  size?: SelectSize
  tone?: SelectTone
  placement?: 'top' | 'bottom' | 'auto'
  menuWidth?: SelectMenuWidth
  menuHeader?: React.ReactNode
  menuFooter?: React.ReactNode
  menuMaxHeight?: number
  menuAnchorRef?: React.RefObject<HTMLElement>
  returnFocusRef?: React.RefObject<HTMLElement>
  onValueChange?(value: string): void
  children?: React.ReactNode
}

function optionText(value: React.ReactNode): string {
  return React.Children.toArray(value).join('')
}

function collectGroups(children: React.ReactNode): SelectGroup[] {
  const groups: SelectGroup[] = []
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return
    if (child.type === 'optgroup') {
      const props = child.props as {
        label?: React.ReactNode
        children?: React.ReactNode
      }
      groups.push({
        ...(props.label === undefined ? {} : { label: optionText(props.label) }),
        options: collectGroups(props.children).flatMap((group) => group.options)
      })
      return
    }
    if (child.type === 'option') {
      const props = child.props as {
        value?: string | number
        children?: React.ReactNode
        disabled?: boolean
        title?: string
        'data-reason'?: string
        'data-badge'?: string
        'data-badge-tone'?: 'accent' | 'muted'
      }
      const label = optionText(props.children)
      const current = groups.at(-1)
      const option: SelectOption = {
        value: String(props.value ?? label),
        label,
        ...(props.disabled === undefined ? {} : { disabled: props.disabled }),
        ...(props['data-reason'] === undefined && props.title === undefined
          ? {}
          : { reason: props['data-reason'] ?? props.title }),
        ...(props['data-badge'] === undefined ? {} : { badge: props['data-badge'] }),
        ...(props['data-badge-tone'] === undefined ? {} : { badgeTone: props['data-badge-tone'] })
      }
      if (current === undefined) groups.push({ options: [option] })
      else if (current.label === undefined) current.options.push(option)
      else groups.push({ options: [option] })
    }
  })
  return groups
}

function assignRef<T>(ref: React.ForwardedRef<T>, value: T | null): void {
  if (typeof ref === 'function') ref(value)
  else if (ref !== null) (ref as React.MutableRefObject<T | null>).current = value
}

export const Select = forwardRef<HTMLButtonElement, SelectProps>(function Select(
  {
    value,
    defaultValue,
    invalid = false,
    size = 'default',
    tone = 'default',
    placement = 'auto',
    menuWidth = 'anchor',
    menuHeader,
    menuFooter,
    menuMaxHeight = 280,
    menuAnchorRef,
    returnFocusRef,
    onValueChange,
    children,
    className,
    disabled,
    onKeyDown,
    ...rest
  },
  ref
) {
  const menuId = useId()
  const anchorRef = useRef<HTMLSpanElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const enterOnOpenRef = useRef<'first' | 'last' | null>(null)
  const [innerValue, setInnerValue] = useState(defaultValue ?? '')
  const [open, setOpen] = useState(false)
  const [resolvedPlacement, setResolvedPlacement] = useState<'top' | 'bottom'>(
    placement === 'top' ? 'top' : 'bottom'
  )
  const currentValue = value ?? innerValue
  const groups = collectGroups(children)
  const options = groups.flatMap((group) => group.options)
  const selected = options.find((option) => option.value === currentValue)
  const presence = usePresence(open)

  const enabledOptions = (): HTMLButtonElement[] =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? [])

  const restoreTriggerFocus = (): void => {
    triggerRef.current?.focus()
  }

  const close = (restoreFocus: boolean): void => {
    setOpen(false)
    if (restoreFocus) restoreTriggerFocus()
  }

  const select = (next: string): void => {
    if (value === undefined) setInnerValue(next)
    onValueChange?.(next)
    setOpen(false)
    ;(returnFocusRef?.current ?? triggerRef.current)?.focus()
  }

  useEffect(() => {
    if (!open) return undefined
    const closeOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const closeEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      close(true)
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeEscape)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open || !presence.rendered || enterOnOpenRef.current === null) return
    const options = enabledOptions()
    const target = enterOnOpenRef.current === 'last' ? options.at(-1) : options[0]
    enterOnOpenRef.current = null
    target?.focus()
  }, [open, presence.rendered])

  useLayoutEffect(() => {
    if (!presence.rendered) return undefined
    const anchor = menuAnchorRef?.current ?? anchorRef.current
    const menu = menuRef.current
    if (!anchor || !menu) return undefined

    const updatePosition = (): void => {
      const anchorRect = anchor.getBoundingClientRect()
      const edge = 8
      const gap = 4
      const viewportWidth = document.documentElement.clientWidth
      const viewportHeight = document.documentElement.clientHeight
      const availableWidth = Math.max(0, viewportWidth - edge * 2)
      if (menuWidth === 'content') menu.style.width = 'max-content'
      const preferredWidth = menuWidth === 'content' ? menu.scrollWidth + edge : anchorRect.width
      const resolvedWidth = Math.max(0, Math.min(preferredWidth, availableWidth))
      menu.style.width = `${String(resolvedWidth)}px`

      const naturalHeight = menu.scrollHeight
      const availableBelow = Math.max(0, viewportHeight - anchorRect.bottom - gap - edge)
      const availableAbove = Math.max(0, anchorRect.top - gap - edge)
      const nextPlacement =
        placement === 'top' ||
        (placement === 'auto' && availableBelow < naturalHeight && availableAbove > availableBelow)
          ? 'top'
          : 'bottom'
      const available = nextPlacement === 'top' ? availableAbove : availableBelow
      const menuHeight = Math.min(naturalHeight, menuMaxHeight, available)
      const left = Math.max(edge, Math.min(anchorRect.left, viewportWidth - resolvedWidth - edge))
      const top =
        nextPlacement === 'top'
          ? Math.max(edge, anchorRect.top - gap - menuHeight)
          : Math.min(viewportHeight - edge - menuHeight, anchorRect.bottom + gap)

      setResolvedPlacement(nextPlacement)
      menu.style.left = `${String(left)}px`
      menu.style.top = `${String(top)}px`
      menu.style.maxHeight = `${String(Math.min(menuMaxHeight, available))}px`
    }

    try {
      menu.showPopover?.()
    } catch {
      // The portal remains usable when a platform has no Popover API.
    }
    updatePosition()

    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            updatePosition()
          })
    resizeObserver?.observe(anchor)
    resizeObserver?.observe(menu)
    document.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    window.visualViewport?.addEventListener('resize', updatePosition)
    window.visualViewport?.addEventListener('scroll', updatePosition)

    return () => {
      resizeObserver?.disconnect()
      document.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
      window.visualViewport?.removeEventListener('resize', updatePosition)
      window.visualViewport?.removeEventListener('scroll', updatePosition)
      try {
        menu.hidePopover?.()
      } catch {
        // Closing an already-hidden popover is harmless.
      }
    }
  }, [menuAnchorRef, menuMaxHeight, menuWidth, placement, presence.rendered])

  const menu =
    presence.rendered && typeof document !== 'undefined' ? (
      <div
        ref={menuRef}
        id={menuId}
        {...({ popover: 'manual' } as { popover: 'manual' })}
        className={styles.menu}
        data-select-menu
        data-size={size}
        data-tone={tone}
        data-menu-width={menuWidth}
        data-max-height={menuMaxHeight}
        data-placement={resolvedPlacement}
        data-state={presence.phase}
        aria-hidden={presence.phase === 'exit' ? 'true' : undefined}
        onAnimationEnd={() => {
          if (presence.phase === 'exit') presence.completeTransition()
        }}
      >
        {menuHeader === undefined ? null : <div className={styles.menuHeader}>{menuHeader}</div>}
        <div
          role="listbox"
          aria-label={rest['aria-label']}
          className={styles.list}
          data-placement={resolvedPlacement}
          data-state={presence.phase}
        >
          {groups.map((group, groupIndex) => (
            <div key={`${group.label ?? 'group'}-${String(groupIndex)}`} className={styles.group}>
              {group.label ? <span className={styles.groupLabel}>{group.label}</span> : null}
              {group.options.map((option) => {
                const active = option.value === currentValue
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    aria-disabled={option.disabled || undefined}
                    disabled={option.disabled}
                    tabIndex={-1}
                    className={styles.option}
                    data-value={option.value}
                    data-state={active ? 'selected' : option.disabled ? 'disabled' : 'default'}
                    onClick={() => select(option.value)}
                  >
                    <span className={styles.check} aria-hidden="true">
                      {active ? <Check size={size === 'sm' ? 12 : 14} /> : null}
                    </span>
                    <span className={styles.optionCopy}>
                      <span className={styles.optionLine}>
                        <span className={styles.optionLabel}>{option.label}</span>
                        {option.badge === undefined ? null : (
                          <span className={styles.badge} data-tone={option.badgeTone ?? 'accent'}>
                            {option.badge}
                          </span>
                        )}
                      </span>
                      {option.disabled && option.reason ? (
                        <span className={styles.reason}>{option.reason}</span>
                      ) : null}
                    </span>
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        {menuFooter === undefined ? null : <div className={styles.menuFooter}>{menuFooter}</div>}
      </div>
    ) : null
  const portalContainer =
    anchorRef.current?.closest('dialog') ?? (typeof document === 'undefined' ? null : document.body)

  return (
    <span ref={anchorRef} className={styles.anchor}>
      <button
        {...rest}
        ref={(element) => {
          triggerRef.current = element
          assignRef(ref, element)
        }}
        type="button"
        role="combobox"
        aria-label={rest['aria-label']}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={presence.rendered ? menuId : undefined}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        className={cx(
          styles.trigger,
          size === 'sm' && styles.small,
          tone === 'accent' && styles.accent,
          invalid && styles.invalid,
          className
        )}
        data-state={open ? 'open' : disabled ? 'disabled' : 'default'}
        data-size={size}
        data-tone={tone}
        data-value={currentValue}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          if (event.defaultPrevented) return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            if (!open) {
              enterOnOpenRef.current = 'first'
              setOpen(true)
            } else {
              enabledOptions()[0]?.focus()
            }
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault()
            if (!open) {
              enterOnOpenRef.current = 'last'
              setOpen(true)
            } else {
              enabledOptions().at(-1)?.focus()
            }
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close(true)
          }
        }}
      >
        <span className={styles.value}>{selected?.label ?? '请选择'}</span>
        <span className={styles.chevron} data-select-chevron data-state={open ? 'open' : 'closed'}>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
      </button>
      {menu !== null && portalContainer !== null
        ? renderPortalInto(
            React.cloneElement(menu, {
              onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
                const options = enabledOptions()
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  close(true)
                  return
                }
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                if (options.length === 0) return
                const current = options.indexOf(document.activeElement as HTMLButtonElement)
                const next =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? options.length - 1
                      : current < 0
                        ? event.key === 'ArrowUp'
                          ? options.length - 1
                          : 0
                        : (current + (event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length
                options[next]?.focus()
              }
            }),
            portalContainer
          )
        : null}
    </span>
  )
})
