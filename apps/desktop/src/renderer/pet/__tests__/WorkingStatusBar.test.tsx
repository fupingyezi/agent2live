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

  it('shows idle when no task is active', () => {
    render(<WorkingStatusBar available items={[]} />)
    expect(screen.getByText('空闲')).toBeInTheDocument()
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
})
