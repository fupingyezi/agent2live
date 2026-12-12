import { describe, expect, it } from 'vitest'
import type { AgentRunStreamItem } from '@studio/api'
import { projectRunLedger } from '../run-ledger'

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

describe('projectRunLedger', () => {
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

    const nodes = projectRunLedger(events)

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

    expect(projectRunLedger(events)).toEqual([])
  })

  it('switches a tool title to completed after its result arrives', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_1', 'document.read', { documentKind: '图层文档' }),
      durable('tool.call.started', { kind: 'tool.call.started', callId: 'call_1' }, 11),
      toolResult('call_1', { ok: true, output: { summary: '共 12 个图层' } }, 12)
    ]

    expect(projectRunLedger(events)[0]).toMatchObject({
      key: 'tool:call_1',
      phase: 'settled',
      title: '读取文档 · 图层文档',
      detail: '共 12 个图层'
    })
  })

  it('keeps a result readable when the request is outside the replay window', () => {
    const nodes = projectRunLedger([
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

  it('attaches the dispatch result to the dispatch node instead of adding a child row', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_dispatch', 'orchestration.dispatch', {
        definitionId: 'live2d.psd.split',
        label: '生成 PSD 分层',
        task: '按角色结构拆成四层。',
        context: { documentId: 'doc_1' }
      }),
      toolResult(
        'call_dispatch',
        {
          ok: true,
          output: {
            childRunId: 'run_child',
            definitionId: 'live2d.psd.split',
            status: 'completed',
            durationMs: 4_200,
            errorCode: null
          }
        },
        30
      )
    ]

    const nodes = projectRunLedger(events)

    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({
      key: 'tool:call_dispatch',
      kind: 'dispatch',
      phase: 'settled',
      title: '生成 PSD 分层',
      detail: '完成 · 4.2s'
    })
  })

  it('keeps silent internal tools out of the ledger after their result arrives', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_internal', 'agent.tool_result.read', { callId: 'call_1' }),
      toolResult('call_internal', { ok: true, output: { content: 'large result' } }, 20)
    ]

    expect(projectRunLedger(events)).toEqual([])
  })
})
