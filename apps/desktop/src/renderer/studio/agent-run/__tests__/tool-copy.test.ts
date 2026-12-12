import { describe, expect, it } from 'vitest'
import { toolCopy } from '../tool-copy'

describe('toolCopy', () => {
  it('uses present and completed verbs for the same tool', () => {
    expect(toolCopy('document.read', { documentKind: '图层文档' }, 'running')).toMatchObject({
      label: '正在读取文档 · 图层文档',
      category: 'read'
    })
    expect(toolCopy('document.read', { documentKind: '图层文档' }, 'settled')).toMatchObject({
      label: '读取文档 · 图层文档',
      category: 'read'
    })
  })

  it('uses the dispatch label and falls back to the task first line', () => {
    expect(
      toolCopy(
        'orchestration.dispatch',
        {
          label: '生成 PSD 分层',
          task: '按角色结构拆分图层。\n并保留透明背景。',
          definitionId: 'live2d.psd.split'
        },
        'running'
      )
    ).toMatchObject({ label: '生成 PSD 分层', category: 'dispatch' })

    expect(
      toolCopy(
        'orchestration.dispatch',
        { definitionId: 'live2d.psd.split', task: '按角色结构拆分图层。\n第二行' },
        'settled'
      )
    ).toMatchObject({ label: '按角色结构拆分图层。' })
  })

  it('falls back to the tool id without exposing raw JSON', () => {
    expect(toolCopy('mcp.example.export@1', { path: '/tmp/secret.png' }, 'running')).toEqual({
      label: 'mcp.example.export@1',
      category: 'tools',
      silent: false,
      target: null
    })
  })

  it('uses a safe descriptive target for unknown tools', () => {
    expect(
      toolCopy('mcp.example.export@1', { description: '导出图层包', path: '/tmp/private.png' }, 'running')
    ).toMatchObject({
      label: 'mcp.example.export@1 · 导出图层包',
      category: 'tools',
      target: '导出图层包'
    })
  })
})
