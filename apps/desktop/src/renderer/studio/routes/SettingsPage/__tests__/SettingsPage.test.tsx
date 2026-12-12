// @vitest-environment jsdom

import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { SettingsPage } from '../SettingsPage'
import { AboutPage } from '../../AboutPage'
import { PermissionsPage } from '../../PermissionsPage'

vi.mock('@studio/agent-management/api', () => ({
  getAbout: vi.fn(async () => ({
    appName: 'agent2live',
    appVersion: '0.1.0',
    runtime: { node: '22.0.0', electron: '44.0.0' },
    dataDirectory: '/tmp/agent2live',
    licenses: [{ name: 'Open source licenses', url: 'https://example.com/licenses' }]
  })),
  listPermissionPolicies: vi.fn(async () => [
    { capability: 'files', decision: 'ask', options: {}, rowVersion: 1, updatedAt: 1 },
    { capability: 'commands', decision: 'ask', options: {}, rowVersion: 1, updatedAt: 1 },
    { capability: 'network', decision: 'deny', options: {}, rowVersion: 1, updatedAt: 1 },
    { capability: 'external_apps', decision: 'deny', options: {}, rowVersion: 1, updatedAt: 1 },
    { capability: 'pet', decision: 'allow', options: {}, rowVersion: 1, updatedAt: 1 },
    { capability: 'diagnostics', decision: 'ask', options: {}, rowVersion: 1, updatedAt: 1 }
  ]),
  updatePermissionPolicy: vi.fn()
}))

afterEach(cleanup)

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/about" element={<AboutPage />} />
          <Route path="/settings/permissions" element={<PermissionsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('settings pages', () => {
  it('renders a two-row settings list without model configuration', async () => {
    renderAt('/settings')
    expect(screen.getByRole('link', { name: /关于/ })).toHaveAttribute('href', '/settings/about')
    expect(screen.getByRole('link', { name: /权限管理/ })).toHaveAttribute('href', '/settings/permissions')
    expect(screen.queryByText('模型供应商')).not.toBeInTheDocument()
    expect(await screen.findByText('v0.1.0')).toBeInTheDocument()
  })

  it('loads about information', async () => {
    renderAt('/settings/about')
    expect(await screen.findByText('v0.1.0')).toBeInTheDocument()
    expect(screen.getByText('/tmp/agent2live')).toBeInTheDocument()
  })

  it('renders capability switches from policy decisions', async () => {
    renderAt('/settings/permissions')
    expect(await screen.findByRole('switch', { name: '文件：读取工作区' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByRole('switch', { name: '网络：访问外部接口' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(screen.getByRole('switch', { name: '桌宠：桌宠调用资源' })).toHaveAttribute('aria-checked', 'true')
  })

  it('confirms before expanding a high-risk permission', async () => {
    const user = userEvent.setup()
    renderAt('/settings/permissions')
    await user.click(await screen.findByRole('switch', { name: '网络：访问外部接口' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('允许高风险权限')
    expect(screen.getByRole('switch', { name: '网络：访问外部接口' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
  })
})
