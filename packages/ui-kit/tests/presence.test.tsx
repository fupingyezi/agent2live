import React, { useState } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { CollapsedRegion } from '../src/internal/CollapsedRegion/CollapsedRegion'
import { usePresence } from '../src/internal/presence'

interface PresenceHarnessProps {
  initialOpen?: boolean
}

const PresenceHarness: React.FC<PresenceHarnessProps> = ({ initialOpen = true }) => {
  const [open, setOpen] = useState(initialOpen)
  const presence = usePresence(open)

  return (
    <>
      <button type="button" onClick={() => setOpen((current) => !current)}>
        切换
      </button>
      <button type="button" onClick={presence.completeTransition}>
        完成动画
      </button>
      {presence.rendered ? <div data-state={presence.phase}>内容</div> : null}
    </>
  )
}

describe('presence', () => {
  it('keeps exiting content mounted', async () => {
    render(<PresenceHarness />)
    expect(screen.getByText('内容')).toHaveAttribute('data-state', 'open')

    await userEvent.click(screen.getByRole('button', { name: '切换' }))
    expect(screen.getByText('内容')).toBeInTheDocument()
    expect(screen.getByText('内容')).toHaveAttribute('data-state', 'exit')
  })

  it('removes content after the exit transition completes', async () => {
    render(<PresenceHarness />)
    await userEvent.click(screen.getByRole('button', { name: '切换' }))
    await userEvent.click(screen.getByRole('button', { name: '完成动画' }))
    expect(screen.queryByText('内容')).not.toBeInTheDocument()
  })

  it('cancels an exit when the component reopens', async () => {
    render(<PresenceHarness />)
    const toggle = screen.getByRole('button', { name: '切换' })
    await userEvent.click(toggle)
    expect(screen.getByText('内容')).toHaveAttribute('data-state', 'exit')

    await userEvent.click(toggle)
    expect(screen.getByText('内容')).not.toHaveAttribute('data-state', 'exit')
    screen.getByRole('button', { name: '完成动画' }).click()
    expect(screen.getByText('内容')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('内容')).toHaveAttribute('data-state', 'open'))
  })

  it('keeps collapsed content mounted but inert', () => {
    const { rerender } = render(
      <CollapsedRegion open>
        <button type="button">内部按钮</button>
      </CollapsedRegion>
    )

    expect(screen.getByRole('button', { name: '内部按钮' })).toBeVisible()
    rerender(
      <CollapsedRegion open={false}>
        <button type="button">内部按钮</button>
      </CollapsedRegion>
    )

    const content = screen
      .getByRole('button', { name: '内部按钮', hidden: true })
      .closest('[aria-hidden="true"]')
    expect(screen.getByRole('button', { name: '内部按钮', hidden: true })).toBeInTheDocument()
    expect(content).toHaveAttribute('aria-hidden', 'true')
    expect(content).toHaveAttribute('inert')
  })
})
