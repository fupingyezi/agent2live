import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Button, NotificationProvider, useNotification } from '../src'

class FakePointerEvent extends MouseEvent {
  readonly pointerId: number

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
  }
}

Object.defineProperty(window, 'PointerEvent', {
  configurable: true,
  value: FakePointerEvent
})

interface NotificationHarnessProps {
  durationMs?: number
}

const NotificationHarness: React.FC<NotificationHarnessProps> = ({ durationMs }) => {
  const { notify } = useNotification()
  return (
    <Button
      onClick={() =>
        notify({
          tone: 'danger',
          title: '角色板生成失败',
          message: '请检查提示词后重试。',
          ...(durationMs === undefined ? {} : { durationMs })
        })
      }
    >
      触发失败
    </Button>
  )
}

describe('notifications', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('dismisses a default error after 3.2 seconds', () => {
    vi.useFakeTimers()
    render(
      <NotificationProvider>
        <NotificationHarness />
      </NotificationProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: '触发失败' }))
    act(() => vi.advanceTimersByTime(3_400))

    expect(screen.queryByRole('region', { name: '通知' })).not.toBeInTheDocument()
  })

  it('automatically dismisses an error without a close control', async () => {
    render(
      <NotificationProvider>
        <NotificationHarness durationMs={20} />
      </NotificationProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: '触发失败' }))
    const region = screen.getByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('角色板生成失败')
    expect(within(region).getByRole('alert')).toHaveTextContent('请检查提示词后重试。')
    expect(within(region).queryByRole('button')).not.toBeInTheDocument()

    await waitFor(() => expect(screen.queryByRole('region', { name: '通知' })).not.toBeInTheDocument())
  })

  it('shows one notification after the operation completes', async () => {
    render(
      <NotificationProvider>
        <NotificationHarness durationMs={10_000} />
      </NotificationProvider>
    )
    const trigger = screen.getByRole('button', { name: '触发失败' })
    fireEvent.click(trigger)
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    fireEvent.click(trigger)
    expect(screen.getAllByRole('alert')).toHaveLength(2)
  })

  it('dismisses upward when the notification is swiped away', async () => {
    render(
      <NotificationProvider>
        <NotificationHarness durationMs={10_000} />
      </NotificationProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: '触发失败' }))
    const notification = screen.getByRole('alert').closest('[data-notification-id]')
    expect(notification).not.toBeNull()

    fireEvent.pointerDown(notification!, { button: 0, clientY: 120, pointerId: 1 })
    fireEvent.pointerMove(notification!, { clientY: 40, pointerId: 1 })
    fireEvent.pointerUp(notification!, { clientY: 40, pointerId: 1 })

    await waitFor(() => expect(screen.queryByRole('region', { name: '通知' })).not.toBeInTheDocument())
  })
})
