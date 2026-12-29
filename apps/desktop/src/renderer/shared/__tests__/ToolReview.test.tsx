// @vitest-environment jsdom
import React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { PendingToolReview } from '@agent2live/contracts'
import { ApiClient } from '../http/client'
import { ToolReview } from '../ToolReview'

const pendingReview: PendingToolReview = {
  id: 'apr_1',
  toolId: 'web.fetch',
  assistant: 'pet.direct_chat',
  scopeId: 'pet_1',
  preview: 'https://example.com',
  surface: 'review',
  reviewKind: 'network'
}

beforeEach(() => {
  vi.stubGlobal('agent2live', {
    claimToolReview: vi.fn(async (ids: string[]) => ids[0] ?? null)
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ToolReview', () => {
  it('shows the approval failure prompt as a danger banner', async () => {
    const request = vi
      .spyOn(ApiClient.prototype, 'request')
      .mockResolvedValueOnce([pendingReview])
      .mockRejectedValueOnce(new Error('APPROVAL_FAILED'))
      .mockResolvedValueOnce([pendingReview])
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToolReview />
      </QueryClientProvider>
    )

    fireEvent.click(await screen.findByRole('button', { name: '仅允许这次' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('审批未生效，请重试或检查运行状态。')
    expect(alert.closest('[data-banner]')).toHaveAttribute('data-tone', 'danger')
    expect(request).toHaveBeenCalledWith(
      '/api/v1/agent-approvals/apr_1/decide',
      expect.objectContaining({ method: 'POST', body: { decision: 'approved' } })
    )
  })
})

it('does not offer approval when a command review has lost its preview', async () => {
  vi.spyOn(ApiClient.prototype, 'request').mockResolvedValue([
    { ...pendingReview, toolId: 'test.command', reviewKind: 'command', surface: 'review', preview: '' }
  ])
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToolReview />
    </QueryClientProvider>
  )
  expect(await screen.findByRole('button', { name: '仅允许这次' })).toBeDisabled()
  expect(screen.getByText(/审批预览已失效/)).toBeVisible()
})

it('does not render an approval already owned by the other window', async () => {
  const claimToolReview = vi.fn().mockResolvedValue(null)
  vi.stubGlobal('agent2live', { claimToolReview })
  try {
    vi.spyOn(ApiClient.prototype, 'request').mockResolvedValue([pendingReview])
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToolReview />
      </QueryClientProvider>
    )
    await waitFor(() => expect(claimToolReview).toHaveBeenCalledWith([pendingReview.id]))
    expect(screen.queryByRole('button', { name: '仅允许这次' })).not.toBeInTheDocument()
  } finally {
    cleanup()
  }
})

it('releases the displayed review when the renderer stops presenting it', async () => {
  vi.spyOn(ApiClient.prototype, 'request').mockResolvedValue([pendingReview])
  const claim = vi.mocked(window.agent2live.claimToolReview)
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToolReview />
    </QueryClientProvider>
  )
  await screen.findByRole('button', { name: '仅允许这次' })
  view.unmount()
  expect(claim).toHaveBeenCalledWith([])
})

it('does not send a decision if another window obtained ownership after rendering', async () => {
  const request = vi.spyOn(ApiClient.prototype, 'request').mockResolvedValue([pendingReview])
  const claim = vi.mocked(window.agent2live.claimToolReview)
  claim.mockResolvedValueOnce(pendingReview.id).mockResolvedValue(null)
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToolReview />
    </QueryClientProvider>
  )
  fireEvent.click(await screen.findByRole('button', { name: '仅允许这次' }))
  await waitFor(() => expect(claim).toHaveBeenCalledTimes(3))
  expect(request.mock.calls.some(([path]) => path.includes('/decide'))).toBe(false)
})
