// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { PetMonitorSettings } from '../api'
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

describe('AgentStatusPanel', () => {
  it('shows degraded text and keeps both switches available', () => {
    render(
      <AgentStatusPanel
        available={false}
        items={[]}
        settings={settings}
        busy={false}
        error={null}
        onStatusBarChange={vi.fn()}
        onCompleteAlertChange={vi.fn()}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('任务状态暂不可用')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '头顶任务条' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('switch', { name: '完成提醒' })).toHaveAttribute('aria-checked', 'false')
  })

  it('updates the two switches independently', () => {
    const onStatusBarChange = vi.fn()
    const onCompleteAlertChange = vi.fn()
    render(
      <AgentStatusPanel
        available
        items={[]}
        settings={settings}
        busy={false}
        error={null}
        onStatusBarChange={onStatusBarChange}
        onCompleteAlertChange={onCompleteAlertChange}
        onClose={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('switch', { name: '头顶任务条' }))
    expect(onStatusBarChange).toHaveBeenCalledWith(true)
    expect(onCompleteAlertChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('switch', { name: '完成提醒' }))
    expect(onCompleteAlertChange).toHaveBeenCalledWith(true)
    expect(onStatusBarChange).toHaveBeenCalledOnce()
  })

  it('closes from the header button', () => {
    const onClose = vi.fn()
    render(
      <AgentStatusPanel
        available
        items={[]}
        settings={settings}
        busy={false}
        error={null}
        onStatusBarChange={vi.fn()}
        onCompleteAlertChange={vi.fn()}
        onClose={onClose}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '收起任务状态' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})
