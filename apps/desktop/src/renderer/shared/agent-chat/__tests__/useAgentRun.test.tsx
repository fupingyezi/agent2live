// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentRunDto } from '../api'
import { ACTIVE_RUN_REFETCH_MS, useAgentRun } from '../hooks'

const api = vi.hoisted(() => ({
  getAgentRun: vi.fn(),
  getAgentRunHistory: vi.fn(),
  streamAgentRun: vi.fn()
}))

vi.mock('../api', () => ({
  getAgentRun: api.getAgentRun,
  getAgentRunHistory: api.getAgentRunHistory,
  SSE_BACKOFF_MS: [1000],
  streamAgentRun: api.streamAgentRun,
  queryKeys: {
    agentRun: (id: string) => ['agent-runs', id],
    agentRunCursor: (id: string) => ['agent-runs', id, 'cursor']
  }
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  api.getAgentRun.mockReset()
  api.getAgentRunHistory.mockReset().mockResolvedValue([])
  api.streamAgentRun.mockReset().mockImplementation(() => new Promise<void>(() => undefined))
})

function makeRun(status: AgentRunDto['status']): AgentRunDto {
  return {
    id: 'run_1',
    definitionId: 'live2d.preparation.board_prompt',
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

function createClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function renderRun(client: QueryClient = createClient()) {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const rendered = renderHook(() => useAgentRun('run_1'), { wrapper })
  return { ...rendered, client }
}

function historyEvent(seq: number): {
  schemaVersion: 'agent-chunk/2'
  eventId: string
  runId: string
  parentRunId: null
  seq: number
  kind: string
  emittedAt: number
  eventHash: string
  payload: unknown
  surfaceOp: 'none'
} {
  return {
    schemaVersion: 'agent-chunk/2',
    eventId: `event_${String(seq)}`,
    runId: 'run_1',
    parentRunId: null,
    seq,
    kind: 'status',
    emittedAt: seq,
    eventHash: (seq === 1 ? 'h' : 'i').repeat(64),
    payload: { kind: 'status', phase: 'thinking' },
    surfaceOp: 'none'
  }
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

  it('loads durable history before subscribing from the last historical sequence', async () => {
    const history = [historyEvent(1), historyEvent(2)]
    api.getAgentRun.mockResolvedValue(makeRun('completed'))
    api.getAgentRunHistory.mockResolvedValue(history)
    api.streamAgentRun.mockImplementation(
      async (_runId: string, after: number, emit: (item: unknown) => void) => {
        expect(after).toBe(2)
        emit({ kind: 'finished', runId: 'run_1', status: 'completed' })
      }
    )

    const { result, client } = renderRun()

    await waitFor(() => expect(result.current.events).toHaveLength(2))
    expect(result.current.events.map((item) => item.kind)).toEqual(['durable', 'durable'])
    expect(result.current.status).toBe('finished')
    expect(client.getQueryData(['agent-runs', 'run_1', 'cursor'])).toEqual({
      runId: 'run_1',
      lastSeq: 2,
      lastHash: 'i'.repeat(64)
    })
  })

  it('resumes from the persisted cursor when history fails', async () => {
    const client = createClient()
    client.setQueryData(['agent-runs', 'run_1', 'cursor'], {
      runId: 'run_1',
      lastSeq: 4,
      lastHash: 'c'.repeat(64)
    })
    api.getAgentRun.mockResolvedValue(makeRun('running'))
    api.getAgentRunHistory.mockRejectedValue(new Error('history unavailable'))
    let requestedAfter: number | null = null
    api.streamAgentRun.mockImplementation(async (_runId: string, after: number) => {
      requestedAfter = after
      await new Promise<void>(() => undefined)
    })

    renderRun(client)

    await waitFor(() => expect(requestedAfter).toBe(4))
  })

  it('restores the cursor on remount instead of replaying from zero', async () => {
    const client = createClient()
    api.getAgentRun.mockResolvedValue(makeRun('completed'))
    api.getAgentRunHistory
      .mockResolvedValueOnce([historyEvent(1), historyEvent(2)])
      .mockRejectedValue(new Error('history unavailable'))
    const requestedAfters: number[] = []
    api.streamAgentRun.mockImplementation(async (_runId: string, after: number) => {
      requestedAfters.push(after)
      await new Promise<void>(() => undefined)
    })

    const first = renderRun(client)
    await waitFor(() => expect(requestedAfters).toEqual([2]))
    expect(client.getQueryData(['agent-runs', 'run_1', 'cursor'])).toEqual({
      runId: 'run_1',
      lastSeq: 2,
      lastHash: 'i'.repeat(64)
    })
    first.unmount()

    const second = renderRun(client)
    await waitFor(() => expect(requestedAfters).toEqual([2, 2]))
    second.unmount()
  })
})
