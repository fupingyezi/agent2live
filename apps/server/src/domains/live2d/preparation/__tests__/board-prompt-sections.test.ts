import { describe, expect, it } from 'vitest'
import { parseBoardPromptSections } from '../board-prompt-sections'

describe('parseBoardPromptSections', () => {
  it('treats a prompt without headings as the main view prompt', () => {
    const parsed = parseBoardPromptSections('  银发少女正面主视图，透明背景。  ')
    expect(parsed).toEqual({
      hasHeadings: false,
      mainPrompt: '银发少女正面主视图，透明背景。',
      references: [],
      unknownTitles: []
    })
  })

  it('maps section headings to reference roles and expression labels', () => {
    const parsed = parseBoardPromptSections(
      [
        '【主视图】',
        '银发少女正面主视图，透明背景。',
        '',
        '【表情参考：闭眼】',
        '银发少女闭眼表情参考，头部特写。',
        '',
        '【表情参考 · 微笑】',
        '银发少女微笑表情参考，头部特写。',
        '',
        '【配色参考】',
        '银发少女配色色卡。',
        '',
        '【视角参考】',
        '银发少女侧面视角参考。',
        '',
        '【局部细节参考】',
        '银发少女局部特写细节。',
        '',
        '【遮挡参考】',
        '银发少女后发遮挡关系示意。',
        '',
        '【额外说明】',
        '未知分节。'
      ].join('\n')
    )
    expect(parsed.hasHeadings).toBe(true)
    expect(parsed.mainPrompt).toBe('银发少女正面主视图，透明背景。')
    expect(parsed.unknownTitles).toEqual(['额外说明'])
    expect(parsed.references).toEqual([
      {
        role: 'expression',
        label: '表情参考 · 闭眼',
        expressionKey: '闭眼',
        prompt: '银发少女闭眼表情参考，头部特写。'
      },
      {
        role: 'expression',
        label: '表情参考 · 微笑',
        expressionKey: '微笑',
        prompt: '银发少女微笑表情参考，头部特写。'
      },
      { role: 'palette', label: '配色参考', prompt: '银发少女配色色卡。' },
      { role: 'view', label: '视角参考', prompt: '银发少女侧面视角参考。' },
      { role: 'detail', label: '局部细节参考', prompt: '银发少女局部特写细节。' },
      { role: 'occlusion', label: '遮挡参考', prompt: '银发少女后发遮挡关系示意。' }
    ])
  })

  it('reports a missing main view when headings omit it', () => {
    const parsed = parseBoardPromptSections('【配色参考】\n银发少女配色色卡。')
    expect(parsed.mainPrompt).toBeNull()
    expect(parsed.references).toHaveLength(1)
  })
})
