import { afterEach, describe, expect, it } from 'vitest'
import {
  SUITABILITY_CHECK_IDS,
  suitabilityReportSchema,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus,
  type SuitabilityReport,
  type TargetRequirements,
  type VisionObservation
} from '@agent2live/contracts'
import {
  createPreparationObserveCallback,
  preparationObserveInputSchema
} from '../src/agent/tools/live2d-preparation'
import { VISION_BLOCKER_CONFIDENCE, mergeAudit } from '../src/live2d/preparation/merge'
import { createTestApp, type TestApp } from './helpers/app'
import { transparentSingle } from './helpers/live2d-preparation-fixtures'

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: false,
  expressions: ['smile'],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

const SEMANTIC_IDS: readonly SuitabilityCheckId[] = [
  'pose.occlusion',
  'expression.info',
  'text.presence',
  'props.risk',
  'identity.anchors'
]

const STRUCTURAL_BLOCKER_IDS: readonly SuitabilityCheckId[] = [
  'text.presence',
  'layout.montage',
  'subject.count'
]

function scriptAudit(overrides: Partial<Record<SuitabilityCheckId, SuitabilityCheckStatus>> = {}): {
  checks: SuitabilityCheck[]
} {
  return {
    checks: SUITABILITY_CHECK_IDS.map((id) => ({
      id,
      status: overrides[id] ?? (SEMANTIC_IDS.includes(id) ? 'not_applicable' : 'pass'),
      message: `${id} 脚本检查`
    }))
  }
}

interface VisionEntry {
  id: SuitabilityCheckId
  status: 'pass' | 'warning' | 'blocker' | 'needs_user'
  confidence?: number
  message?: string
}

function visionAudit(entries: VisionEntry[]): VisionObservation {
  return {
    schemaVersion: 'live2d-vision-observation/1',
    checks: entries.map((entry) => ({
      id: entry.id,
      status: entry.status,
      message: entry.message ?? `${entry.id} 视觉检查`,
      confidence: entry.confidence ?? 0.9
    })),
    summary: '视觉摘要'
  }
}

function merge(
  scriptOverrides: Partial<Record<SuitabilityCheckId, SuitabilityCheckStatus>> = {},
  vision: VisionObservation | null
): SuitabilityReport {
  return mergeAudit({ script: scriptAudit(scriptOverrides), vision, target: TARGET })
}

function checkOf(report: SuitabilityReport, id: SuitabilityCheckId): SuitabilityCheck {
  const check = report.checks.find((candidate) => candidate.id === id)
  if (!check) throw new Error(`missing check ${id}`)
  return check
}

describe('mergeAudit evidence rules', () => {
  it('turns a script blocker plus a vision pass into a user decision', () => {
    const report = merge(
      { 'canvas.bounds': 'blocker' },
      visionAudit([{ id: 'canvas.bounds', status: 'pass' }])
    )
    const check = checkOf(report, 'canvas.bounds')
    expect(check.status).toBe('needs_user')
    expect(check.message).toContain('冲突')
  })

  it('turns a script blocker plus a vision warning into a user decision', () => {
    const report = merge(
      { 'canvas.bounds': 'blocker' },
      visionAudit([{ id: 'canvas.bounds', status: 'warning' }])
    )
    expect(checkOf(report, 'canvas.bounds').status).toBe('needs_user')
  })

  it('keeps a script blocker when vision cannot decide or also blocks', () => {
    for (const status of ['needs_user', 'blocker'] as const) {
      const report = merge({ 'canvas.bounds': 'blocker' }, visionAudit([{ id: 'canvas.bounds', status }]))
      expect(checkOf(report, 'canvas.bounds').status).toBe('blocker')
    }
  })

  it('downgrades a low-confidence vision blocker to a warning that names the confidence', () => {
    const report = merge(
      {},
      visionAudit([{ id: 'canvas.bounds', status: 'blocker', confidence: VISION_BLOCKER_CONFIDENCE - 0.05 }])
    )
    const check = checkOf(report, 'canvas.bounds')
    expect(check.status).toBe('warning')
    expect(check.message).toContain('置信度')
    expect(check.message).toContain('0.75')
  })

  it('keeps a confident vision blocker as a blocker at the threshold', () => {
    for (const confidence of [VISION_BLOCKER_CONFIDENCE, 0.95]) {
      const report = merge({}, visionAudit([{ id: 'canvas.bounds', status: 'blocker', confidence }]))
      expect(checkOf(report, 'canvas.bounds').status).toBe('blocker')
    }
  })

  it('keeps structural blockers regardless of vision confidence', () => {
    for (const id of STRUCTURAL_BLOCKER_IDS) {
      const report = merge({}, visionAudit([{ id, status: 'blocker', confidence: 0.2 }]))
      expect(checkOf(report, id).status).toBe('blocker')
    }
  })

  it('marks semantic checks incomplete when vision is disabled', () => {
    const report = merge({ 'canvas.bounds': 'warning' }, null)
    for (const id of SEMANTIC_IDS) {
      const check = checkOf(report, id)
      expect(check.status).toBe('needs_user')
      expect(check.message).toContain('视觉检测未启用')
    }
    expect(checkOf(report, 'canvas.bounds').status).toBe('warning')
    expect(checkOf(report, 'resolution.min').status).toBe('pass')
  })

  it('marks semantic checks incomplete when vision omits their result', () => {
    const report = merge({}, visionAudit([]))
    for (const id of SEMANTIC_IDS) {
      expect(checkOf(report, id).status).toBe('needs_user')
    }
    expect(checkOf(report, 'canvas.bounds').status).toBe('pass')
  })

  it('keeps a script warning when vision passes the same check', () => {
    const report = merge(
      { 'color.separation': 'warning' },
      visionAudit([{ id: 'color.separation', status: 'pass' }])
    )
    const check = checkOf(report, 'color.separation')
    expect(check.status).toBe('warning')
    expect(check.message).toContain('脚本检查')
  })

  it('lets vision pass a check the script could not decide', () => {
    const report = merge({}, visionAudit([{ id: 'pose.occlusion', status: 'pass' }]))
    expect(checkOf(report, 'pose.occlusion').status).toBe('pass')
  })

  it('raises a script needs_user result only when vision blocks', () => {
    const passed = merge({ 'body.range': 'needs_user' }, visionAudit([{ id: 'body.range', status: 'pass' }]))
    expect(checkOf(passed, 'body.range').status).toBe('needs_user')

    const blocked = merge(
      { 'body.range': 'needs_user' },
      visionAudit([{ id: 'body.range', status: 'blocker' }])
    )
    expect(checkOf(blocked, 'body.range').status).toBe('blocker')
  })

  it('derives the overall status from the merged checks and keeps the target', () => {
    const blocked = merge(
      { 'canvas.bounds': 'blocker', 'resolution.min': 'warning' },
      visionAudit([{ id: 'pose.occlusion', status: 'warning' }])
    )
    expect(blocked.overall).toBe('blocker')
    expect(blocked.target).toEqual(TARGET)

    const incomplete = merge({}, visionAudit([]))
    expect(incomplete.overall).toBe('incomplete')

    const warned = merge(
      { 'resolution.min': 'warning' },
      visionAudit(SEMANTIC_IDS.map((id) => ({ id, status: 'pass' as const })))
    )
    expect(warned.overall).toBe('warning')

    const passed = merge({}, visionAudit(SEMANTIC_IDS.map((id) => ({ id, status: 'pass' as const }))))
    expect(passed.overall).toBe('pass')

    for (const report of [blocked, incomplete, warned, passed]) {
      expect(suitabilityReportSchema.safeParse(report).success).toBe(true)
      expect(report.checks.map((check) => check.id)).toEqual([...SUITABILITY_CHECK_IDS])
      expect(report.summary.length).toBeLessThanOrEqual(2000)
      expect(report.summary).toContain('项检查')
    }
  })

  it('keeps ready-art text and montage blockers at low confidence', () => {
    const report = merge(
      {},
      visionAudit([
        { id: 'text.presence', status: 'blocker', confidence: 0.3 },
        { id: 'layout.montage', status: 'blocker', confidence: 0.3 }
      ])
    )
    expect(checkOf(report, 'text.presence').status).toBe('blocker')
    expect(checkOf(report, 'layout.montage').status).toBe('blocker')
    expect(report.overall).toBe('blocker')
    expect(report.summary).toContain('text.presence')
    expect(report.summary).toContain('layout.montage')
  })
})

