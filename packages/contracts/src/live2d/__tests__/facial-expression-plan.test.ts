import { describe, expect, it } from 'vitest'
import {
  buildFacialExpressionPlan,
  customFacialActionKey,
  facialExpressionPlanSchema,
  facialPlanPendingItems,
  normalizeFacialActionName
} from '../facial-expression-plan'

function planOf(input: Parameters<typeof buildFacialExpressionPlan>[0]) {
  const plan = buildFacialExpressionPlan(input)
  expect(facialExpressionPlanSchema.parse(plan)).toEqual(plan)
  return plan
}

function itemOf(plan: ReturnType<typeof buildFacialExpressionPlan>, actionKey: string) {
  return plan.items.find((item) => item.actionKey === actionKey)
}

describe('facial expression plan', () => {
  it('always lists closed eyes and open mouth after the default baseline', () => {
    const plan = planOf({ entry: 'layers', target: null })
    expect(plan.items.map((item) => item.actionKey)).toEqual(['default', 'eyes.closed', 'mouth.open'])
    expect(plan.items[0]).toMatchObject({ label: '默认', progress: 'present', required: true })
    expect(itemOf(plan, 'eyes.closed')).toMatchObject({
      label: '闭眼',
      scope: 'eyes',
      required: true,
      source: 'default',
      progress: 'pending',
      reason: '基础姿态待确认'
    })
    expect(itemOf(plan, 'mouth.open')).toMatchObject({
      label: '张嘴',
      scope: 'mouth',
      required: true,
      progress: 'pending',
      reason: '基础姿态待确认'
    })
    expect(plan.planVersion).toMatch(/^facial-expression-plan\/1:[0-9a-f]{8}$/)
  })

  it('keeps closed eyes and open mouth when the target only asks for a smile', () => {
    const plan = planOf({
      entry: 'board',
      target: { expressions: ['微笑'], mouthShapes: 'basic' },
      basePose: { eyes: 'open', mouth: 'closed' }
    })
    expect(plan.items.map((item) => item.actionKey)).toEqual([
      'default',
      'eyes.closed',
      'mouth.open',
      'mouth.smile'
    ])
    expect(itemOf(plan, 'mouth.smile')).toMatchObject({
      label: '微笑',
      scope: 'mouth',
      required: true,
      source: 'target',
      progress: 'pending'
    })
    expect(itemOf(plan, 'eyes.closed')?.reason).toBeNull()
  })

  it('deduplicates aliases and maps old and english names to the same key', () => {
    expect(normalizeFacialActionName('闭双眼')).toMatchObject({ actionKey: 'eyes.closed', custom: false })
    expect(normalizeFacialActionName('blink')).toMatchObject({ actionKey: 'eyes.closed', custom: false })
    expect(normalizeFacialActionName('eyes.closed')).toMatchObject({
      actionKey: 'eyes.closed',
      custom: false
    })
    expect(normalizeFacialActionName('笑眼')).toMatchObject({
      actionKey: customFacialActionKey('笑眼'),
      custom: true
    })
    const plan = planOf({
      entry: 'layers',
      target: { expressions: ['闭双眼', 'blink', '闭眼'], mouthShapes: 'basic' },
      explicitActions: ['blink', '闭嘴'],
      basePose: { eyes: 'open', mouth: 'closed' }
    })
    expect(plan.items.filter((item) => item.actionKey === 'eyes.closed')).toHaveLength(1)
    expect(itemOf(plan, 'mouth.closed')).toMatchObject({ label: '闭嘴', source: 'explicit', required: true })
  })

  it('skips open mouth when mouth shapes are disabled and lets an explicit request override it', () => {
    const skipped = planOf({
      entry: 'layers',
      target: { expressions: [], mouthShapes: 'none' },
      basePose: { eyes: 'open', mouth: 'closed' }
    })
    expect(itemOf(skipped, 'mouth.open')).toMatchObject({
      progress: 'skipped',
      required: false,
      skipReason: '已按项目设置跳过张嘴'
    })
    expect(facialPlanPendingItems(skipped).map((item) => item.actionKey)).toEqual(['eyes.closed'])

    const overridden = planOf({
      entry: 'layers',
      target: { expressions: [], mouthShapes: 'none' },
      explicitActions: ['张嘴'],
      basePose: { eyes: 'open', mouth: 'closed' }
    })
    expect(itemOf(overridden, 'mouth.open')).toMatchObject({
      progress: 'pending',
      required: true,
      source: 'explicit',
      skipReason: null
    })
  })

  it('marks the base pose as present and adds the reverse action when the base is not neutral', () => {
    const plan = planOf({
      entry: 'layers',
      target: { expressions: [], mouthShapes: 'basic' },
      basePose: { eyes: 'closed', mouth: 'open' }
    })
    expect(itemOf(plan, 'eyes.closed')).toMatchObject({ progress: 'present', reason: '底图已具备' })
    expect(itemOf(plan, 'eyes.open')).toMatchObject({
      progress: 'pending',
      required: true,
      source: 'base_pose'
    })
    expect(itemOf(plan, 'mouth.open')).toMatchObject({ progress: 'present', reason: '底图已具备' })
    expect(itemOf(plan, 'mouth.closed')).toMatchObject({
      progress: 'pending',
      required: true,
      source: 'base_pose'
    })
    expect(facialPlanPendingItems(plan).map((item) => item.actionKey)).toEqual(['eyes.open', 'mouth.closed'])
  })

  it('keeps ambiguous or custom targets as stable custom keys that need a specified scope', () => {
    const plan = planOf({
      entry: 'board',
      target: { expressions: ['笑', '惊讶', '笑眼'], mouthShapes: 'basic' },
      basePose: { eyes: 'open', mouth: 'closed' }
    })
    const ambiguous = itemOf(plan, customFacialActionKey('笑'))
    expect(ambiguous).toMatchObject({
      label: '笑',
      scope: 'unspecified',
      custom: true,
      progress: 'needs_confirmation',
      reason: '需指定范围'
    })
    expect(itemOf(plan, customFacialActionKey('惊讶'))).toMatchObject({ progress: 'needs_confirmation' })
    expect(itemOf(plan, customFacialActionKey('笑眼'))).toMatchObject({ scope: 'unspecified' })
    expect(facialPlanPendingItems(plan).map((item) => item.actionKey)).toEqual(['eyes.closed', 'mouth.open'])
  })

  it('reconciles confirmed states by stable key and old labels without adding duplicates', () => {
    const plan = planOf({
      entry: 'layers',
      target: { expressions: ['微笑'], mouthShapes: 'basic' },
      basePose: { eyes: 'open', mouth: 'closed' },
      confirmedStates: [
        { id: 'eyes.closed', label: '闭眼', showLayerIds: ['l_1'], hideLayerIds: ['eye_left_white'] },
        { id: 'state_mouth', label: '张嘴', showLayerIds: ['l_2'], hideLayerIds: [] },
        { id: 'mouth.smile', label: '微笑', showLayerIds: ['l_3'], hideLayerIds: ['mouth_line'] },
        { id: 'custom_curious', label: '好奇', showLayerIds: ['l_4'], hideLayerIds: ['eye_left_iris'] }
      ]
    })
    expect(plan.items.filter((item) => item.actionKey === 'eyes.closed')).toHaveLength(1)
    expect(itemOf(plan, 'eyes.closed')).toMatchObject({
      progress: 'present',
      source: 'confirmed_state',
      reason: null
    })
    expect(itemOf(plan, 'mouth.open')).toMatchObject({
      progress: 'needs_repair',
      source: 'confirmed_state',
      reason: '已有状态缺少隐藏图层'
    })
    expect(itemOf(plan, 'mouth.smile')).toMatchObject({ progress: 'present', source: 'confirmed_state' })
    expect(itemOf(plan, 'custom_curious')).toMatchObject({
      label: '好奇',
      progress: 'present',
      custom: true,
      source: 'confirmed_state'
    })
  })

  it('supports single-action retry plans that only contain the requested action', () => {
    const plan = planOf({
      entry: 'layers',
      target: { expressions: ['微笑'], mouthShapes: 'basic' },
      explicitActions: ['mouth.open'],
      onlyExplicitActions: true,
      basePose: { eyes: 'closed', mouth: 'open' }
    })
    expect(plan.items.map((item) => item.actionKey)).toEqual(['default', 'mouth.open'])
    expect(itemOf(plan, 'mouth.open')).toMatchObject({
      progress: 'pending',
      source: 'explicit',
      required: true
    })
  })

  it('attaches matching expression references to planned items and keeps unknown references as custom tasks', () => {
    const plan = planOf({
      entry: 'layers',
      target: { expressions: [], mouthShapes: 'basic' },
      basePose: { eyes: 'open', mouth: 'closed' },
      references: [
        { assetId: 'ast_closed', role: 'expression', label: '表情参考 · 闭眼', expressionKey: 'eyes.closed' },
        { assetId: 'ast_open', role: 'expression', label: '表情参考 · 张嘴', expressionKey: '张嘴' },
        { assetId: 'ast_curious', role: 'expression', label: '表情参考 · 好奇', expressionKey: '好奇' },
        { assetId: 'ast_palette', role: 'palette', label: '配色参考' }
      ]
    })
    expect(itemOf(plan, 'eyes.closed')?.referenceAssetIds).toEqual(['ast_closed'])
    expect(itemOf(plan, 'mouth.open')?.referenceAssetIds).toEqual(['ast_open'])
    expect(itemOf(plan, customFacialActionKey('好奇'))).toMatchObject({
      label: '好奇',
      progress: 'needs_confirmation',
      custom: true,
      referenceAssetIds: ['ast_curious']
    })
    expect(itemOf(plan, 'eyes.closed')?.referenceAssetIds).not.toContain('ast_palette')
  })
})
