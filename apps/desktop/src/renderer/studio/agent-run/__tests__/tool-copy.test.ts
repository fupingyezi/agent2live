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

  it('labels built-in local calls using only their display arguments', () => {
    expect(toolCopy('calc.eval', { expression: '2*6' }, 'running').label).toBe('正在计算 · 2*6')
    expect(toolCopy('mcp.a2l-utilities.hex_to_rgb@1', { hex: '#F08' }, 'settled').label).toBe(
      '转换颜色 · #F08'
    )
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
