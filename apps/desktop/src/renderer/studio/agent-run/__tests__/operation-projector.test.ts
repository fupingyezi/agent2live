import { describe, expect, it } from 'vitest'
import type { AgentOperationDto } from '@agent2live/contracts'
import type { AgentRunStreamItem } from '@studio/api'
import { buildAgentRunView } from '../run-view'

let seq = 0

function durable(kind: string, payload: unknown, emittedAt = 10): AgentRunStreamItem {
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

function live(kind: string, payload: unknown, emittedAt = 10): AgentRunStreamItem {
  return { kind: 'live', event: { runId: 'run_1', kind, payload, emittedAt } }
}

function operation(overrides: Partial<AgentOperationDto> = {}): AgentOperationDto {
  return {
    id: 'call_1',
    runId: 'run_1',
    turnIndex: 0,
    stepIndex: 1,
    parentOperationId: null,
    kind: 'other',
    status: 'running',
    title: '执行工具',
    subtitle: null,
    content: [{ type: 'text', text: '执行工具', format: 'plain' }],
    locations: [],
    revision: 1,
    startedAt: 10,
    endedAt: null,
    errorCode: null,
    ...overrides
  }
}

describe('canonical operation projection', () => {
  it('groups same-step operations beneath the assistant step title', () => {
    const events: AgentRunStreamItem[] = [
      durable('assistant.message', {
        kind: 'assistant.message',
        text: '读取当前项目内的素材',
        toolCalls: [],
        stepIndex: 1
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({ id: 'call_tool', title: '执行工具' })
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_image',
          kind: 'read',
          title: '读取图片',
          content: [
            {
              type: 'image',
              assetId: 'asset_1',
              mimeType: 'image/png',
              filename: 'head.png'
            }
          ]
        })
      })
    ]

    const view = buildAgentRunView({ events, density: 'standard', terminal: false, now: 100 })

    expect(view.rows[0]).toMatchObject({
      label: '读取当前项目内的素材',
      icon: 'image',
      children: [{ label: '读取图片', icon: 'image' }]
    })
    expect(view.rows[0]?.detail).toBeUndefined()
    expect(view.rows[0]?.children?.[0]?.children).toBeUndefined()
  })

  it('keeps only the newest revision for one operation id', () => {
    const started = operation({ status: 'pending', revision: 0 })
    const finished = operation({ status: 'completed', revision: 1, endedAt: 20 })
    const events: AgentRunStreamItem[] = [
      durable('operation.started', { kind: 'operation.started', operation: started }),
      durable('operation.finished', { kind: 'operation.finished', operation: finished })
    ]

    const view = buildAgentRunView({ events, density: 'standard', terminal: true, now: 100 })

    expect(view.rows).toHaveLength(1)
    expect(view.rows[0]).toMatchObject({ status: 'settled', icon: 'wrench' })
  })

  it('renders commands as terminal disclosures and scripts with a Chinese action', () => {
    const events: AgentRunStreamItem[] = [
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_command',
          kind: 'execute',
          title: '运行命令',
          content: [{ type: 'terminal', command: 'pnpm test', output: null, exitCode: null }]
        })
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_script',
          stepIndex: 2,
          kind: 'execute',
          title: 'script.ts',
          content: [
            {
              type: 'code',
              filename: 'script.ts',
              language: 'typescript',
              text: null,
              showSource: false
            }
          ]
        })
      })
    ]

    const view = buildAgentRunView({ events, density: 'standard', terminal: false, now: 100 })

    expect(view.rows[0]).toMatchObject({
      label: '运行命令',
      icon: 'terminal',
      body: { kind: 'terminal', text: 'pnpm test' }
    })
    expect(view.rows[0]?.detail).toBeUndefined()
    expect(view.rows[1]).toMatchObject({ label: '执行脚本 · script.ts', icon: 'file-code' })
    expect(view.rows[1]?.body).toBeUndefined()
  })

  it('adds a Chinese action to persisted English operation titles', () => {
    const events: AgentRunStreamItem[] = [
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_edit',
          kind: 'edit',
          title: 'rig-edit-mouth-open',
          subtitle: 'live2d.rig.edit'
        })
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_script',
          stepIndex: 2,
          kind: 'execute',
          title: 'script-split-skirt',
          content: [
            {
              type: 'code',
              filename: 'script-split-skirt',
              language: 'typescript',
              text: null,
              showSource: false
            }
          ]
        })
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_tool',
          stepIndex: 3,
          kind: 'other',
          title: 'layer.locate',
          content: [{ type: 'text', text: 'layer.locate', format: 'plain' }]
        })
      })
    ]

    const view = buildAgentRunView({ events, density: 'compact', terminal: true, now: 100 })

    expect(view.rows.map((row) => row.label)).toEqual([
      '修改 · rig-edit-mouth-open',
      '执行脚本 · script-split-skirt',
      '工具 · layer.locate'
    ])
  })

  it('falls back to legacy projection when no operation events exist', () => {
    const events = [
      durable('tool.call.requested', {
        kind: 'tool.call.requested',
        call: { id: 'legacy', name: 'document.read', argumentsJson: '{}' }
      })
    ]

    const view = buildAgentRunView({ events, density: 'standard', terminal: false, now: 100 })

    expect(view.rows[0]?.label).toBe('正在读取文档')
  })

  it('renders streamed reasoning as a folded text operation inside its step', () => {
    const events: AgentRunStreamItem[] = [
      live('reasoning.delta', { kind: 'reasoning.delta', text: '先检查输入', stepIndex: 1 }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({ stepIndex: 1, title: '执行工具' })
      })
    ]

    const view = buildAgentRunView({ events, density: 'standard', terminal: false, now: 100 })

    expect(view.rows[0]).toMatchObject({
      icon: 'lightbulb',
      children: [
        {
          label: '思考',
          icon: 'lightbulb',
          body: { kind: 'text', text: '先检查输入' }
        },
        { label: '执行工具' }
      ]
    })
  })

  it('uses an operation label instead of exposing the step number when no summary exists', () => {
    const events: AgentRunStreamItem[] = [
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({ id: 'call_tool', title: '执行工具' })
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_image',
          kind: 'read',
          title: '读取图片',
          content: [
            {
              type: 'image',
              assetId: 'asset_1',
              mimeType: 'image/png',
              filename: 'head.png'
            }
          ]
        })
      })
    ]

    const view = buildAgentRunView({ events, density: 'standard', terminal: false, now: 100 })

    expect(view.rows[0]?.label).toBe('读取图片')
    expect(view.rows[0]?.label).not.toContain('步')
  })
})
