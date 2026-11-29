// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router-dom'
import { RigStateBanner } from './RigStateBanner'

afterEach(() => {
  cleanup()
})

const STATE = {
  visible: true,
  title: '图层已改，绑定需要重做',
  description: '图层文档在 今天 14:38 改过 3 步。当前绑定按改动前的内容生成，重新绑定后才算跟上图层。'
}

function renderBanner(element: React.ReactElement) {
  return render(<MemoryRouter>{element}</MemoryRouter>)
}

describe('RigStateBanner', () => {
  it('renders the rebind banner with both recovery actions', async () => {
    const user = userEvent.setup()
    const onRebind = vi.fn()
    renderBanner(
      <RigStateBanner
        state={STATE}
        layersHref="/characters/chr_1/live2d/l2d_1/versions/l2dv_1/layers"
        canRebind
        busy={false}
        onRebind={onRebind}
      />
    )

    expect(screen.getByTestId('context-banner')).toHaveAttribute('data-tone', 'warning')
    expect(screen.getByText('图层已改，绑定需要重做')).toBeInTheDocument()
    expect(screen.getByText(STATE.description)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '回图层工作台' })).toHaveAttribute(
      'href',
      '/characters/chr_1/live2d/l2d_1/versions/l2dv_1/layers'
    )

    await user.click(screen.getByRole('button', { name: '重新绑定' }))
    expect(onRebind).toHaveBeenCalledTimes(1)
  })

  it('renders nothing without a rebind state', () => {
    renderBanner(
      <RigStateBanner state={null} layersHref="/layers" canRebind busy={false} onRebind={vi.fn()} />
    )

    expect(screen.queryByTestId('context-banner')).not.toBeInTheDocument()
  })

  it('disables rebinding while the documents are not ready or an action is running', () => {
    const { rerender } = renderBanner(
      <RigStateBanner state={STATE} layersHref="/layers" canRebind={false} busy={false} onRebind={vi.fn()} />
    )
    expect(screen.getByRole('button', { name: '重新绑定' })).toBeDisabled()

    rerender(
      <MemoryRouter>
        <RigStateBanner state={STATE} layersHref="/layers" canRebind busy onRebind={vi.fn()} />
      </MemoryRouter>
    )
    expect(screen.getByRole('button', { name: '重新绑定' })).toBeDisabled()
  })
})
