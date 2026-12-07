import { describe, expect, it } from 'vitest'
import type { AgentRunStreamItem } from '@studio/api'
import { projectRunTasks } from './run-tasks'

let seq = 0

function durable(kind: string, payload: unknown, emittedAt: number): AgentRunStreamItem {
  seq += 1
  return {
    kind: 'durable',
    event: {
      schemaVersion: 'agent-chunk/1',
      eventId: `event_${String(seq)}`,
      runId: 'run_1',
      parentRunId: null,
      seq,
      kind,
      emittedAt,
      eventHash: 'h'.repeat(64),
      payload
    }
  }
}

function live(kind: string, payload: unknown, emittedAt: number): AgentRunStreamItem {
  return { kind: 'live', event: { runId: 'run_1', kind, payload, emittedAt } }
}

describe('projectRunTasks', () => {
  it('collapses one streamed model turn into a single task', () => {
    const events: AgentRunStreamItem[] = [
      live('status', { kind: 'status', phase: 'thinking', stepIndex: 1 }, 10),
      ...Array.from({ length: 100 }, (_, index) =>
        live('message.delta', { kind: 'message.delta', text: '好', stepIndex: 1 }, 11 + index)
      ),
      durable(
        'assistant.message',
        { kind: 'assistant.message', text: '好'.repeat(100), toolCalls: [], stepIndex: 1 },
        120
      )
    ]

    const tasks = projectRunTasks(events)

    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      kind: 'model',
      label: '模型回复',
      status: 'completed',
      startedAt: 10,
      endedAt: 120,
      content: '好'.repeat(100)
    })
  })

  it('merges a tool lifecycle into one task keyed by call id', () => {
    const events: AgentRunStreamItem[] = [
      durable(
        'tool.call.requested',
        {
          kind: 'tool.call.requested',
          call: { id: 'call_1', name: 'document.read', argumentsJson: '{}' }
        },
        10
      ),
      durable(
        'tool.call.prepared',
        { kind: 'tool.call.prepared', callId: 'call_1', inputHash: 'i', schemaHash: 's' },
        11
      ),
      durable(
        'tool.call.decided',
        { kind: 'tool.call.decided', callId: 'call_1', outcome: 'allow', rule: 'default' },
        12
      ),
      durable('tool.call.started', { kind: 'tool.call.started', callId: 'call_1' }, 13),
      durable('tool.call.completed', { kind: 'tool.call.completed', callId: 'call_1' }, 14),
      durable(
        'tool.result',
        { kind: 'tool.result', callId: 'call_1', result: { ok: true, output: { layerCount: 3 } } },
        15
      )
    ]

    const tasks = projectRunTasks(events)

    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      kind: 'tool',
      label: '读取图层文档',
      status: 'completed',
      startedAt: 10,
      endedAt: 15
    })
    expect(tasks[0]?.content).toContain('layerCount')
  })

  it('marks a denied tool call as an error', () => {
    const events: AgentRunStreamItem[] = [
      durable(
        'tool.call.requested',
        {
          kind: 'tool.call.requested',
          call: { id: 'call_1', name: 'layer.generate_asset', argumentsJson: '{}' }
        },
        10
      ),
      durable(
        'tool.call.decided',
        { kind: 'tool.call.decided', callId: 'call_1', outcome: 'deny', rule: 'approval' },
        11
      )
    ]

    const tasks = projectRunTasks(events)

    expect(tasks[0]).toMatchObject({ label: '生成像素', status: 'error', endedAt: 11 })
  })

  it('backfills task content from the assistant message after a reconnect', () => {
    const events: AgentRunStreamItem[] = [
      durable(
        'assistant.message',
        { kind: 'assistant.message', text: '{"summary":"已拆分为前后裙"}', toolCalls: [], stepIndex: 2 },
        20
      )
    ]

    const tasks = projectRunTasks(events)

    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.content).toContain('已拆分为前后裙')
  })

  it('prefers the durable assistant message over the streamed fragments', () => {
    const events: AgentRunStreamItem[] = [
      live('status', { kind: 'status', phase: 'thinking', stepIndex: 1 }, 10),
      live('message.delta', { kind: 'message.delta', text: '片段一 ', stepIndex: 1 }, 11),
      live('message.delta', { kind: 'message.delta', text: '片段二', stepIndex: 1 }, 12),
      durable(
        'assistant.message',
        {
          kind: 'assistant.message',
          text: '完整回复 https://example.com/abcdef',
          toolCalls: [],
          stepIndex: 1
        },
        13
      )
    ]

    const tasks = projectRunTasks(events)

    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.content).toBe('完整回复 [url]')
  })

  it('buckets legacy live events without a step index by arrival order', () => {
    const events: AgentRunStreamItem[] = [
      live('status', { kind: 'status', phase: 'thinking' }, 10),
      live('message.delta', { kind: 'message.delta', text: '旧 ' }, 11),
      live('message.delta', { kind: 'message.delta', text: '协议' }, 12),
      durable('assistant.message', { kind: 'assistant.message', text: '', toolCalls: [] }, 13)
    ]

    const tasks = projectRunTasks(events)

    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.content).toBe('旧 协议')
  })
})
