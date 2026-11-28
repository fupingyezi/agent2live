import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentRunStatus } from '@agent2live/contracts'
import type { PersistedAgentEvent } from '../contracts'
import { defineTool, type ToolHandle, type ToolSideEffect } from '../tools/definition'
import { classifyInterruption, toolSideEffects } from './classify'

function event(seq: number, kind: PersistedAgentEvent['kind'], payload: unknown): PersistedAgentEvent {
  return {
    schemaVersion: 'agent-chunk/1',
    eventId: `aevt_${seq}`,
    runId: 'arun_1',
    parentRunId: null,
    seq,
    emittedAt: 1000 + seq,
    eventHash: 'a'.repeat(64),
    kind,
    payload
  }
}

function requested(seq: number, callId: string, toolId: string): PersistedAgentEvent {
  return event(seq, 'tool.call.requested', {
    kind: 'tool.call.requested',
    call: { id: callId, name: toolId, argumentsJson: '{}' }
  })
}

function started(seq: number, callId: string): PersistedAgentEvent {
  return event(seq, 'tool.call.started', { kind: 'tool.call.started', callId })
}

function completed(seq: number, callId: string): PersistedAgentEvent {
  return event(seq, 'tool.call.completed', { kind: 'tool.call.completed', callId })
}

function resolver(entries: Record<string, ToolSideEffect>) {
  return (toolId: string) => entries[toolId] ?? null
}

function classify(
  status: AgentRunStatus,
  events: PersistedAgentEvent[],
  entries: Record<string, ToolSideEffect> = {}
) {
  return classifyInterruption({ status, events, sideEffectOf: resolver(entries) })
}

function thrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

function tool(id: string, sideEffect: ToolSideEffect): ToolHandle {
  return defineTool(
    {
      id,
      version: '1.0.0',
      description: id,
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect,
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe'
    },
    async () => ({})
  )
}

