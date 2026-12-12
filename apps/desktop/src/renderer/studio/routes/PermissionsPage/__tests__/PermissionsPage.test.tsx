// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import type { PermissionCapability, PermissionDecision, PermissionPolicyDto } from '@agent2live/contracts'

const api = vi.hoisted(() => ({
  listPermissionPolicies: vi.fn(),
  updatePermissionPolicy: vi.fn()
}))

vi.mock('@studio/agent-management', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/agent-management')>()),
  ...api
}))

import { PermissionsPage } from '../PermissionsPage'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function policy(
  capability: PermissionCapability,
  decision: PermissionDecision,
  rowVersion = 1
): PermissionPolicyDto {
  return { capability, decision, options: {}, rowVersion, updatedAt: 0 }
}

let policies: PermissionPolicyDto[] = []

function renderPage(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  api.listPermissionPolicies.mockImplementation(() => Promise.resolve(policies))
  api.updatePermissionPolicy.mockImplementation(
    (input: { capability: PermissionCapability; decision: PermissionDecision }) =>
      Promise.resolve(policy(input.capability, input.decision, 9))
  )
  render(
    <MemoryRouter initialEntries={['/settings/permissions']}>
      <QueryClientProvider client={client}>
        <PermissionsPage />
      </QueryClientProvider>
    </MemoryRouter>
  )
}

const switchByLabel = async (label: string): Promise<HTMLElement> =>
  await screen.findByRole('switch', { name: label })

beforeEach(() => {
  policies = [
    policy('files', 'ask'),
    policy('commands', 'ask'),
    policy('network', 'deny'),
    policy('external_apps', 'deny'),
    policy('pet', 'allow'),
    policy('diagnostics', 'ask')
  ]
})

describe('PermissionsPage', () => {
  it('renders six capability groups with deny off and other decisions on', async () => {
    renderPage()
    expect(await screen.findByText('数据与诊断')).toBeInTheDocument()
    expect(screen.getByText('文件')).toBeInTheDocument()
    expect(screen.getByText('命令')).toBeInTheDocument()
    expect(screen.getByText('外部服务')).toBeInTheDocument()
    expect(await switchByLabel('文件：读取工作区')).toHaveAttribute('aria-checked', 'true')
    expect(await switchByLabel('网络：访问外部接口')).toHaveAttribute('aria-checked', 'false')
    expect(await switchByLabel('外部服务：连接 MCP 服务')).toHaveAttribute('aria-checked', 'false')
    expect(await switchByLabel('桌宠：桌宠调用资源')).toHaveAttribute('aria-checked', 'true')
  })

  it('turning off a non-risk capability writes deny with the policy row version', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await switchByLabel('桌宠：桌宠调用资源'))
    await waitFor(() => {
      expect(api.updatePermissionPolicy).toHaveBeenCalledWith({ capability: 'pet', decision: 'deny' }, 1)
    })
  })

  it('turning on a high-risk capability asks for confirmation before writing allow', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await switchByLabel('网络：访问外部接口'))
    expect(await screen.findByText('允许高风险权限？')).toBeInTheDocument()
    expect(api.updatePermissionPolicy).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '允许' }))
    await waitFor(() => {
      expect(api.updatePermissionPolicy).toHaveBeenCalledWith({ capability: 'network', decision: 'allow' }, 1)
    })
  })

  it('reset defaults restores seed decisions only where they differ', async () => {
    policies = [
      policy('files', 'ask'),
      policy('commands', 'allow', 4),
      policy('network', 'allow', 5),
      policy('external_apps', 'deny'),
      policy('pet', 'deny', 3),
      policy('diagnostics', 'ask')
    ]
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: '重置默认' }))
    await waitFor(() => {
      expect(api.updatePermissionPolicy).toHaveBeenCalledWith({ capability: 'commands', decision: 'ask' }, 4)
      expect(api.updatePermissionPolicy).toHaveBeenCalledWith({ capability: 'network', decision: 'deny' }, 5)
      expect(api.updatePermissionPolicy).toHaveBeenCalledWith({ capability: 'pet', decision: 'allow' }, 3)
    })
    expect(api.updatePermissionPolicy).toHaveBeenCalledTimes(3)
  })
})
