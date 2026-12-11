// @vitest-environment jsdom

import React from 'react'
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioAppShell } from './StudioAppShell'

vi.mock('@studio/hooks', () => ({
  useServerEvents: () => ({ status: 'open' })
}))

afterEach(cleanup)

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<StudioAppShell />}>
          <Route path="*" element={<div>content</div>} />
        </Route>
      </Routes>
    </MemoryRouter>
  )
}

describe('StudioAppShell navigation', () => {
  it('renders the five product destinations with tools active', () => {
    renderAt('/tools')
    for (const label of ['角色', '桌宠', '工具与技能', '模型与智能体', '设置']) {
      expect(screen.getByRole('button', { name: label })).toBeEnabled()
    }
    expect(screen.getByRole('button', { name: '工具与技能' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.queryByRole('button', { name: 'Agent' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '模型库' })).not.toBeInTheDocument()
  })

  it('keeps models active for both agent sub-tabs and settings active for settings pages', () => {
    const first = renderAt('/agents?tab=agents')
    expect(screen.getByRole('button', { name: '模型与智能体' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    first.unmount()

    renderAt('/settings/about')
    expect(screen.getByRole('button', { name: '设置' })).toHaveAttribute('aria-current', 'page')
  })
})
