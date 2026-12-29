import { describe, expect, it } from 'vitest'
import { agentOperationDtoSchema, agentOperationKindSchema } from '@agent2live/contracts'
import { AGENT_OPERATION_KINDS, createAgentOperation, updateAgentOperation } from '../model'
import { staticToolUI, safeToolView, genericToolView } from '../presentation'

function operation() {
  return createAgentOperation({
    id: 'call_1',
    runId: 'run_1',
    turnIndex: 0,
    stepIndex: 2,
    parentOperationId: null,
    kind: 'other',
    status: 'pending',
    title: '执行工具',
    subtitle: null,
    content: [],
    locations: [],
    startedAt: 10,
    endedAt: null,
    errorCode: null
  })
}

describe('AgentOperation', () => {
  it('shares the wire operation kinds including delegation', () => {
    expect(AGENT_OPERATION_KINDS).toEqual(agentOperationKindSchema.options)
    expect(agentOperationDtoSchema.parse({ ...operation(), kind: 'delegate' }).kind).toBe('delegate')
  })

  it('increments revision for every update without mutating the prior snapshot', () => {
    const initial = operation()
    const running = updateAgentOperation(initial, { status: 'running' })

    expect(initial).toMatchObject({ status: 'pending', revision: 0 })
    expect(running).toMatchObject({ status: 'running', revision: 1 })
  })

  it('rejects transitions out of a terminal state', () => {
    const completed = updateAgentOperation(operation(), { status: 'completed', endedAt: 20 })

    expect(() => updateAgentOperation(completed, { status: 'running' })).toThrow(/terminal/i)
  })
})

describe('declarative tool UI', () => {
  it('uses tool-owned presentation semantics', () => {
    expect(staticToolUI('read', '查看文档').pending()).toEqual({
      kind: 'read',
      title: '查看文档',
      subtitle: null,
      content: []
    })
  })

  it('keeps unknown operations generic without using guessed input', () => {
    expect(genericToolView()).toEqual({ kind: 'other', title: '未注册工具', subtitle: null, content: [] })
  })

  it('rejects invalid or oversized render output and isolates renderer exceptions', () => {
    expect(
      safeToolView(() => {
        throw new Error('render failed')
      })
    ).toBeUndefined()
    expect(
      safeToolView(() => ({
        kind: 'read',
        title: 'x'.repeat(201),
        subtitle: null,
        content: []
      }))
    ).toBeUndefined()
    expect(
      safeToolView(() => ({
        kind: 'read',
        title: '图片',
        subtitle: null,
        content: [
          { type: 'image', assetId: 'ast_1', mimeType: 'image/png', filename: 'preview.png' },
          { type: 'text', text: '说明', format: 'plain' }
        ]
      }))
    ).toMatchObject({ content: [{ type: 'image' }, { type: 'text' }] })
  })
})
