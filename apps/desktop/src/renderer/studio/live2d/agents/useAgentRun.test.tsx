// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentRunDto } from '../api/types'
import { ACTIVE_RUN_REFETCH_MS, useAgentRun } from './useAgentRun'

const queryApi = vi.hoisted(() => ({
  getAgentRun: vi.fn()
}))

vi.mock('../api/queries', () => queryApi)

vi.mock('@studio/api', () => ({
  streamAgentRun: vi.fn(() => new Promise<void>(() => undefined)),
  queryKeys: { live2dRoot: 'live2d' }
}))

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  queryApi.getAgentRun.mockReset()
})

function makeRun(status: AgentRunDto['status']): AgentRunDto {
  return {
    id: 'run_1',
    definitionId: 'live2d.preparation.audit.model',
    definitionVersion: '1.0.0',
    scope: { kind: 'live2dDocument', id: 'doc_1' },
    status,
    inputHash: 'a'.repeat(64),
    output: null,
    errorCode: null,
    createdAt: '2026-11-27T08:00:00.000Z',
    finishedAt: null
  }
}

function renderRun() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return renderHook(() => useAgentRun('run_1'), { wrapper })
}

describe('useAgentRun', () => {
  it('refetches while the run is non-terminal so waiting states appear without a durable event', async () => {
    queryApi.getAgentRun.mockResolvedValueOnce(makeRun('running')).mockResolvedValue(makeRun('waiting_user'))

    const { result } = renderRun()

    await waitFor(() => {
      expect(result.current.run?.status).toBe('running')
    })
    await waitFor(
      () => {
        expect(result.current.run?.status).toBe('waiting_user')
      },
      { timeout: ACTIVE_RUN_REFETCH_MS * 2 + 1000 }
    )
    expect(queryApi.getAgentRun.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('stops refetching once the run is terminal', async () => {
    queryApi.getAgentRun.mockResolvedValue(makeRun('completed'))

    const { result } = renderRun()

    await waitFor(() => {
      expect(result.current.run?.status).toBe('completed')
    })
    await new Promise((resolve) => setTimeout(resolve, ACTIVE_RUN_REFETCH_MS + 500))
    expect(queryApi.getAgentRun).toHaveBeenCalledTimes(1)
  })
})
