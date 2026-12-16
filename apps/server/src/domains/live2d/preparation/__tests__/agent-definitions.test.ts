import { describe, expect, it } from 'vitest'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import { live2dBoardPromptDefinition, live2dPreparationPlanDefinition } from '../agent-definitions'

describe('live2dBoardPromptDefinition', () => {
  it('requires the final prompt value to use Simplified Chinese', () => {
    expect(validateAgentDefinition(live2dBoardPromptDefinition)).toEqual([])
    expect(live2dBoardPromptDefinition.systemPolicy).toContain(
      'The JSON prompt value must be written entirely in Simplified Chinese (zh-CN)'
    )
  })

  it('states target, identity, single-view and expression-semantics rules', () => {
    const policy = live2dBoardPromptDefinition.systemPolicy
    expect(policy).toContain('## target')
    expect(policy).toContain('bodyRange')
    expect(policy).toContain('requireHands')
    expect(policy).toContain('requireFeet')
    expect(policy).toContain('expressions')
    expect(policy).toContain('mouthShapes')
    expect(policy).toContain('motionRange')
    expect(policy).toContain('background')
    expect(policy).toContain('identity authority')
    expect(policy).toContain('identity anchors')
    expect(policy).toContain('single-character')
    expect(policy).toContain('exactly one character in a neutral front-facing main view')
    expect(policy).toContain('Never request multiple reference images')
    expect(policy).toContain('layer-separation cues')
    expect(live2dBoardPromptDefinition.limits.maxOutputTokens).toBeGreaterThan(0)
  })

  it('rejects multi-panel or incomplete prompts through outputGuard', async () => {
    const guard = live2dBoardPromptDefinition.outputGuard
    expect(guard).toBeDefined()
    const complete =
      '银白长发少女，正面全身主视图，人物居中，双臂自然下垂且双手完整可见，透明背景，衣物与发丝分层清晰，表情与口型作为同一主视图内的部件变化单独描述。'
    await expect(
      guard!({ snapshot: {}, value: { schemaVersion: 'live2d-board-prompt/1', prompt: complete } })
    ).resolves.toEqual({
      ok: true,
      issues: []
    })
    const forbidden = await guard!({
      snapshot: {},
      value: {
        schemaVersion: 'live2d-board-prompt/1',
        prompt:
          '正面全身主视图，透明背景，需要闭眼、张嘴两张参考，人物完整分层清晰，双手完整可见，衣物细节清楚。'
      }
    })
    expect(forbidden.ok).toBe(false)
    expect(forbidden.issues.some((issue) => issue.code === 'BOARD_PROMPT_FORBIDDEN_LAYOUT')).toBe(true)
    const short = await guard!({
      snapshot: {},
      value: { schemaVersion: 'live2d-board-prompt/1', prompt: '正面主视图，透明背景。' }
    })
    expect(short.ok).toBe(false)
  })
})

describe('live2dPreparationPlanDefinition', () => {
  it('requires a user-facing summary', () => {
    expect(live2dPreparationPlanDefinition.systemPolicy).toContain('Simplified Chinese (zh-CN)')
    expect(live2dPreparationPlanDefinition.systemPolicy).toContain('1-2 sentences describing the plan')
  })
})
