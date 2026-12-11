// @vitest-environment jsdom

import React from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { ModelsAndAgentsPage } from './ModelsAndAgentsPage'

vi.mock('@studio/agent-management/api', () => ({
  listAgents: vi.fn(async () => [
    {
      id: 'xag_01J00000000000000000000000',
      source: 'external',
      app: 'claude',
      name: 'Claude Agent',
      version: '1.0.0',
      detectionStatus: 'detected',
      processStatus: 'running',
      connectionStatus: 'connected',
      controlChannels: ['monitor', 'query'],
      allowedWorkspaces: [],
      permissionOverrides: {},
      monitorEnabled: true,
      queryForwardEnabled: false,
      summaryEnabled: false,
      enabled: false,
      rowVersion: 2,
      checkedAt: 1
    }
  ]),
  detectExternalAgent: vi.fn()
}))

vi.mock('@studio/routes/ProvidersPage', () => ({
  ProvidersPage: () => <div data-testid="provider-models" />
}))

afterEach(cleanup)

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/agents?tab=agents']}>
        <ModelsAndAgentsPage />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('ModelsAndAgentsPage', () => {
  it('shows model and agent tabs and a read-only local process card', async () => {
    renderPage()
    const tabs = screen.getByRole('tablist', { name: '管理内容' })
    expect(within(tabs).getByRole('tab', { name: '模型' })).toBeInTheDocument()
    expect(within(tabs).getByRole('tab', { name: '智能体' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(await screen.findByText('Claude Agent')).toBeInTheDocument()
    expect(screen.getByText('已连接')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /新建智能体/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/登录 Claude/)).not.toBeInTheDocument()
  })
})
