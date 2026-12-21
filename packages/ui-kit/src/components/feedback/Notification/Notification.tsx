import React from 'react'
import { CircleCheck, CircleX, Info, TriangleAlert, type LucideIcon } from 'lucide-react'
import { Button } from '../../actions/Button'
import { renderPortal } from '../../../internal/portal'
import { cx } from '../../../internal/polymorphic'
import styles from './Notification.module.scss'

export type NotificationTone = 'info' | 'success' | 'warning' | 'danger'

export interface NotificationAction {
  label: string
  onClick(): void
}

export interface NotificationInput {
  tone?: NotificationTone
  title: string
  message?: string
  durationMs?: number
  action?: NotificationAction
}

interface NotificationRecord extends NotificationInput {
  id: string
  tone: NotificationTone
  closing: boolean
}

export interface NotificationContextValue {
  notify(input: NotificationInput): string
  dismiss(id: string): void
}

export interface NotificationProviderProps {
  children: React.ReactNode
}

const NotificationContext = React.createContext<NotificationContextValue | null>(null)

const TONE_ICONS: Record<NotificationTone, LucideIcon> = {
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  danger: CircleX
}

const NOTIFICATION_EXIT_MS = 180

function notificationDuration(notification: NotificationRecord): number {
  if (notification.durationMs !== undefined) return notification.durationMs
  if (notification.action !== undefined) return 8_000
  return notification.tone === 'danger' || notification.tone === 'warning' ? 3_200 : 2_200
}

interface NotificationActionButtonProps {
  notification: NotificationRecord
  onDismiss(id: string): void
}

/** 通知内的可选动作按钮；点击后执行动作并收起当前通知。 */
const NotificationActionButton: React.FC<NotificationActionButtonProps> = ({ notification, onDismiss }) => {
  const action = notification.action
  if (action === undefined) return null
  return (
    <Button
      className={styles.action}
      size="sm"
      variant="quiet"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => {
        action.onClick()
        onDismiss(notification.id)
      }}
    >
      {action.label}
    </Button>
  )
}

/** 悬停或聚焦时暂停计时；关闭中的通知不再重复触发。 */
function useAutoDismiss(
  notification: NotificationRecord,
  paused: boolean,
  onDismiss: (id: string) => void
): void {
  React.useEffect(() => {
    if (notification.closing || paused) return
    const timer = window.setTimeout(() => onDismiss(notification.id), notificationDuration(notification))
    return () => window.clearTimeout(timer)
  }, [notification, onDismiss, paused])
}

const NotificationItem: React.FC<{
  notification: NotificationRecord
  onDismiss(id: string): void
}> = ({ notification, onDismiss }) => {
  const [paused, setPaused] = React.useState(false)
  const [dragging, setDragging] = React.useState(false)
  const [dragY, setDragY] = React.useState(0)
  const [dismissedByGesture, setDismissedByGesture] = React.useState(false)
  const dragStartYRef = React.useRef<number | null>(null)
  const dragYRef = React.useRef(0)
  const pointerIdRef = React.useRef<number | null>(null)
  const Icon = TONE_ICONS[notification.tone]

  useAutoDismiss(notification, paused, onDismiss)

  const finishDrag = (event: React.PointerEvent<HTMLElement>): void => {
    if (pointerIdRef.current !== event.pointerId || dragStartYRef.current === null) return
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    pointerIdRef.current = null
    dragStartYRef.current = null
    setDragging(false)
    setPaused(false)
    if (dragYRef.current <= -28) {
      setDismissedByGesture(true)
      onDismiss(notification.id)
      return
    }
    dragYRef.current = 0
    setDragY(0)
  }

  const translateY = dismissedByGesture ? -80 : dragY

  return (
    <div className={cx(styles.itemShell, notification.closing && styles.closing)}>
      <article
        className={styles.notification}
        style={{
          opacity: dismissedByGesture ? 0 : Math.max(0.3, 1 - Math.max(0, -dragY) / 64),
          translate: `0 ${String(translateY)}px`,
          transition: dragging
            ? 'none'
            : 'translate var(--a2l-motion-fast) var(--a2l-ease-standard), opacity var(--a2l-motion-fast) var(--a2l-ease-standard)'
        }}
        data-state={notification.tone}
        data-notification-id={notification.id}
        data-dragging={dragging ? 'true' : 'false'}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          pointerIdRef.current = event.pointerId
          dragStartYRef.current = event.clientY
          dragYRef.current = 0
          setDragging(true)
          setPaused(true)
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (pointerIdRef.current !== event.pointerId || dragStartYRef.current === null) return
          const next = Math.max(-72, Math.min(0, event.clientY - dragStartYRef.current))
          dragYRef.current = next
          setDragY(next)
        }}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onPointerEnter={() => setPaused(true)}
        onPointerLeave={() => {
          if (!dragging) setPaused(false)
        }}
        onFocus={() => setPaused(true)}
        onBlur={() => {
          if (!dragging) setPaused(false)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' || event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault()
            onDismiss(notification.id)
          }
        }}
      >
        <span className={styles.icon} aria-hidden="true">
          <Icon size={16} aria-hidden={true} />
        </span>
        <span
          className={styles.copy}
          role={notification.tone === 'danger' ? 'alert' : 'status'}
          aria-atomic="true"
        >
          <strong className={styles.title}>{notification.title}</strong>
          {notification.message ? (
            <>
              <span className={styles.separator} aria-hidden="true">
                ·
              </span>
              <span className={styles.message}>{notification.message}</span>
            </>
          ) : null}
        </span>
        <NotificationActionButton notification={notification} onDismiss={onDismiss} />
      </article>
    </div>
  )
}

