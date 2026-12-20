import { describe, expect, it } from 'vitest'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import {
  live2dBoardPromptDefinition,
  live2dPreparationAuditModelDefinition,
  live2dPreparationPlanDefinition
} from '../agent-definitions'

const MAIN_PROMPT =
  '银白长发少女，正面全身主视图，人物居中，双臂自然下垂且双手完整可见，透明背景，不制作多格拼图，现代角色设定图风格，衣物与发丝分层清晰，表情与口型作为同一主视图内的部件变化单独描述。'

const BASE_REFERENCES: Array<[string, string]> = [
  [
    '【表情参考】',
    '银白长发少女表情参考：同一角色正面头部特写，展示闭眼与张嘴表情变化，保持发型与画风一致。'
  ],
  ['【配色参考】', '银白长发少女配色参考板：只展示头发、皮肤、眼睛、服装主色与辅色的纯色色块，不画全身。'],
  ['【视角参考】', '银白长发少女四分之三侧面视角参考：同一角色侧身站立，展示发型与服装结构层次，纯色背景。'],
  [
    '【局部细节参考】',
    '银白长发少女局部细节参考：面部五官与手部配饰特写，放大展示发丝和衣袖纹样，无整体站姿。'
  ],
  ['【遮挡参考】', '银白长发少女遮挡关系参考：后发、衣摆内侧与手臂遮挡分层示意，展示前后层关系便于补层。']
]

function sectionPrompt(mainText: string, parts: Array<[string, string]> = BASE_REFERENCES): string {
  return [`【主视图】\n${mainText}`, ...parts.map(([title, text]) => `${title}\n${text}`)].join('\n\n')
}

async function runBoardGuard(prompt: string) {
  const guard = live2dBoardPromptDefinition.outputGuard
  expect(guard).toBeDefined()
  return guard!({ snapshot: {}, value: { schemaVersion: 'live2d-board-prompt/1', prompt } })
}

describe('live2dBoardPromptDefinition', () => {
  it('requires the final prompt value to use Simplified Chinese', () => {
    expect(validateAgentDefinition(live2dBoardPromptDefinition)).toEqual([])
    expect(live2dBoardPromptDefinition.systemPrompt).toContain(
      'The JSON prompt value must be written entirely in Simplified Chinese (zh-CN)'
    )
  })

  it('states target, identity, single-view, section and expression rules', () => {
    const policy = live2dBoardPromptDefinition.systemPrompt
    for (const required of [
      '## target',
      'bodyRange',
      'requireHands',
      'requireFeet',
      'expressions',
      'mouthShapes',
      'motionRange',
      'background',
      'identity authority',
      'identity anchors',
      'single-character',
      'exactly one character in a neutral front-facing main view',
      'Each reference section becomes a separate image generation prompt',
      'do not copy or repeat the main view prompt',
      '【配色参考】',
      'layer-separation cues'
    ]) {
      expect(policy).toContain(required)
    }
    expect(live2dBoardPromptDefinition.limits.maxOutputTokens).toBeGreaterThan(0)
  })

  it('accepts a complete sectioned prompt', async () => {
    await expect(runBoardGuard(sectionPrompt(MAIN_PROMPT))).resolves.toEqual({
      ok: true,
      issues: []
    })
  })

  it('rejects a main view that requests multiple reference images', async () => {
    const result = await runBoardGuard(
      sectionPrompt(
        '正面全身主视图，透明背景，需要闭眼、张嘴两张参考，人物完整分层清晰，双手完整可见，衣物细节清楚。'
      )
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.code === 'BOARD_PROMPT_FORBIDDEN_LAYOUT')).toBe(true)
  })

  it('rejects reference prompts that duplicate or repeat the main view', async () => {
    const repeated = await runBoardGuard(
      sectionPrompt(MAIN_PROMPT, [['【表情参考】', MAIN_PROMPT], ...BASE_REFERENCES.slice(1)])
    )
    expect(repeated.ok).toBe(false)
    expect(repeated.issues.some((issue) => issue.code === 'BOARD_PROMPT_DUPLICATE_SECTION')).toBe(true)
    const repeatedWithSuffix = await runBoardGuard(
      sectionPrompt(MAIN_PROMPT, [
        ['【表情参考】', `${MAIN_PROMPT} 请生成闭眼表情参考图。`],
        ...BASE_REFERENCES.slice(1)
      ])
    )
    expect(repeatedWithSuffix.ok).toBe(false)
    expect(
      repeatedWithSuffix.issues.some((issue) => issue.code === 'BOARD_PROMPT_REFERENCE_REPEATS_MAIN')
    ).toBe(true)
  })

  it('rejects missing sections, missing reference roles and short prompts', async () => {
    const missingSections = await runBoardGuard(MAIN_PROMPT)
    expect(missingSections.ok).toBe(false)
    expect(missingSections.issues.some((issue) => issue.code === 'BOARD_PROMPT_MISSING_SECTIONS')).toBe(true)
    const missingRole = await runBoardGuard(sectionPrompt(MAIN_PROMPT, BASE_REFERENCES.slice(0, 4)))
    expect(missingRole.ok).toBe(false)
    expect(missingRole.issues.some((issue) => issue.code === 'BOARD_PROMPT_MISSING_REFERENCE')).toBe(true)
    const short = await runBoardGuard('正面主视图，透明背景。')
    expect(short.ok).toBe(false)
  })
})

describe('live2dPreparationPlanDefinition', () => {
  it('requires a user-facing summary', () => {
    expect(live2dPreparationPlanDefinition.systemPrompt).toContain('Simplified Chinese (zh-CN)')
    expect(live2dPreparationPlanDefinition.systemPrompt).toContain('one or two complete sentences')
    expect(live2dPreparationPlanDefinition.systemPrompt).toContain('User-facing fields')
    expect(live2dPreparationPlanDefinition.systemPrompt).toContain('Lead with the outcome')
  })

  it('requires user-facing Chinese audit messages and summary', () => {
    expect(live2dPreparationAuditModelDefinition.systemPrompt).toContain(
      'Write every check message and the summary in Simplified Chinese (zh-CN)'
    )
    expect(live2dPreparationAuditModelDefinition.systemPrompt).toContain('User-facing fields')
    expect(live2dPreparationAuditModelDefinition.systemPrompt).toContain(
      'Never expose internal implementation details'
    )
  })
})
