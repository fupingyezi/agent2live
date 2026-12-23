// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import type { AgentRunStreamItem } from '@studio/api'

const hookState = vi.hoisted(() => ({
  useAgentRun: vi.fn()
}))

vi.mock('@renderer/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/shared')>()),
  useAgentRun: hookState.useAgentRun
}))

import { useWorkbenchAgentRun } from '../useWorkbenchAgentRun'

function statusEvent(phase: string, progress?: number): AgentRunStreamItem {
  return {
    kind: 'live',
    event: {
      runId: 'run_1',
      kind: 'status',
      payload: {
        kind: 'status',
        phase,
        ...(progress === undefined ? {} : { progress })
      },
      emittedAt: 1
    }
  }
}

beforeEach(() => {
  hookState.useAgentRun.mockReset()
})

describe('useWorkbenchAgentRun', () => {
  it('does not invent progress from legacy status phases', () => {
    hookState.useAgentRun.mockReturnValue({
      run: { id: 'run_1', status: 'running' },
      events: [statusEvent('thinking')],
      status: 'streaming',
      error: null
    })
    const { result } = renderHook(() => useWorkbenchAgentRun('run_1'))
    expect(result.current.progress).toBeNull()
    expect(result.current.streamStatus).toBe('streaming')
    expect(result.current.events).toHaveLength(1)
  })

  it('exposes explicit numeric progress and stream reconnect state', () => {
    hookState.useAgentRun.mockReturnValue({
      run: { id: 'run_1', status: 'running' },
      events: [statusEvent('thinking', 42)],
      status: 'reconnecting',
      error: null
    })
    const { result } = renderHook(() => useWorkbenchAgentRun('run_1'))
    expect(result.current.progress).toBe(42)
    expect(result.current.streamStatus).toBe('reconnecting')
  })

  it('returns a null run while the query is loading', () => {
    hookState.useAgentRun.mockReturnValue({
      run: undefined,
      events: [],
      status: 'connecting',
      error: null
    })
    const { result } = renderHook(() => useWorkbenchAgentRun('run_1'))
    expect(result.current).toMatchObject({ run: null, progress: null, streamStatus: 'connecting' })
  })
})
