// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { PetChatRunController } from '../hooks'
import { QuickChatColumn } from '../components/Pet/PetRuntimeView'

function chatRun(overrides: Partial<PetChatRunController> = {}): PetChatRunController {
  return {
    status: 'idle',
    text: '',
    error: null,
    settled: false,
    send: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    ...overrides
  }
}

function renderColumn(run: PetChatRunController, draft = '你好') {
  const onDraftChange = vi.fn()
  const view = render(
    <QuickChatColumn
      chatRun={run}
      quickDraft={draft}
      onDraftChange={onDraftChange}
      onExpand={vi.fn()}
      onClose={vi.fn()}
    />
  )
  return { ...view, onDraftChange }
}

function submitDraft() {
  fireEvent.keyDown(screen.getByRole('textbox', { name: '快捷聊天' }), { key: 'Enter' })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('QuickChatColumn', () => {
  it('swaps the input for the thinking indicator after submit', () => {
    const run = chatRun()
    const { onDraftChange } = renderColumn(run)

    submitDraft()

    expect(run.send).toHaveBeenCalledWith('你好')
    expect(onDraftChange).toHaveBeenCalledWith('')
    expect(screen.queryByRole('textbox', { name: '快捷聊天' })).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: '思考中' })).toBeVisible()
  })

  it('closes the completed reply after five seconds and restores the input', () => {
    vi.useFakeTimers()
    const run = chatRun()
    const { rerender } = renderColumn(run)
    submitDraft()

    rerender(
      <QuickChatColumn
        chatRun={chatRun({ status: 'done', text: '回复内容' })}
        quickDraft=""
        onDraftChange={vi.fn()}
        onExpand={vi.fn()}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('回复内容')).toBeVisible()
    expect(screen.queryByRole('textbox', { name: '快捷聊天' })).not.toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(5000)
    })

    expect(screen.queryByText('回复内容')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '快捷聊天' })).toBeInTheDocument()
  })

  it('restores the input when the reply bubble is dismissed', () => {
    const run = chatRun()
    const { rerender } = renderColumn(run)
    submitDraft()

    rerender(
      <QuickChatColumn
        chatRun={chatRun({ status: 'done', text: '回复内容' })}
        quickDraft=""
        onDraftChange={vi.fn()}
        onExpand={vi.fn()}
        onClose={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '收起回复' }))

    expect(screen.queryByText('回复内容')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '快捷聊天' })).toBeInTheDocument()
  })
})
