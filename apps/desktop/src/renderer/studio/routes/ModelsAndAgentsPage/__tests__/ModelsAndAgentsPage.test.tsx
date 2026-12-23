// @vitest-environment jsdom

import React from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { ModelsAndAgentsPage } from '../ModelsAndAgentsPage'

vi.mock('@studio/agent-management/api', () => ({
  listAgents: vi.fn(async () => [
    {
      id: 'pet-companion',
      source: 'builtin',
      name: '桌宠助手',
      description: '使用当前默认模型与已授权的桌宠资源完成日常对话和轻量任务。',
      model: null,
      readOnly: true
    },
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
  detectExternalAgent: vi.fn(),
  updateExternalAgent: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  listProviders: vi.fn(async () => [
    {
      id: 'prov_chat',
      label: 'DeepSeek',
      kind: 'chat',
      adapter: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      presetId: 'deepseek-chat',
      defaultModelId: 'deepseek-chat',
      enabled: true,
      models: [
        {
          id: 'deepseek-chat',
          kind: 'chat',
          label: 'DeepSeek Chat',
          capabilities: { chat: { supportsVision: true } }
        }
      ],
      modelsRefreshedAt: null,
      hasSecret: true,
      createdAt: 1,
      updatedAt: 1,
      rowVersion: 1
    }
  ]),
  testProviderConnection: vi.fn(),
  createProvider: vi.fn(),
  updateProvider: vi.fn(),
  getProvider: vi.fn()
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
  it('shows provider and agent tabs with builtin and external rows', async () => {
    renderPage()
    const tabs = screen.getByRole('tablist', { name: '管理内容' })
    expect(within(tabs).getByRole('tab', { name: '服务商' })).toBeInTheDocument()
    expect(within(tabs).getByRole('tab', { name: '智能体' })).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByText('Claude Agent')).toBeInTheDocument()
    expect(screen.getByText('已连接')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /新建智能体/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/登录 Claude/)).not.toBeInTheDocument()
    expect(screen.getByText('桌宠助手')).toBeInTheDocument()
  })

  it('shows provider rows with enabled pill', async () => {
    renderPage()
    await screen.findByText('Claude Agent')
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: '服务商' }))
    const row = await screen.findByTestId('provider-card')
    expect(within(row).getByText('已启用')).toBeInTheDocument()
  })

  it('configures local process settings without credential fields', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Claude Agent')

    await user.click(screen.getByRole('button', { name: '配置' }))
    const dialog = await screen.findByRole('dialog', { name: '配置 Claude Agent' })
    expect(within(dialog).queryByLabelText(/密钥|Token|登录/)).not.toBeInTheDocument()

    const name = within(dialog).getByLabelText('显示名称')
    await user.clear(name)
    await user.type(name, 'Claude 工作伙伴')
    const workspaces = within(dialog).getByLabelText('可访问工作区')
    await user.type(workspaces, '/Users/yoshiko/code/live2D/agent2live')
    await user.click(within(dialog).getByRole('switch', { name: '向桌宠投影任务摘要' }))
    await user.click(within(dialog).getByRole('button', { name: '保存配置' }))

    const { updateExternalAgent } = await import('@studio/agent-management/api')
    expect(updateExternalAgent).toHaveBeenCalledWith(
      'xag_01J00000000000000000000000',
      expect.objectContaining({
        name: 'Claude 工作伙伴',
        allowedWorkspaces: ['/Users/yoshiko/code/live2D/agent2live'],
        summaryEnabled: true
      }),
      2
    )
  })
})

