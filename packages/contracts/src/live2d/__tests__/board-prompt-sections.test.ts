import { describe, expect, it } from 'vitest'
import { parseBoardPromptSections } from '../board-prompt-sections'

describe('parseBoardPromptSections handwritten input', () => {
  it('treats a prompt without headings as the main view prompt', () => {
    const parsed = parseBoardPromptSections('  银发少女正面主视图，透明背景。  ')
    expect(parsed).toEqual({
      mainPrompt: '银发少女正面主视图，透明背景。',
      references: [],
      unknownTitles: []
    })
  })

  it('keeps a multiline handwritten prompt as one main view description', () => {
    const parsed = parseBoardPromptSections('银发少女正面主视图，透明背景。\n双手完整可见，服装分层清晰。')
    expect(parsed).toEqual({
      mainPrompt: '银发少女正面主视图，透明背景。\n双手完整可见，服装分层清晰。',
      references: [],
      unknownTitles: []
    })
    expect(parseBoardPromptSections('   ')).toEqual({
      mainPrompt: null,
      references: [],
      unknownTitles: []
    })
  })
})

describe('parseBoardPromptSections section mapping', () => {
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
})

describe('parseBoardPromptSections section order', () => {
  it('preserves the section order the user wrote', () => {
    const parsed = parseBoardPromptSections(
      [
        '【配色参考】',
        '配色色卡。',
        '',
        '【主视图】',
        '第一段主视图描述。',
        '',
        '【表情参考：闭眼】',
        '闭眼参考。',
        '',
        '【遮挡参考】',
        '遮挡关系。',
        '',
        '【主视图】',
        '重复的主视图描述。',
        '',
        '【额外说明】',
        '未知分节。'
      ].join('\n')
    )
    expect(parsed.mainPrompt).toBe('第一段主视图描述。')
    expect(parsed.references.map((reference) => reference.role)).toEqual([
      'palette',
      'expression',
      'occlusion'
    ])
    expect(parsed.unknownTitles).toEqual(['额外说明'])
  })

  it('reports a missing main view when headings omit it', () => {
    const parsed = parseBoardPromptSections('【配色参考】\n银发少女配色色卡。')
    expect(parsed.mainPrompt).toBeNull()
    expect(parsed.references).toHaveLength(1)
  })
})
