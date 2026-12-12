// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  getAbout: vi.fn()
}))

const bridge = vi.hoisted(() => ({
  getLocalServiceInfo: vi.fn()
}))

vi.mock('@studio/agent-management', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/agent-management')>()),
  ...api
}))

import { AboutPage } from '../AboutPage'

interface AboutDtoLike {
  appName: string
  appVersion: string
  runtime: { node: string; electron: string | null }
  dataDirectory: string
  licenses: { name: string; url: string }[]
}

const about: AboutDtoLike = {
  appName: 'agent2live',
  appVersion: '0.1.0',
  runtime: { node: '24.3.0', electron: '33.2.1' },
  dataDirectory: '/tmp/agent2live-data',
  licenses: [{ name: 'Open source licenses', url: 'https://github.com/' }]
}

beforeEach(() => {
  api.getAbout.mockResolvedValue(about)
  Object.defineProperty(window, 'agent2live', { configurable: true, value: bridge })
  bridge.getLocalServiceInfo.mockResolvedValue({ baseUrl: 'http://127.0.0.1:4319', token: 'token', pid: 123 })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderPage(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <MemoryRouter initialEntries={['/settings/about']}>
      <QueryClientProvider client={client}>
        <AboutPage />
      </QueryClientProvider>
    </MemoryRouter>
  )
}

describe('AboutPage', () => {
  it('renders the brand block and four info cards with real about data', async () => {
    renderPage()
    expect(await screen.findByText('agent2live')).toBeInTheDocument()
    expect(screen.getByText('v0.1.0')).toBeInTheDocument()
    expect(screen.getAllByText('GPL-3.0-only')).toHaveLength(2)
    expect(screen.getByText('项目')).toBeInTheDocument()
    expect(screen.getByText('联系方式')).toBeInTheDocument()
    expect(screen.getByText('本地数据')).toBeInTheDocument()
    expect(screen.getByText('第三方与许可证')).toBeInTheDocument()
    expect(screen.getByText('github.com/fupingyezi/agent2live')).toBeInTheDocument()
    expect(screen.getByText('/tmp/agent2live-data')).toBeInTheDocument()
    expect(screen.getByText(/^Electron\s+Live2D\s+SDK\s+React$/)).toBeInTheDocument()
  })

  it('shows the node major and the local sidecar port in the runtime row', async () => {
    renderPage()
    expect(await screen.findByText(/^Node 24\s+本地服务 :4319$/)).toBeInTheDocument()
  })

  it('opens external links from row actions', async () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: '打开源代码' }))
    expect(openSpy).toHaveBeenCalledWith(
      'https://github.com/fupingyezi/agent2live',
      '_blank',
      'noopener,noreferrer'
    )
    openSpy.mockRestore()
  })
})
