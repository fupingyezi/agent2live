// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { TaskCompleteBubble } from '../components/TaskCompleteBubble'
import type { PetTaskCompletion } from '../hooks'

const first: PetTaskCompletion = {
  id: 'claude:run-1:1',
  source: 'claude',
  externalRunId: 'run-1',
  projectLabel: '项目 A'
}

afterEach(() => {
  cleanup()
})

describe('TaskCompleteBubble', () => {
  it('renders nothing without completion', () => {
    const { container } = render(<TaskCompleteBubble completions={[]} onDismiss={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a single project completion', () => {
    render(<TaskCompleteBubble completions={[first]} onDismiss={vi.fn()} />)
    expect(screen.getByText('Claude Code · 项目 A')).toBeInTheDocument()
    expect(screen.getByText('任务已完成')).toBeInTheDocument()
  })

  it('aggregates multiple completions and dismisses the whole batch', () => {
    const onDismiss = vi.fn()
    const second: PetTaskCompletion = { ...first, id: 'codex:run-2:2', projectLabel: '项目 B' }
    render(<TaskCompleteBubble completions={[first, second]} onDismiss={onDismiss} />)
    expect(screen.getByText('2 个任务已完成')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '收起提醒' }))
    expect(onDismiss.mock.calls.map(([id]) => id)).toEqual([first.id, second.id])
  })
})