describe('ModelsAndAgentsPage mixed-kind connections', () => {
  it('keeps an image default model selectable when editing a chat Ark connection', async () => {
    const user = userEvent.setup()
    const arkProvider = {
      id: 'prov_ark',
      label: '火山方舟',
      kind: 'chat',
      adapter: 'openai-compatible',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      presetId: 'volcengine-ark',
      defaultModelId: 'image-a',
      enabled: true,
      models: [
        {
          id: 'chat-a',
          name: null,
          kind: 'chat',
          adapter: 'openai-compatible',
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            chat: { maxImages: 0, maxPromptChars: 20_000, supportsVision: false }
          }
        },
        {
          id: 'image-a',
          name: null,
          kind: 'image',
          adapter: 'seedream',
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            image: {
              maxReferenceImages: 4,
              maxPromptChars: 20_000,
              supportsNegativePrompt: false,
              supportsWeightSyntax: false,
              supportsSeed: true,
              maxCount: 4,
              sizes: ['1024x1024']
            }
          }
        }
      ],
      modelsRefreshedAt: null,
      hasSecret: true,
      createdAt: '2026-11-23T00:00:00.000Z',
      updatedAt: '2026-11-23T00:00:00.000Z',
      rowVersion: 1
    }
    const { listProviders, updateProvider } = await import('@studio/api')
    vi.mocked(listProviders).mockResolvedValueOnce([arkProvider] as never)
    vi.mocked(updateProvider).mockClear()

    renderPage()
    await screen.findByText('Claude Agent')
    await user.click(screen.getByRole('tab', { name: '服务商' }))
    const row = await screen.findByTestId('provider-card')
    await user.click(within(row).getByRole('button', { name: '编辑' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑模型供应商' })
    const select = within(dialog).getByTestId('provider-model-select')
    expect(select).toHaveAttribute('data-value', 'image-a')
    expect(select).toHaveTextContent('image-a（生图）')

    await user.click(within(dialog).getByRole('button', { name: '保存连接' }))
    await vi.waitFor(() => {
      expect(screen.getByText('模型供应商已更新。')).toBeInTheDocument()
    })
    expect(updateProvider).not.toHaveBeenCalled()
  })
})

describe('ModelsAndAgentsPage mock edits', () => {
  it('edits a mock connection through the standard editor flow', async () => {
    const user = userEvent.setup()
    const mockProvider = {
      id: 'prov_mock',
      label: 'Mock 生图',
      kind: 'image',
      adapter: 'mock',
      baseUrl: null,
      presetId: null,
      defaultModelId: 'mock-image',
      enabled: true,
      models: [
        {
          id: 'mock-image',
          name: null,
          kind: 'image',
          adapter: 'mock',
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            image: {
              maxReferenceImages: 4,
              maxPromptChars: 20_000,
              supportsNegativePrompt: false,
              supportsWeightSyntax: false,
              supportsSeed: true,
              maxCount: 4,
              sizes: ['1024x1024']
            }
          }
        }
      ],
      modelsRefreshedAt: null,
      hasSecret: false,
      createdAt: '2026-11-23T00:00:00.000Z',
      updatedAt: '2026-11-23T00:00:00.000Z',
      rowVersion: 2
    }
    const { listProviders, updateProvider } = await import('@studio/api')
    vi.mocked(listProviders).mockResolvedValueOnce([mockProvider] as never)
    vi.mocked(updateProvider).mockResolvedValueOnce({
      ...mockProvider,
      enabled: false,
      rowVersion: 3
    } as never)

    renderPage()
    await screen.findByText('Claude Agent')
    await user.click(screen.getByRole('tab', { name: '服务商' }))
    const row = await screen.findByTestId('provider-card')
    expect(within(row).getAllByText('Mock').length).toBeGreaterThan(0)
    await user.click(within(row).getByRole('button', { name: '编辑' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑模型供应商' })
    expect(within(dialog).getByTestId('provider-preset-readonly')).toHaveTextContent('Mock')
    expect(within(dialog).queryByLabelText('API Key')).not.toBeInTheDocument()
    expect(within(dialog).getByTestId('provider-model-select')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('switch', { name: '保存后启用' }))
    await user.click(within(dialog).getByRole('button', { name: '保存连接' }))

    await vi.waitFor(() => {
      expect(updateProvider).toHaveBeenCalledWith('prov_mock', { enabled: false }, 2)
    })
  })
})