describe('classifyInterruption', () => {
  it('keeps waiting states that resumes from external input', () => {
    expect(classify('waiting_user', [])).toBe('waiting_user')
    expect(classify('waiting_child', [])).toBe('waiting_child')
  })

  it('marks waiting_approval unknown even when the last call was read-only', () => {
    const events = [requested(1, 'c1', 'docs.read'), started(2, 'c1')]
    expect(classify('waiting_approval', events, { 'docs.read': 'read' })).toBe('unknown_outcome')
  })

  it('resumes queued and running runs with no in-flight calls', () => {
    expect(classify('queued', [])).toBe('resume')
    expect(classify('running', [])).toBe('resume')
    const settled = [requested(1, 'c1', 'docs.read'), started(2, 'c1'), completed(3, 'c1')]
    expect(classify('running', settled, { 'docs.read': 'read' })).toBe('resume')
  })

  it('ignores requests that never started', () => {
    const events = [requested(1, 'c1', 'docs.write')]
    expect(classify('running', events, { 'docs.write': 'workspace-write' })).toBe('resume')
  })

  it('pairs started and completed events in stream order', () => {
    const sideEffecting = [
      requested(1, 'c1', 'docs.read'),
      started(2, 'c1'),
      completed(3, 'c1'),
      requested(4, 'c2', 'docs.write'),
      started(5, 'c2')
    ]
    expect(classify('running', sideEffecting, { 'docs.read': 'read', 'docs.write': 'workspace-write' })).toBe(
      'unknown_outcome'
    )
    const readOnly = [
      requested(1, 'c1', 'docs.read'),
      started(2, 'c1'),
      completed(3, 'c1'),
      requested(4, 'c2', 'math.eval'),
      started(5, 'c2')
    ]
    expect(classify('running', readOnly, { 'docs.read': 'read', 'math.eval': 'none' })).toBe('resume')
  })

  it('does not let an orphan completed mask a later started call', () => {
    const sideEffecting = [completed(1, 'c1'), requested(2, 'c1', 'docs.write'), started(3, 'c1')]
    expect(classify('running', sideEffecting, { 'docs.write': 'workspace-write' })).toBe('unknown_outcome')
    const readOnly = [completed(1, 'c1'), requested(2, 'c1', 'docs.read'), started(3, 'c1')]
    expect(classify('running', readOnly, { 'docs.read': 'read' })).toBe('resume')
  })

  it('resumes when every in-flight call is read-only', () => {
    const events = [
      requested(1, 'c1', 'docs.read'),
      started(2, 'c1'),
      requested(3, 'c2', 'math.eval'),
      started(4, 'c2')
    ]
    expect(classify('running', events, { 'docs.read': 'read', 'math.eval': 'none' })).toBe('resume')
  })

  it('marks every side-effecting kind as unknown', () => {
    for (const sideEffect of ['proposal', 'workspace-write', 'external'] as const) {
      const events = [requested(1, 'c1', 'docs.write'), started(2, 'c1')]
      expect(classify('running', events, { 'docs.write': sideEffect })).toBe('unknown_outcome')
    }
  })

  it('examines every in-flight call instead of only the last started', () => {
    const events = [
      requested(1, 'c1', 'docs.write'),
      started(2, 'c1'),
      requested(3, 'c2', 'docs.read'),
      started(4, 'c2')
    ]
    expect(classify('running', events, { 'docs.write': 'workspace-write', 'docs.read': 'read' })).toBe(
      'unknown_outcome'
    )
  })

  it('fails closed for calls whose tool identity cannot be resolved', () => {
    const noRequest = [started(1, 'c1')]
    expect(classify('running', noRequest, {})).toBe('unknown_outcome')
    const noCallId = [event(1, 'tool.call.started', { kind: 'tool.call.started' })]
    expect(classify('running', noCallId, {})).toBe('unknown_outcome')
    const unknownTool = [requested(1, 'c1', 'docs.write'), started(2, 'c1')]
    expect(classify('running', unknownTool, {})).toBe('unknown_outcome')
  })

  it('rejects terminal statuses as an internal misuse', () => {
    for (const status of ['completed', 'failed', 'cancelled', 'unknown_outcome'] as const) {
      expect(thrown(() => classify(status, []))).toMatchObject({
        code: 'AGENT_STATE_TRANSITION_INVALID',
        details: { reason: 'TERMINAL_STATUS', status }
      })
    }
  })

  it('keeps the interruption table unchanged for expired leases', () => {
    const events = [requested(1, 'c1', 'docs.write'), started(2, 'c1')]
    expect(
      classifyInterruption({
        status: 'running',
        events,
        sideEffectOf: resolver({ 'docs.write': 'workspace-write' }),
        leaseExpired: true
      })
    ).toBe('unknown_outcome')
    expect(
      classifyInterruption({
        status: 'waiting_user',
        events: [],
        sideEffectOf: resolver({}),
        leaseExpired: true
      })
    ).toBe('waiting_user')
    expect(
      classifyInterruption({
        status: 'running',
        events: [],
        sideEffectOf: resolver({}),
        leaseExpired: true
      })
    ).toBe('resume')
  })
})

describe('toolSideEffects', () => {
  it('maps registered handles to their declared side effects', () => {
    const sideEffectOf = toolSideEffects([
      tool('docs.read', 'read'),
      tool('math.eval', 'none'),
      tool('psd.patch', 'workspace-write')
    ])
    expect(sideEffectOf('docs.read')).toBe('read')
    expect(sideEffectOf('math.eval')).toBe('none')
    expect(sideEffectOf('psd.patch')).toBe('workspace-write')
  })

  it('returns null for unknown ids and handles without internals', () => {
    const foreign: ToolHandle = { id: 'foreign.tool', version: '1.0.0' }
    const sideEffectOf = toolSideEffects([foreign])
    expect(sideEffectOf('foreign.tool')).toBeNull()
    expect(sideEffectOf('missing')).toBeNull()
  })
})
