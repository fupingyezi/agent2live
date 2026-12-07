import { describe, expect, it } from 'vitest'
import { createAgentOperation, updateAgentOperation } from './model'
import { operationPresentation } from './presentation'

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

describe('operationPresentation', () => {
  it('renders commands as terminal content', () => {
    expect(operationPresentation('bash', { command: 'pnpm test' }, 'running')).toMatchObject({
      kind: 'execute',
      title: '运行命令',
      subtitle: null,
      content: [{ type: 'terminal', command: 'pnpm test' }]
    })
  })

  it('shows only the script filename and hides source', () => {
    expect(
      operationPresentation(
        'sandbox.execute_script',
        { script: { language: 'typescript', source: 'console.log("secret")' } },
        'running'
      )
    ).toMatchObject({
      kind: 'execute',
      title: 'script.ts',
      content: [{ type: 'code', filename: 'script.ts', showSource: false, text: null }]
    })
  })

  it('maps image and document reads to semantic read operations', () => {
    expect(operationPresentation('image.observe', { assetId: 'asset_1' }, 'running')).toMatchObject({
      kind: 'read',
      title: '读取图片',
      content: [{ type: 'image', assetId: 'asset_1' }]
    })
    expect(operationPresentation('document.read', { documentKind: '图层文档' }, 'running')).toMatchObject({
      kind: 'read',
      title: '查看文档',
      subtitle: '图层文档'
    })
  })

  it('falls back to the tool name for unknown and MCP tools', () => {
    expect(operationPresentation('mcp.example.export@1', { path: '/tmp/a.png' }, 'running')).toEqual({
      kind: 'other',
      title: 'mcp.example.export@1',
      subtitle: null,
      content: [{ type: 'text', text: 'mcp.example.export@1', format: 'plain' }]
    })
  })

  it('lets a tool definition override the generic presentation', () => {
    expect(
      operationPresentation('custom.tool', { name: 'report.md' }, 'running', {
        kind: 'read',
        title: () => '查看报告',
        subtitle: () => 'report.md',
        content: () => [{ type: 'text', text: '报告内容', format: 'plain' }]
      })
    ).toEqual({
      kind: 'read',
      title: '查看报告',
      subtitle: 'report.md',
      content: [{ type: 'text', text: '报告内容', format: 'plain' }]
    })
  })
})
