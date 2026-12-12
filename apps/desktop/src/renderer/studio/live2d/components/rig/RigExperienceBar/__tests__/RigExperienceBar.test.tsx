// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { RigExperienceBar } from '../RigExperienceBar'

afterEach(() => {
  cleanup()
})

const CAPABILITIES = [
  ['idle', '待机'],
  ['blink', '眨眼'],
  ['mouth', '说话'],
  ['expression', '表情'],
  ['nod', '点头'],
  ['wave', '挥手']
] as const

describe('RigExperienceBar', () => {
  it.each(CAPABILITIES)('maps the %s capability to its row', (id, label) => {
    render(<RigExperienceBar id={id} label={label} active={false} supported onSelect={vi.fn()} />)

    const row = screen.getByRole('button', { name: label })
    expect(row).toHaveAttribute('data-capability', id)
    expect(row).toHaveAttribute('aria-pressed', 'false')
    expect(row).toBeEnabled()
  })

  it('marks the selected capability as pressed', () => {
    render(<RigExperienceBar id="idle" label="待机" active supported onSelect={vi.fn()} />)

    expect(screen.getByRole('button', { name: '待机' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps unsupported capabilities visible but disabled', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <RigExperienceBar id="expression" label="表情" active={false} supported={false} onSelect={onSelect} />
    )

    const row = screen.getByRole('button', { name: '表情 不可用' })
    expect(row).toBeVisible()
    expect(row).toBeDisabled()
    expect(row).toHaveAttribute('data-supported', 'false')
    await user.click(row)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('selects with the keyboard and skips unsupported rows when moving focus', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <div>
        <RigExperienceBar id="idle" label="待机" active supported onSelect={onSelect} />
        <RigExperienceBar id="blink" label="眨眼" active={false} supported onSelect={onSelect} />
        <RigExperienceBar id="mouth" label="说话" active={false} supported={false} onSelect={onSelect} />
        <RigExperienceBar id="expression" label="表情" active={false} supported onSelect={onSelect} />
      </div>
    )

    const idle = screen.getByRole('button', { name: '待机' })
    idle.focus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('button', { name: '眨眼' })).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('button', { name: '表情' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith('expression')
  })

  it('does not select an unsupported row with the keyboard', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(<RigExperienceBar id="wave" label="挥手" active={false} supported={false} onSelect={onSelect} />)

    const row = screen.getByRole('button', { name: '挥手 不可用' })
    row.focus()
    await user.keyboard('{Enter}')
    expect(onSelect).not.toHaveBeenCalled()
  })
})
