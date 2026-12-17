import { describe, expect, it } from 'vitest'
import type { AgentRunStreamItem } from '@studio/api'
import { projectRunNodes } from '../run-nodes'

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

function toolCall(id: string, name: string, args: Record<string, unknown>, at = 10): AgentRunStreamItem {
  return durable(
    'tool.call.requested',
    { kind: 'tool.call.requested', call: { id, name, argumentsJson: JSON.stringify(args) } },
    at
  )
}

function toolResult(id: string, result: unknown, at = 20): AgentRunStreamItem {
  return durable('tool.result', { kind: 'tool.result', callId: id, result }, at)
}

describe('projectRunNodes', () => {
  it('merges live deltas and the durable reply under one stable assistant key', () => {
    const events: AgentRunStreamItem[] = [
      live('status', { kind: 'status', phase: 'thinking', stepIndex: 1 }, 1),
      ...Array.from({ length: 50 }, (_, index) =>
        live('message.delta', { kind: 'message.delta', text: '片段', stepIndex: 1 }, 2 + index)
      ),
      durable(
        'assistant.message',
        { kind: 'assistant.message', text: '完整回复', toolCalls: [], stepIndex: 1 },
        60
      )
    ]

    const nodes = projectRunNodes(events)

    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({
      key: 'assistant:1',
      kind: 'assistant',
      phase: 'settled',
      body: '完整回复'
    })
  })

  it('does not keep an empty durable assistant node', () => {
    const events: AgentRunStreamItem[] = [
      live('status', { kind: 'status', phase: 'thinking', stepIndex: 1 }, 1),
      durable('assistant.message', { kind: 'assistant.message', text: '', toolCalls: [], stepIndex: 1 }, 2)
    ]

    expect(projectRunNodes(events)).toEqual([])
  })

  it('switches a tool title to completed after its result arrives', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_1', 'document.read', { documentKind: '图层文档' }),
      durable('tool.call.started', { kind: 'tool.call.started', callId: 'call_1' }, 11),
      toolResult('call_1', { ok: true, output: { summary: '共 12 个图层' } }, 12)
    ]

    expect(projectRunNodes(events)[0]).toMatchObject({
      key: 'tool:call_1',
      phase: 'settled',
      title: '读取文档 · 图层文档',
      detail: '共 12 个图层'
    })
  })

  it('keeps a result readable when the request is outside the replay window', () => {
    const nodes = projectRunNodes([
      toolResult('call_unknown', { ok: false, code: 'TOOL_FAILED', detail: '文件不可读' }, 20)
    ])

    expect(nodes[0]).toMatchObject({
      key: 'tool:call_unknown',
      kind: 'tool',
      phase: 'failed',
      title: '工具 call_unknown',
      detail: '失败 · TOOL_FAILED（文件不可读）'
    })
  })

  it('projects pipeline stage events into keyed stage nodes', () => {
    const events: AgentRunStreamItem[] = [
      durable('pipeline.stage.started', { kind: 'pipeline.stage.started', stageId: 'analyze' }, 10),
      durable(
        'pipeline.stage.completed',
        {
          kind: 'pipeline.stage.completed',
          stageId: 'analyze',
          status: 'completed',
          children: [
            {
              slotId: 'slot.a',
              childRunId: 'run_a',
              definitionId: 'test.child',
              definitionVersion: '1.0.0',
              status: 'completed',
              resultHash: null,
              errorCode: null
            }
          ]
        },
        20
      )
    ]

    const nodes = projectRunNodes(events)

    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({
      key: 'stage:analyze',
      kind: 'stage',
      phase: 'settled',
      title: '阶段 · analyze',
      detail: '1 个子任务'
    })
  })

  it('keeps silent internal tools out of the timeline after their result arrives', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_internal', 'agent.tool_result.read', { callId: 'call_1' }),
      toolResult('call_internal', { ok: true, output: { content: 'large result' } }, 20)
    ]

    expect(projectRunNodes(events)).toEqual([])
  })
})
