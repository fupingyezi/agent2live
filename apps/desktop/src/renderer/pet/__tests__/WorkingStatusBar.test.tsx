// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { PetTaskDto } from '../api'
import { WorkingStatusBar } from '../components/WorkingStatusBar'

function task(overrides: Partial<PetTaskDto> = {}): PetTaskDto {
  return {
    id: 'extt_01J00000000000000000000001',
    source: 'claude',
    externalRunId: 'run-1',
    eventId: 'event-1',
    projectLabel: '项目 A',
    activityLabel: '编辑文件',
    status: 'working',
    startedAt: '2026-01-01T00:00:00.001Z',
    updatedAt: '2026-01-01T00:00:00.002Z',
    durationMs: 1000,
    completedAt: null,
    expiresInMs: null,
    rowVersion: 1,
    ...overrides
  }
}

afterEach(() => {
  cleanup()
})

describe('WorkingStatusBar', () => {
  it('shows degraded text when the source is unavailable', () => {
    render(<WorkingStatusBar available={false} items={[task()]} />)
    expect(screen.getByText('任务状态暂不可用')).toBeInTheDocument()
    expect(screen.queryByText(/项目 A/)).not.toBeInTheDocument()
  })

  it('renders nothing above the head when no task is active', () => {
    const { container } = render(<WorkingStatusBar available items={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders two lines and folds the rest', () => {
    render(
      <WorkingStatusBar
        available
        items={[
          task({ id: 'extt_1', projectLabel: '项目 A' }),
          task({ id: 'extt_2', projectLabel: '项目 B' }),
          task({ id: 'extt_3', projectLabel: '项目 C' })
        ]}
      />
    )
    expect(screen.getByText(/项目 A/)).toBeInTheDocument()
    expect(screen.getByText(/项目 B/)).toBeInTheDocument()
    expect(screen.queryByText(/项目 C/)).not.toBeInTheDocument()
    expect(screen.getByText('其余 1 个')).toBeInTheDocument()
  })

  it('renders agent, state and elapsed time per row', () => {
    render(<WorkingStatusBar available items={[task()]} />)
    expect(screen.getByText('Claude Code')).toBeInTheDocument()
    expect(screen.getByText('工作中')).toBeInTheDocument()
    expect(screen.getByText('00:00:01')).toBeInTheDocument()
  })

  it('shows the completion clock time for finished tasks', () => {
    const completedAt = '2026-01-01T02:31:00.000Z'
    render(
      <WorkingStatusBar
        available
        items={[{ ...task(), id: 'extt_done', status: 'completed', completedAt, durationMs: 60000 }]}
      />
    )
    const expected = new Date(completedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    expect(screen.getByText('已完成')).toBeInTheDocument()
    expect(screen.getByText(expected)).toBeInTheDocument()
  })
})
