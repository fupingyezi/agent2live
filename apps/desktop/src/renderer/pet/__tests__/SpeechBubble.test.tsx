// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { SpeechBubble } from '../components/SpeechBubble'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SpeechBubble', () => {
  it('offers full text when the reply overflows', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(320)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120)
    const onExpand = vi.fn()
    render(
      <SpeechBubble
        text="很长的回复"
        status="done"
        onExpand={onExpand}
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '查看全文' }))
    expect(onExpand).toHaveBeenCalledOnce()
  })

  it('closes from the bubble chip', () => {
    const onClose = vi.fn()
    render(
      <SpeechBubble
        text="回复内容"
        status="done"
        onExpand={vi.fn()}
        onClose={onClose}
        onRetry={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '收起回复' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows the thinking indicator before the first token', () => {
    render(
      <SpeechBubble
        text=""
        status="thinking"
        onExpand={vi.fn()}
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )

    expect(screen.getByRole('status', { name: '思考中' })).toBeVisible()
  })
})
