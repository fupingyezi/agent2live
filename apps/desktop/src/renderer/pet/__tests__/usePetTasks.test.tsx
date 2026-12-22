// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeStreamOptions {
  onEvent: (event: Record<string, unknown>) => void
  onStatus?: (status: string) => void
}

const streams = vi.hoisted(() => ({
  created: [] as Array<{ options: FakeStreamOptions; started: boolean; stopped: boolean }>
}))

const api = vi.hoisted(() => ({
  getPetTasks: vi.fn(),
  getPetMonitorSettings: vi.fn(),
  patchPetMonitorSettings: vi.fn()
}))

vi.mock('@renderer/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/shared')>()
  class FakeServerEventStream {
    readonly options: FakeStreamOptions
    started = false
    stopped = false

    constructor(options: FakeStreamOptions) {
      this.options = options
      streams.created.push(this)
    }

    start(): void {
      this.started = true
    }

    stop(): void {
      this.stopped = true
    }
  }
  return { ...actual, ServerEventStream: FakeServerEventStream }
})

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  ...api
}))

import { usePetTasks } from '../hooks'

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function completionEvent(
  overrides: Partial<{
    seq: number
    source: string
    externalRunId: string
    createdAt: number
    petId: string
  }> = {}
): Record<string, unknown> {
  const source = overrides.source ?? 'claude'
  const externalRunId = overrides.externalRunId ?? 'run_1'
  return {
    schemaVersion: 'event/1',
    seq: overrides.seq ?? 1,
    type: 'pet.task.completed',
    scope: { kind: 'pet', id: overrides.petId ?? 'pet_1' },
    payload: { source, externalRunId, projectLabel: 'agent2live' },
    requestId: null,
    traceId: null,
    createdAt: overrides.createdAt ?? Date.now() + 1
  }
}

beforeEach(() => {
  streams.created.length = 0
  api.getPetTasks.mockReset().mockResolvedValue({ available: true, items: [], sources: [] })
  api.getPetMonitorSettings.mockReset().mockResolvedValue({
    petId: 'pet_1',
    statusBarEnabled: true,
    completeAlertEnabled: true,
    rowVersion: 1,
    updatedAt: '2026-12-22T00:00:00.000Z'
  })
  api.patchPetMonitorSettings.mockReset()
  Object.defineProperty(window, 'agent2live', {
    configurable: true,
    value: { getLocalServiceInfo: vi.fn() }
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('usePetTasks event handling', () => {
  it('deduplicates completions by source and run and skips replayed history', async () => {
    const { result } = renderHook(() => usePetTasks('pet_1'), { wrapper })
    await waitFor(() => expect(api.getPetTasks).toHaveBeenCalledWith('pet_1', expect.anything()))
    const stream = streams.created[0]!
    expect(stream.started).toBe(true)
    act(() => {
      stream.options.onStatus?.('open')
    })
    act(() => {
      stream.options.onEvent(completionEvent({ createdAt: Date.now() - 10_000 }))
    })
    expect(result.current.completions).toHaveLength(0)
    act(() => {
      stream.options.onEvent(completionEvent({ seq: 2 }))
      stream.options.onEvent(completionEvent({ seq: 3 }))
      stream.options.onEvent(completionEvent({ seq: 4, externalRunId: 'run_2' }))
    })
    expect(result.current.completions.map((item) => item.id)).toEqual(['claude:run_1', 'claude:run_2'])
  })

  it('ignores missed completions replayed on reconnect and accepts live ones', async () => {
    const { result } = renderHook(() => usePetTasks('pet_1'), { wrapper })
    await waitFor(() => expect(streams.created).toHaveLength(1))
    const stream = streams.created[0]!
    act(() => {
      stream.options.onStatus?.('open')
    })
    const reconnectedAt = Date.now() + 5
    await new Promise((resolve) => setTimeout(resolve, 10))
    act(() => {
      stream.options.onStatus?.('open')
    })
    act(() => {
      stream.options.onEvent(completionEvent({ createdAt: reconnectedAt - 1, externalRunId: 'missed' }))
    })
    expect(result.current.completions).toHaveLength(0)
    act(() => {
      stream.options.onEvent(completionEvent({ createdAt: Date.now() + 1, externalRunId: 'live' }))
    })
    expect(result.current.completions.map((item) => item.id)).toEqual(['claude:live'])
  })
})

describe('usePetTasks refresh behavior', () => {
  it('clears completions and restarts the stream when the pet changes', async () => {
    const { result, rerender } = renderHook(({ petId }) => usePetTasks(petId), {
      wrapper,
      initialProps: { petId: 'pet_1' }
    })
    await waitFor(() => expect(streams.created).toHaveLength(1))
    const first = streams.created[0]!
    act(() => {
      first.options.onStatus?.('open')
      first.options.onEvent(completionEvent({ createdAt: Date.now() + 1 }))
    })
    expect(result.current.completions).toHaveLength(1)
    rerender({ petId: 'pet_2' })
    await waitFor(() => expect(streams.created).toHaveLength(2))
    expect(first.stopped).toBe(true)
    expect(result.current.completions).toHaveLength(0)
  })

  it('schedules a refresh at the nearest task expiry', async () => {
    api.getPetTasks.mockResolvedValue({
      available: true,
      items: [
        {
          id: 'extt_1',
          source: 'claude',
          externalRunId: 'run_1',
          eventId: 'evt_1',
          projectLabel: 'agent2live',
          activityLabel: null,
          status: 'working',
          startedAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
          durationMs: 0,
          completedAt: null,
          expiresInMs: 50,
          rowVersion: 1
        }
      ],
      sources: []
    })
    const { result } = renderHook(() => usePetTasks('pet_1'), { wrapper })
    await waitFor(() => expect(result.current.items).toHaveLength(1))
    const initialCalls = api.getPetTasks.mock.calls.length
    await waitFor(() => expect(api.getPetTasks.mock.calls.length).toBeGreaterThan(initialCalls), {
      timeout: 2_000
    })
  })
})
