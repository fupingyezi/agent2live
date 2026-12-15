// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { QuickChatInput } from '../components/QuickChatInput'

function renderInput(onSubmit = vi.fn(), onClose = vi.fn()) {
  render(
    <QuickChatInput
      value="你好"
      onChange={vi.fn()}
      onSubmit={onSubmit}
      onClose={onClose}
      onOpenSettings={vi.fn()}
    />
  )
  return { onSubmit, onClose, input: screen.getByLabelText('快捷聊天') }
}

afterEach(() => {
  cleanup()
})

describe('QuickChatInput', () => {
  it('sends on Enter and keeps newline on Shift+Enter', () => {
    const { onSubmit, input } = renderInput()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledOnce()
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(onSubmit).toHaveBeenCalledOnce()
  })

  it('ignores Enter during IME composition and closes on Escape', () => {
    const { onSubmit, onClose, input } = renderInput()
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledOnce()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('sends from the round button and disables it without draft', () => {
    const onSubmit = vi.fn()
    const { rerender } = render(
      <QuickChatInput
        value="你好"
        onChange={vi.fn()}
        onSubmit={onSubmit}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )
    const send = screen.getByRole('button', { name: '发送' })
    expect(send).toBeEnabled()
    fireEvent.click(send)
    expect(onSubmit).toHaveBeenCalledOnce()

    rerender(
      <QuickChatInput
        value="  "
        onChange={vi.fn()}
        onSubmit={onSubmit}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
  })

  it('closes from the round close button', () => {
    const onClose = vi.fn()
    render(
      <QuickChatInput
        value=""
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        onClose={onClose}
        onOpenSettings={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '收起快捷聊天' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
