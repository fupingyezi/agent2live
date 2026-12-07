// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentRunDto } from '@studio/api'
import { ACTIVE_RUN_REFETCH_MS, useAgentRun } from './useAgentRun'

const api = vi.hoisted(() => ({
  getAgentRun: vi.fn(),
  streamAgentRun: vi.fn()
}))

vi.mock('@studio/api', () => ({
  getAgentRun: api.getAgentRun,
  streamAgentRun: api.streamAgentRun,
  queryKeys: {
    agentRun: (id: string) => ['agent-runs', id]
  }
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  api.getAgentRun.mockReset()
  api.streamAgentRun.mockReset().mockImplementation(() => new Promise<void>(() => undefined))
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
  it('refetches while the run is non-terminal', async () => {
    api.getAgentRun.mockResolvedValueOnce(makeRun('running')).mockResolvedValue(makeRun('waiting_user'))

    const { result } = renderRun()

    await waitFor(() => expect(result.current.run?.status).toBe('running'))
    await waitFor(() => expect(result.current.run?.status).toBe('waiting_user'), {
      timeout: ACTIVE_RUN_REFETCH_MS * 2 + 1000
    })
    expect(api.getAgentRun.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('stops refetching once the run is terminal', async () => {
    api.getAgentRun.mockResolvedValue(makeRun('completed'))

    const { result } = renderRun()

    await waitFor(() => expect(result.current.run?.status).toBe('completed'))
    await new Promise((resolve) => setTimeout(resolve, ACTIVE_RUN_REFETCH_MS + 500))
    expect(api.getAgentRun).toHaveBeenCalledTimes(1)
  })

  it('coalesces live items into the next animation frame', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    api.getAgentRun.mockResolvedValue(makeRun('running'))
    api.streamAgentRun.mockImplementation(
      async (_runId: string, _after: number, emit: (item: unknown) => void) => {
        emit({
          kind: 'live',
          event: {
            runId: 'run_1',
            kind: 'message.delta',
            payload: { text: 'A', stepIndex: 1 },
            emittedAt: 1
          }
        })
        emit({
          kind: 'live',
          event: {
            runId: 'run_1',
            kind: 'message.delta',
            payload: { text: 'B', stepIndex: 1 },
            emittedAt: 2
          }
        })
        await new Promise<void>(() => undefined)
      }
    )

    const { result } = renderRun()

    await waitFor(() => expect(frames).toHaveLength(1))
    expect(result.current.events).toHaveLength(0)
    frames[0]?.(0)

    await waitFor(() => expect(result.current.events).toHaveLength(2))
  })
})
