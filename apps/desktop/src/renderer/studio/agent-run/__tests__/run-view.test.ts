import { describe, expect, it } from 'vitest'
import type { AgentRunStreamItem } from '@studio/api'
import { buildAgentRunView } from '../run-view'

let seq = 0

function durable(kind: string, payload: unknown, emittedAt: number): AgentRunStreamItem {
  seq += 1
  return {
    kind: 'durable',
    event: {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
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

function toolCall(id: string, name: string, args: Record<string, unknown>): AgentRunStreamItem {
  return durable(
    'tool.call.requested',
    { kind: 'tool.call.requested', call: { id, name, argumentsJson: JSON.stringify(args) } },
    10
  )
}

function toolResult(id: string, result: unknown, at = 20): AgentRunStreamItem {
  return durable('tool.result', { kind: 'tool.result', callId: id, result }, at)
}

describe('buildAgentRunView', () => {
  it('groups adjacent tools and separates the group title from its counts', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_1', 'document.read', {}),
      toolResult('call_1', { ok: true, output: { summary: 'ok' } }, 12),
      toolCall('call_2', 'layer.locate', { query: '左眼' }),
      toolResult('call_2', { ok: true, output: { summary: '找到 1 个' } }, 14)
    ]

    const view = buildAgentRunView({
      events,
      density: 'standard',
      terminal: false,
      now: 1_000
    })

    expect(view.rows).toHaveLength(1)
    expect(view.rows[0]).toMatchObject({
      label: '运行了 2 步',
      detail: '读取 1 · 定位 1',
      status: 'settled'
    })
    expect(view.rows[0]?.children?.map((row) => row.label)).toEqual(['读取文档', '定位图层 · 左眼'])
  })

  it('starts a new process group after a visible assistant reply', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_1', 'document.read', {}),
      toolResult('call_1', { ok: true, output: { summary: 'ok' } }, 12),
      durable(
        'assistant.message',
        { kind: 'assistant.message', text: '继续处理', toolCalls: [], stepIndex: 2 },
        15
      ),
      toolCall('call_2', 'layer.preview', {}),
      toolResult('call_2', { ok: true, output: { summary: '预览已生成' } }, 17)
    ]

    const view = buildAgentRunView({
      events,
      density: 'standard',
      terminal: false,
      now: 1_000
    })

    expect(view.rows.map((row) => row.label)).toEqual(['读取文档', '生成预览'])
  })

  it('hides secondary detail in compact density', () => {
    const events: AgentRunStreamItem[] = [
      toolCall('call_1', 'image.generate', { layerName: '头发' }),
      toolResult('call_1', { ok: true, output: { summary: '3 张候选' } }, 12)
    ]

    const view = buildAgentRunView({
      events,
      density: 'compact',
      terminal: true,
      now: 1_000
    })

    expect(view.rows[0]).toMatchObject({ label: '生成图片 · 头发' })
    expect(view.rows[0]?.detail).toBeUndefined()
    expect(view.rows[0]?.body).toBeUndefined()
  })

  it('expands a running group in standard and a settled group in verbose', () => {
    const running: AgentRunStreamItem[] = [
      toolCall('call_1', 'document.read', {}),
      toolResult('call_1', { ok: true, output: { summary: 'ok' } }, 12),
      toolCall('call_2', 'layer.locate', { query: '左眼' })
    ]
    const settled: AgentRunStreamItem[] = [
      toolCall('call_1', 'document.read', {}),
      toolResult('call_1', { ok: true, output: { summary: 'ok' } }, 12),
      toolCall('call_2', 'layer.locate', { query: '左眼' }),
      toolResult('call_2', { ok: true, output: { summary: '找到 1 个' } }, 14)
    ]

    expect(
      buildAgentRunView({ events: running, density: 'standard', terminal: false, now: 1_000 }).rows[0]
        ?.defaultOpen
    ).toBe(true)
    expect(
      buildAgentRunView({ events: settled, density: 'standard', terminal: true, now: 1_000 }).rows[0]
        ?.defaultOpen
    ).toBe(false)
    expect(
      buildAgentRunView({ events: settled, density: 'verbose', terminal: true, now: 1_000 }).rows[0]
        ?.defaultOpen
    ).toBe(true)
  })
})
