// @vitest-environment jsdom
import React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

afterEach(() => {
  cleanup()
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
