// @vitest-environment jsdom

import React from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { PetExtensionItem } from '@agent2live/contracts'
import { ToolsAndSkillsPage } from './ToolsAndSkillsPage'

vi.mock('@studio/agent-management/api', () => ({
  listPetExtensions: vi.fn(async () => ({
    schemaVersion: 'extensions/1',
    tools: {
      builtin: [
        {
          id: 'clock',
          extensionKind: 'tool',
          source: 'builtin',
          name: '当前时间',
          description: '读取本机时间',
          version: '1.0.0',
          contentHash: 'a'.repeat(64),
          status: 'ready',
          enabled: true,
          readOnly: true,
          rowVersion: 1,
          approval: 'never'
        }
      ],
      custom: [
        {
          id: 'project-summary',
          extensionKind: 'tool',
          source: 'custom',
          name: '项目摘要',
          description: '读取项目摘要',
          version: '1.0.0',
          contentHash: 'b'.repeat(64),
          status: 'ready',
          enabled: false,
          readOnly: false,
          rowVersion: 1,
          approval: 'policy'
        }
      ]
    },
    mcpServers: { builtin: [], custom: [] },
    skills: { builtin: [], custom: [] },
    counts: { builtin: 1, custom: 1 }
  })),
  enableExtension: vi.fn(),
  previewCustomTool: vi.fn(),
  commitCustomTool: vi.fn(),
  previewSkill: vi.fn(),
  installSkill: vi.fn(),
  previewMcpImport: vi.fn(),
  commitMcpImport: vi.fn(),
  deleteExtension: vi.fn()
}))

afterEach(cleanup)

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/tools']}>
        <ToolsAndSkillsPage />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('ToolsAndSkillsPage', () => {
  it('renders tool, MCP, and skill tabs with built-in/custom sections', async () => {
    renderPage()
    const tabs = await screen.findByRole('tablist', { name: '资源类型' })
    expect(within(tabs).getByRole('tab', { name: '工具' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(within(tabs).getByRole('tab', { name: 'MCP 服务' })).toBeInTheDocument()
    expect(within(tabs).getByRole('tab', { name: '技能' })).toBeInTheDocument()
    expect(await screen.findByText('当前时间')).toBeInTheDocument()
    expect(screen.getByText('项目摘要')).toBeInTheDocument()
    expect(screen.getByText('桌宠内置工具')).toBeInTheDocument()
    expect(screen.getByText('自定义工具')).toBeInTheDocument()
  })

  it('exposes only a pet switch for custom resources and never workbench copy', async () => {
    renderPage()
    const custom = await screen.findByTestId('custom-extension-project-summary')
    expect(within(custom).getByRole('switch', { name: '项目摘要 桌宠启用' })).not.toBeChecked()
    expect(screen.queryByText(/工作台/)).not.toBeInTheDocument()
  })
})