const NotificationViewport: React.FC<{
  notifications: readonly NotificationRecord[]
  onDismiss(id: string): void
}> = ({ notifications, onDismiss }) => {
  const viewportRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const viewport = viewportRef.current
    if (viewport === null || typeof viewport.showPopover !== 'function') return
    try {
      if (!viewport.matches(':popover-open')) viewport.showPopover()
    } catch {
      // 部分嵌入环境暴露了方法但不支持顶层显示，固定定位仍是可用的降级路径。
    }
  }, [])

  return renderPortal(
    <div
      ref={viewportRef}
      {...({ popover: 'manual' } as Record<string, unknown>)}
      className={styles.viewport}
      role="region"
      aria-label="通知"
    >
      <div className={styles.stack}>
        {notifications.map((notification) => (
          <NotificationItem key={notification.id} notification={notification} onDismiss={onDismiss} />
        ))}
      </div>
    </div>
  )
}

export const NotificationProvider: React.FC<NotificationProviderProps> = ({ children }) => {
  const [notifications, setNotifications] = React.useState<NotificationRecord[]>([])
  const notificationsRef = React.useRef<NotificationRecord[]>([])
  const sequence = React.useRef(0)
  const returnFocusRef = React.useRef<HTMLElement | null>(null)
  const closingIds = React.useRef(new Set<string>())
  const removalTimers = React.useRef(new Map<string, number>())

  const dismiss = React.useCallback((id: string): void => {
    const current = notificationsRef.current
    const index = current.findIndex((notification) => notification.id === id)
    if (index < 0 || closingIds.current.has(id)) return
    closingIds.current.add(id)
    const closing = current.map((notification) =>
      notification.id === id ? { ...notification, closing: true } : notification
    )
    notificationsRef.current = closing
    setNotifications(closing)

    const active = document.activeElement
    const hadFocus =
      active instanceof HTMLElement && active.closest(`[data-notification-id="${id}"]`) !== null
    const removalTimer = window.setTimeout(() => {
      const without = notificationsRef.current.filter((notification) => notification.id !== id)
      notificationsRef.current = without
      closingIds.current.delete(id)
      removalTimers.current.delete(id)
      setNotifications(without)

      if (!hadFocus) return
      window.requestAnimationFrame(() => {
        const adjacent = without[index] ?? without[index - 1]
        const nextToast =
          adjacent === undefined
            ? null
            : document.querySelector<HTMLElement>(`[data-notification-id="${adjacent.id}"]`)
        const fallback = returnFocusRef.current
        if (nextToast?.isConnected) nextToast.focus()
        else if (fallback?.isConnected) fallback.focus()
      })
    }, NOTIFICATION_EXIT_MS)
    removalTimers.current.set(id, removalTimer)
  }, [])

  React.useEffect(() => {
    return () => {
      for (const timer of removalTimers.current.values()) window.clearTimeout(timer)
    }
  }, [])

  const notify = React.useCallback((input: NotificationInput): string => {
    if (notificationsRef.current.length === 0 && document.activeElement instanceof HTMLElement) {
      returnFocusRef.current = document.activeElement
    }
    sequence.current += 1
    const id = `notification-${String(sequence.current)}`
    const next = [
      ...notificationsRef.current,
      { ...input, id, tone: input.tone ?? 'info', closing: false }
    ] satisfies NotificationRecord[]
    notificationsRef.current = next
    setNotifications(next)
    return id
  }, [])

  const value = React.useMemo<NotificationContextValue>(() => ({ notify, dismiss }), [dismiss, notify])

  return (
    <NotificationContext.Provider value={value}>
      {children}
      {notifications.length > 0 ? (
        <NotificationViewport notifications={notifications} onDismiss={dismiss} />
      ) : null}
    </NotificationContext.Provider>
  )
}

export function useNotification(): NotificationContextValue {
  const value = React.useContext(NotificationContext)
  if (value === null) throw new Error('useNotification must be used within NotificationProvider')
  return value
}
