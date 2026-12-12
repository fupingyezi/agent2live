// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router-dom'
import { RigStateBanner } from '../RigStateBanner'

afterEach(() => {
  cleanup()
})

const STATE = {
  visible: true,
  title: '图层已改，绑定需要重做',
  description: '图层在 今天 14:38 改过 3 步。当前绑定按改动前的内容生成，重新绑定后与图层一致。',
  actionLabel: '重新绑定'
}

function renderBanner(element: React.ReactElement) {
  return render(<MemoryRouter>{element}</MemoryRouter>)
}

describe('RigStateBanner', () => {
  it('renders the rebind banner with the primary recovery action', async () => {
    const user = userEvent.setup()
    const onUpdateBinding = vi.fn()
    renderBanner(
      <RigStateBanner state={STATE} canUpdateBinding busy={false} onUpdateBinding={onUpdateBinding} />
    )

    expect(screen.getByTestId('context-banner')).toHaveAttribute('data-tone', 'warning')
    expect(screen.getByText('图层已改，绑定需要重做')).toBeInTheDocument()
    expect(screen.getByText(STATE.description)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '回图层工作台' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '重新绑定' }))
    expect(onUpdateBinding).toHaveBeenCalledTimes(1)
  })

  it('renders nothing without a rebind state', () => {
    renderBanner(<RigStateBanner state={null} canUpdateBinding busy={false} onUpdateBinding={vi.fn()} />)

    expect(screen.queryByTestId('context-banner')).not.toBeInTheDocument()
  })

  it('uses the action label provided by the binding state', () => {
    renderBanner(
      <RigStateBanner
        state={{ ...STATE, title: '尚未完成绑定', actionLabel: '完成绑定' }}
        canUpdateBinding
        busy={false}
        onUpdateBinding={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: '完成绑定' })).toBeEnabled()
  })

  it('disables rebinding while the documents are not ready or an action is running', () => {
    const { rerender } = renderBanner(
      <RigStateBanner state={STATE} canUpdateBinding={false} busy={false} onUpdateBinding={vi.fn()} />
    )
    expect(screen.getByRole('button', { name: '重新绑定' })).toBeDisabled()

    rerender(
      <MemoryRouter>
        <RigStateBanner state={STATE} canUpdateBinding busy onUpdateBinding={vi.fn()} />
      </MemoryRouter>
    )
    expect(screen.getByRole('button', { name: '重新绑定' })).toBeDisabled()
  })
})
