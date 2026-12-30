import React, { useEffect, useId, useRef } from 'react'
import { X } from 'lucide-react'
import { focusFirst } from '../../../internal/focus'
import { usePresence } from '../../../internal/presence'
import { cx } from '../../../internal/polymorphic'
import { renderPortal } from '../../../internal/portal'
import styles from './Modal.module.scss'
import { Icon } from '../../foundation/Icon'

export interface ModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: React.ReactNode
  description?: React.ReactNode
  children?: React.ReactNode
  footer?: React.ReactNode
  busy?: boolean
  closeLabel?: string
  showClose?: boolean
  className?: string
  bodyClassName?: string
}

function closeDialog(dialog: HTMLDialogElement | null): void {
  if (!dialog) return
  if (typeof dialog.close === 'function' && dialog.open) dialog.close()
  else dialog.removeAttribute('open')
}

export const Modal: React.FC<ModalProps> = ({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  busy = false,
  closeLabel = '关闭',
  showClose = true,
  className,
  bodyClassName
}) => {
  const titleId = useId()
  const descriptionId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const restoreRef = useRef<HTMLElement | null>(null)
  const onOpenChangeRef = useRef(onOpenChange)
  const busyRef = useRef(busy)
  const presence = usePresence(open)
  onOpenChangeRef.current = onOpenChange
  busyRef.current = busy

  useEffect(() => {
    if (!open || !presence.rendered) return
    const dialog = dialogRef.current
    if (!dialog) return
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal()
    } else {
      dialog.setAttribute('open', '')
    }
    focusFirst(dialog)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // 原生 select 的 picker 也在 top layer；Esc 应先关闭 picker，而不是整个弹窗。
      try {
        if (document.querySelector('select:open')) return
      } catch {
        // jsdom 等环境可能不支持 :open 选择器。
      }
      event.preventDefault()
      if (!busyRef.current) onOpenChangeRef.current(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, presence.rendered])

  if (!presence.rendered) return null

  return renderPortal(
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      aria-hidden={presence.phase === 'exit' ? 'true' : undefined}
      className={cx(styles.modal, className)}
      data-state={busy ? 'busy' : presence.phase}
      style={presence.phase === 'exit' ? { pointerEvents: 'none' } : undefined}
      onAnimationEnd={(event) => {
        if (event.target !== event.currentTarget || presence.phase !== 'exit') return
        closeDialog(dialogRef.current)
        presence.completeTransition()
        restoreRef.current?.focus()
      }}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onOpenChange(false)
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onOpenChange(false)
      }}
    >
      <header className={styles.modalHeader}>
        <div>
          <h2 id={titleId} className={styles.modalTitle}>
            {title}
          </h2>
          {description ? (
            <p id={descriptionId} className={styles.modalDescription}>
              {description}
            </p>
          ) : null}
        </div>
        {showClose ? (
          <Icon interactive label={closeLabel} onClick={() => onOpenChange(false)} disabled={busy}>
            <X size={16} aria-hidden="true" />
          </Icon>
        ) : null}
      </header>
      {children ? <div className={cx(styles.modalBody, bodyClassName)}>{children}</div> : null}
      {footer ? <footer className={styles.modalFooter}>{footer}</footer> : null}
    </dialog>
  )
}
