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

  it('renders commands as terminal disclosures and scripts with their stored title', () => {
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
          title: '执行脚本 · script.ts',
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

describe('standard operation title projection', () => {
  it('renders stored standard operation titles verbatim', () => {
    const events: AgentRunStreamItem[] = [
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_crop',
          kind: 'other',
          title: '工具 · layer.crop',
          content: [{ type: 'text', text: 'layer.crop', format: 'plain' }]
        })
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_script',
          stepIndex: 2,
          kind: 'execute',
          title: '执行脚本 · script-split-skirt',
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
          id: 'call_unknown',
          stepIndex: 3,
          kind: 'other',
          title: '工具 · mcp.example.export@1',
          content: [{ type: 'text', text: 'mcp.example.export@1', format: 'plain' }]
        })
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({
          id: 'call_edit',
          stepIndex: 4,
          kind: 'edit',
          title: 'rig-edit-mouth-open',
          subtitle: 'live2d.rig.edit'
        })
      })
    ]

    const view = buildAgentRunView({ events, density: 'compact', terminal: true, now: 100 })

    expect(view.rows.map((row) => row.label)).toEqual([
      '工具 · layer.crop',
      '执行脚本 · script-split-skirt',
      '工具 · mcp.example.export@1',
      'rig-edit-mouth-open'
    ])
  })
})

describe('legacy tool projection fallback', () => {
  it('prefers standard operations over legacy tool call events', () => {
    const events: AgentRunStreamItem[] = [
      durable('tool.call.requested', {
        kind: 'tool.call.requested',
        call: { id: 'legacy', name: 'document.read', argumentsJson: '{}' }
      }),
      durable('operation.started', {
        kind: 'operation.started',
        operation: operation({ id: 'call_std', kind: 'search', title: '定位图层' })
      })
    ]

    const view = buildAgentRunView({ events, density: 'standard', terminal: true, now: 100 })

    expect(view.rows.map((row) => row.label)).toEqual(['定位图层'])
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

  it('keeps the legacy tool-id fallback for unknown tools without operations', () => {
    const events = [
      durable('tool.call.requested', {
        kind: 'tool.call.requested',
        call: {
          id: 'legacy',
          name: 'mcp.example.export@1',
          argumentsJson: JSON.stringify({ description: '导出图层包' })
        }
      })
    ]

    const view = buildAgentRunView({ events, density: 'compact', terminal: true, now: 100 })

    expect(view.rows[0]?.label).toBe('mcp.example.export@1 · 导出图层包')
  })
})

it.each(['standard', 'compact'] as const)(
  'keeps an approval wait distinct from running in %s view',
  (density) => {
    const view = buildAgentRunView({
      events: [
        durable('operation.updated', {
          kind: 'operation.updated',
          operation: operation({ status: 'waiting-approval', title: '执行命令' })
        })
      ],
      density,
      terminal: false,
      now: 100
    })
    expect(view.rows[0]).toMatchObject({ label: '执行命令 · 等待审批', status: 'pending' })
  }
)
