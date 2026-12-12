import { describe, expect, it } from 'vitest'
import { createAgentOperation, updateAgentOperation } from '../model'
import { operationPresentation } from '../presentation'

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

  it('prefixes scripts with the Chinese action and keeps the filename', () => {
    expect(
      operationPresentation(
        'sandbox.execute_script',
        { script: { language: 'typescript', source: 'console.log("secret")' } },
        'running'
      )
    ).toMatchObject({
      kind: 'execute',
      title: '执行脚本 · script.ts',
      content: [{ type: 'code', filename: 'script.ts', showSource: false, text: null }]
    })
    expect(
      operationPresentation(
        'sandbox.execute_script',
        { name: 'script-split-skirt', script: { language: 'typescript' } },
        'running'
      ).title
    ).toBe('执行脚本 · script-split-skirt')
    expect(operationPresentation('sandbox.append_script', { name: 'script-fix-hair' }, 'running').title).toBe(
      '编写脚本 · script-fix-hair'
    )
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

  it('maps known live2d tools to Chinese titles', () => {
    expect(operationPresentation('selection.inspect', {}, 'running')).toMatchObject({
      kind: 'read',
      title: '检查选区'
    })
    expect(operationPresentation('layer.locate', { query: '刘海' }, 'running')).toMatchObject({
      kind: 'search',
      title: '定位图层'
    })
    expect(operationPresentation('layer.preview', {}, 'running').title).toBe('生成预览')
    expect(operationPresentation('rig.preview_proposals', {}, 'running').title).toBe('预览绑定改动')
    expect(operationPresentation('asset.generate', {}, 'running').title).toBe('生成图层像素')
    expect(operationPresentation('image.generate', {}, 'running').title).toBe('生成图片')
    expect(operationPresentation('live2d.board.generate', {}, 'running').title).toBe('生成角色板')
    expect(operationPresentation('layers.import_psd', {}, 'running').title).toBe('导入 PSD')
    expect(operationPresentation('layers.decompose', {}, 'running').title).toBe('分解图层')
  })

  it('labels delegated tasks with the Chinese action and keeps the model label', () => {
    expect(
      operationPresentation(
        'orchestration.dispatch',
        { label: 'rig-edit-mouth-open', definitionId: 'live2d.rig.edit' },
        'running'
      )
    ).toMatchObject({
      kind: 'delegate',
      title: '任务 · rig-edit-mouth-open',
      subtitle: 'live2d.rig.edit'
    })
    expect(operationPresentation('orchestration.dispatch', { task: '分析选区覆盖' }, 'running').title).toBe(
      '任务 · 分析选区覆盖'
    )
    expect(operationPresentation('orchestration.dispatch', {}, 'running').title).toBe('派发任务')
  })

  it('never exposes an unknown tool id without a Chinese action', () => {
    expect(operationPresentation('mcp.example.export@1', { path: '/tmp/a.png' }, 'running')).toEqual({
      kind: 'other',
      title: '工具 · mcp.example.export@1',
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
