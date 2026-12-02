import React, { useEffect, useId, useRef } from 'react'
import { X } from 'lucide-react'
import { focusFirst, trapTab } from '../../../internal/focus'
import { usePresence } from '../../../internal/presence'
import { cx } from '../../../internal/polymorphic'
import { renderPortal } from '../../../internal/portal'
import styles from './Drawer.module.scss'
import { Button } from '../../actions/Button'

export interface DrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
  side?: 'left' | 'right' | 'bottom'
  busy?: boolean
  closeLabel?: string
  modal?: boolean
  className?: string
}

export const Drawer: React.FC<DrawerProps> = ({
  open,
  onOpenChange,
  title,
  children,
  footer,
  side = 'right',
  busy = false,
  closeLabel = '关闭',
  modal = true,
  className
}) => {
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const restoreRef = useRef<HTMLElement | null>(null)
  const presence = usePresence(open)

  useEffect(() => {
    if (!open || !modal) return
    if (restoreRef.current === null) {
      restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
    focusFirst(panelRef.current)
    return undefined
  }, [modal, open, presence.rendered])

  useEffect(() => {
    if (!presence.rendered) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (open && event.key === 'Escape' && !busy) onOpenChange(false)
      if (modal) trapTab(event, panelRef.current)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [busy, modal, onOpenChange, open, presence.rendered])

  if (!presence.rendered) return null

  const panel = (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal={modal}
      aria-labelledby={titleId}
      aria-hidden={presence.phase === 'exit' ? 'true' : undefined}
      className={cx(
        styles.drawer,
        styles[`drawer${side[0]!.toUpperCase()}${side.slice(1)}`],
        !modal ? styles.drawerNonModal : undefined,
        className
      )}
      data-state={busy ? 'busy' : presence.phase}
      style={presence.phase === 'exit' ? { pointerEvents: 'none' } : undefined}
      onAnimationEnd={(event) => {
        if (event.target !== event.currentTarget || presence.phase !== 'exit') return
        presence.completeTransition()
        restoreRef.current?.focus()
      }}
    >
      <header className={styles.dialogHeader}>
        <h2 id={titleId} className={styles.dialogTitle}>
          {title}
        </h2>
        <Button
          iconOnly
          aria-label={closeLabel}
          variant="ghost"
          onClick={() => onOpenChange(false)}
          disabled={busy}
        >
          <X size={16} aria-hidden="true" />
        </Button>
      </header>
      <div className={styles.dialogBody}>{children}</div>
      {footer ? <footer className={styles.dialogFooter}>{footer}</footer> : null}
    </div>
  )

  if (!modal) return renderPortal(panel)

  return renderPortal(
    <div
      className={styles.dialogBackdrop}
      data-state={presence.phase}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onOpenChange(false)
      }}
    >
      {panel}
    </div>
  )
}
