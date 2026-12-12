// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { WorkbenchTopbar, type WorkbenchTopbarProps } from '../WorkbenchTopbar'

afterEach(() => {
  cleanup()
})

function renderTopbar(overrides: Partial<WorkbenchTopbarProps> = {}): WorkbenchTopbarProps {
  const props: WorkbenchTopbarProps = {
    title: '提示词工作台',
    subtitle: '凛',
    onBack: vi.fn(),
    ...overrides
  }
  render(<WorkbenchTopbar {...props} />)
  return props
}

describe('WorkbenchTopbar', () => {
  it('shows the back entry and returns to the cockpit', async () => {
    const user = userEvent.setup()
    const props = renderTopbar()

    const topbar = screen.getByTestId('wb3-topbar')
    expect(within(topbar).getByText('提示词工作台')).toBeInTheDocument()
    expect(within(topbar).getByText('凛')).toBeInTheDocument()

    const back = within(topbar).getByRole('button', { name: '返回角色驾驶舱' })
    expect(back).toHaveAttribute('data-size', '26')
    expect(back).toHaveAttribute('data-glyph-size', '15')

    await user.click(back)
    expect(props.onBack).toHaveBeenCalledTimes(1)
  })
})
