import { describe, expect, it } from 'vitest'
import { buildBoardReferencePlan, plannedBoardImageCount } from '../board-reference-plan'

describe('buildBoardReferencePlan defaults', () => {
  it('defaults to closed eyes and open mouth plus four other references', () => {
    const plan = buildBoardReferencePlan('', null)
    expect(plan.expressionActions.map((action) => action.actionKey)).toEqual(['eyes.closed', 'mouth.open'])
    expect(plan.otherSections).toEqual([])
    expect(plan.genericStyleHint).toBeNull()
    expect(plannedBoardImageCount(plan)).toBe(7)
  })

  it('keeps the default actions when the target only lists a smile', () => {
    const plan = buildBoardReferencePlan('', { expressions: ['微笑'], mouthShapes: 'basic' })
    expect(plan.expressionActions.map((action) => action.actionKey)).toEqual([
      'eyes.closed',
      'mouth.open',
      'mouth.smile'
    ])
    expect(plannedBoardImageCount(plan)).toBe(8)
  })

  it('skips open mouth when mouth shapes are disabled', () => {
    const plan = buildBoardReferencePlan('', { expressions: [], mouthShapes: 'none' })
    expect(plan.expressionActions.map((action) => action.actionKey)).toEqual(['eyes.closed'])
    expect(plannedBoardImageCount(plan)).toBe(6)
  })
})

describe('buildBoardReferencePlan prompt sections', () => {
  it('merges named expression sections with defaults and treats generic sections as style hints', () => {
    const prompt = [
      '【主视图】',
      '银发少女正面主视图。',
      '',
      '【表情参考：微笑】',
      '嘴角上扬，保持头身比。',
      '',
      '【表情参考】',
      '保持赛璐璐上色风格。',
      '',
      '【配色参考】',
      '配色色卡。'
    ].join('\n')
    const plan = buildBoardReferencePlan(prompt, { expressions: ['微笑'], mouthShapes: 'basic' })
    expect(plan.mainPrompt).toBe('银发少女正面主视图。')
    expect(plan.expressionActions.map((action) => action.actionKey)).toEqual([
      'eyes.closed',
      'mouth.open',
      'mouth.smile'
    ])
    expect(plan.expressionActions[2]).toMatchObject({
      label: '微笑',
      sectionPrompt: '嘴角上扬，保持头身比。',
      custom: false
    })
    expect(plan.genericStyleHint).toBe('保持赛璐璐上色风格。')
    expect(plan.otherSections).toEqual([{ role: 'palette', label: '配色参考', prompt: '配色色卡。' }])
    expect(plannedBoardImageCount(plan)).toBe(7)
  })

  it('keeps custom expression targets and merges alias sections under one action key', () => {
    const prompt = [
      '【表情参考：闭眼】',
      '闭眼要求一。',
      '',
      '【表情参考：eyes.closed】',
      '闭眼要求二。',
      '',
      '【表情参考：惊讶】',
      '睁大双眼。'
    ].join('\n')
    const plan = buildBoardReferencePlan(prompt, { expressions: [], mouthShapes: 'basic' })
    expect(plan.expressionActions.map((action) => action.actionKey)).toEqual([
      'eyes.closed',
      'mouth.open',
      expect.stringMatching(/^custom_/)
    ])
    expect(plan.expressionActions[0]?.sectionPrompt).toBe('闭眼要求一。\n闭眼要求二。')
    expect(plan.expressionActions[2]).toMatchObject({ label: '惊讶', custom: true })
  })
})

describe('buildBoardReferencePlan handwritten prompts and order', () => {
  it('keeps a handwritten unsectioned prompt as the main view and fills missing references with defaults', () => {
    const plan = buildBoardReferencePlan('银发少女正面主视图，透明背景。', {
      expressions: ['微笑'],
      mouthShapes: 'basic'
    })
    expect(plan.mainPrompt).toBe('银发少女正面主视图，透明背景。')
    expect(plan.expressionActions.map((action) => action.actionKey)).toEqual([
      'eyes.closed',
      'mouth.open',
      'mouth.smile'
    ])
    expect(plan.otherSections).toEqual([])
    expect(plan.genericStyleHint).toBeNull()
    expect(plannedBoardImageCount(plan)).toBe(8)
  })

  it('preserves the order of other reference sections from the prompt', () => {
    const prompt = [
      '【主视图】',
      '银发少女正面主视图。',
      '',
      '【遮挡参考】',
      '遮挡关系。',
      '',
      '【配色参考】',
      '配色色卡。',
      '',
      '【视角参考】',
      '侧面视角。'
    ].join('\n')
    const plan = buildBoardReferencePlan(prompt, { expressions: [], mouthShapes: 'basic' })
    expect(plan.otherSections.map((section) => section.role)).toEqual(['occlusion', 'palette', 'view'])
  })
})