describe('createPreparationObserveCallback', () => {
  let ctx: TestApp | null = null

  afterEach(async () => {
    await ctx?.close()
    ctx = null
  })

  async function observeFixture(cropIds: Array<'head' | 'hands' | 'feet'>) {
    ctx = await createTestApp()
    const uploaded = await ctx.services.assets.ingestUpload({
      bytes: transparentSingle.bytes,
      declaredMime: 'image/png',
      originalName: 'subject.png',
      requestId: 'req_observe_fixture',
      traceId: 'trace_observe_fixture'
    })
    const observe = createPreparationObserveCallback({ assets: ctx.services.assets })
    const result = await observe(
      {
        projectVersionId: 'l2dpv_fixture',
        subjectAssetId: uploaded.asset.id,
        cropIds
      },
      { runId: 'arun_observe_fixture', signal: new AbortController().signal }
    )
    return { result, app: ctx }
  }

  it('returns head, hands and feet crops in requested order as distinct PNG assets', async () => {
    const { result, app } = await observeFixture(['head', 'hands', 'feet'])

    expect(result.schemaVersion).toBe('live2d-vision-observe/1')
    expect(result.crops.map((crop) => crop.cropId)).toEqual(['head', 'hands', 'feet'])
    expect(new Set(result.crops.map((crop) => crop.assetId)).size).toBe(3)
    expect(result.crops.map((crop) => `${crop.width}x${crop.height}`)).toEqual([
      '1024x358',
      '1024x359',
      '1024x307'
    ])
    for (const crop of result.crops) {
      expect(crop.mediaType).toBe('image/png')
      const asset = app.services.assets.getAsset(crop.assetId)
      expect(asset.mediaType).toBe('image/png')
      expect(asset.width).toBe(crop.width)
      expect(asset.height).toBe(crop.height)
    }
  })

  it('preserves the requested subset order', async () => {
    const { result } = await observeFixture(['feet', 'head'])
    expect(result.crops.map((crop) => crop.cropId)).toEqual(['feet', 'head'])
    expect(result.crops.map((crop) => crop.height)).toEqual([307, 358])
  })

  it('rejects unknown, duplicate, empty and oversized crop lists', () => {
    const base = { projectVersionId: 'l2dpv_fixture', subjectAssetId: 'ast_subject' }
    expect(
      preparationObserveInputSchema.safeParse({ ...base, cropIds: ['head', 'hands', 'feet'] }).success
    ).toBe(true)
    for (const cropIds of [['torso'], ['head', 'head'], [], ['head', 'hands', 'feet', 'head']]) {
      expect(preparationObserveInputSchema.safeParse({ ...base, cropIds }).success).toBe(false)
    }
  })
})
