// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { PetMonitorSettings, PetTaskDto } from '../api'
import { AgentStatusPanel } from '../components/AgentStatusPanel'

const settings: PetMonitorSettings = {
  petId: 'pet_01J00000000000000000000000',
  statusBarEnabled: false,
  completeAlertEnabled: false,
  rowVersion: 1,
  updatedAt: new Date().toISOString()
}

afterEach(() => {
  cleanup()
})

describe('AgentStatusPanel switches', () => {
  it('shows degraded text and keeps both switches available', () => {
    render(
      <AgentStatusPanel
        available={false}
        items={[]}
        lastSyncedAt={null}
        settings={settings}
        busy={false}
        error={null}
        onRefresh={vi.fn()}
        onStatusBarChange={vi.fn()}
        onCompleteAlertChange={vi.fn()}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )
    expect(screen.getByText('任务状态暂不可用')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '显示头顶任务条' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('switch', { name: '任务完成提醒' })).toHaveAttribute('aria-checked', 'false')
  })

  it('updates the two switches independently', () => {
    const onStatusBarChange = vi.fn()
    const onCompleteAlertChange = vi.fn()
    render(
      <AgentStatusPanel
        available
        items={[]}
        lastSyncedAt={null}
        settings={settings}
        busy={false}
        error={null}
        onRefresh={vi.fn()}
        onStatusBarChange={onStatusBarChange}
        onCompleteAlertChange={onCompleteAlertChange}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('switch', { name: '显示头顶任务条' }))
    expect(onStatusBarChange).toHaveBeenCalledWith(true)
    expect(onCompleteAlertChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('switch', { name: '任务完成提醒' }))
    expect(onCompleteAlertChange).toHaveBeenCalledWith(true)
    expect(onStatusBarChange).toHaveBeenCalledOnce()
  })
})

describe('AgentStatusPanel header and rows', () => {
  it('closes from the header button and refreshes from the header action', () => {
    const onClose = vi.fn()
    const onRefresh = vi.fn()
    render(
      <AgentStatusPanel
        available
        items={[]}
        lastSyncedAt={null}
        settings={settings}
        busy={false}
        error={null}
        onRefresh={onRefresh}
        onStatusBarChange={vi.fn()}
        onCompleteAlertChange={vi.fn()}
        onClose={onClose}
        onOpenSettings={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '收起任务状态' }))
    expect(onClose).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(onRefresh).toHaveBeenCalledOnce()
  })

  it('renders the task rows with agent, state, project and action', () => {
    const item: PetTaskDto = {
      id: 'extt_1',
      source: 'claude',
      externalRunId: 'run-1',
      eventId: 'event-1',
      projectLabel: '项目 A',
      activityLabel: '修复绑定预览问题',
      status: 'working',
      startedAt: '2026-01-01T00:00:00.001Z',
      updatedAt: '2026-01-01T00:00:00.002Z',
      durationMs: 754000,
      completedAt: null,
      rowVersion: 1
    }
    render(
      <AgentStatusPanel
        available
        items={[item]}
        lastSyncedAt="2026-01-01T02:42:00.000Z"
        settings={settings}
        busy={false}
        error={null}
        onRefresh={vi.fn()}
        onStatusBarChange={vi.fn()}
        onCompleteAlertChange={vi.fn()}
        onClose={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    )
    expect(screen.getByText('任务与状态')).toBeInTheDocument()
    expect(screen.getByText('Claude Code')).toBeInTheDocument()
    expect(screen.getAllByText('运行中').length).toBe(2)
    expect(screen.getByText('项目 A')).toBeInTheDocument()
    expect(screen.getByText('修复绑定预览问题')).toBeInTheDocument()
    expect(screen.getByText('00:12:34')).toBeInTheDocument()
    expect(screen.getByText(/最后更新/)).toBeInTheDocument()
  })
})
