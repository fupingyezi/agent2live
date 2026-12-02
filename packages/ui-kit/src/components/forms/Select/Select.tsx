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
}

export interface SelectGroup {
  label?: string
  options: SelectOption[]
}

export interface SelectProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'value' | 'defaultValue' | 'children' | 'onChange' | 'role'
  > {
  value?: string
  defaultValue?: string
  invalid?: boolean
  placement?: 'top' | 'bottom' | 'auto'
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
      }
      const label = optionText(props.children)
      const current = groups.at(-1)
      const option: SelectOption = {
        value: String(props.value ?? label),
        label,
        ...(props.disabled === undefined ? {} : { disabled: props.disabled }),
        ...(props['data-reason'] === undefined && props.title === undefined
          ? {}
          : { reason: props['data-reason'] ?? props.title })
      }
      if (current === undefined) groups.push({ options: [option] })
      else if (current.label === undefined) current.options.push(option)
      else groups.push({ options: [option] })
    }
  })
  return groups
}

export const Select = forwardRef<HTMLButtonElement, SelectProps>(function Select(
  {
    value,
    defaultValue,
    invalid = false,
    placement = 'auto',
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

  const select = (next: string): void => {
    if (value === undefined) setInnerValue(next)
    onValueChange?.(next)
    setOpen(false)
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
      setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeEscape)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!presence.rendered) return undefined
    const anchor = anchorRef.current
    const menu = menuRef.current
    if (!anchor || !menu) return undefined

    const updatePosition = (): void => {
      const anchorRect = anchor.getBoundingClientRect()
      const edge = 8
      const gap = 4
      const viewportWidth = document.documentElement.clientWidth
      const viewportHeight = document.documentElement.clientHeight
      const menuWidth = Math.max(0, Math.min(anchorRect.width, viewportWidth - edge * 2))
      menu.style.width = `${String(menuWidth)}px`

      const naturalHeight = menu.scrollHeight
      const availableBelow = Math.max(0, viewportHeight - anchorRect.bottom - gap - edge)
      const availableAbove = Math.max(0, anchorRect.top - gap - edge)
      const nextPlacement =
        placement === 'top' ||
        (placement === 'auto' && availableBelow < naturalHeight && availableAbove > availableBelow)
          ? 'top'
          : 'bottom'
      const available = nextPlacement === 'top' ? availableAbove : availableBelow
      const menuHeight = Math.min(naturalHeight, 280, available)
      const left = Math.max(edge, Math.min(anchorRect.left, viewportWidth - menuWidth - edge))
      const top =
        nextPlacement === 'top'
          ? Math.max(edge, anchorRect.top - gap - menuHeight)
          : Math.min(viewportHeight - edge - menuHeight, anchorRect.bottom + gap)

      setResolvedPlacement(nextPlacement)
      menu.style.left = `${String(left)}px`
      menu.style.top = `${String(top)}px`
      menu.style.maxHeight = `${String(Math.min(280, available))}px`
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
  }, [placement, presence.rendered])

  const menu =
    presence.rendered && typeof document !== 'undefined' ? (
      <div
        ref={menuRef}
        id={menuId}
        {...({ popover: 'manual' } as { popover: 'manual' })}
        role="listbox"
        aria-label={rest['aria-label']}
        aria-hidden={presence.phase === 'exit' ? 'true' : undefined}
        className={styles.menu}
        data-placement={resolvedPlacement}
        data-state={presence.phase}
        onAnimationEnd={() => {
          if (presence.phase === 'exit') presence.completeTransition()
        }}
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
                  className={styles.option}
                  data-value={option.value}
                  data-state={active ? 'selected' : option.disabled ? 'disabled' : 'default'}
                  onClick={() => select(option.value)}
                >
                  <span className={styles.check} aria-hidden="true">
                    {active ? <Check size={14} /> : null}
                  </span>
                  <span className={styles.optionCopy}>
                    <span>{option.label}</span>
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
    ) : null
  const portalContainer =
    anchorRef.current?.closest('dialog') ?? (typeof document === 'undefined' ? null : document.body)

  return (
    <span ref={anchorRef} className={styles.anchor}>
      <button
        {...rest}
        ref={ref}
        type="button"
        role="combobox"
        aria-label={rest['aria-label']}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={presence.rendered ? menuId : undefined}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        className={cx(styles.trigger, invalid && styles.invalid, className)}
        data-state={open ? 'open' : disabled ? 'disabled' : 'default'}
        data-value={currentValue}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          if (event.defaultPrevented) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            setOpen(true)
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
          }
        }}
      >
        <span className={styles.value}>{selected?.label ?? '请选择'}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {menu !== null && portalContainer !== null ? renderPortalInto(menu, portalContainer) : null}
    </span>
  )
})
