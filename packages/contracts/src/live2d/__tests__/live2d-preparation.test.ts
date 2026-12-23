import { describe, expect, it } from 'vitest'
import {
  LIVE2D_AUDIT_DECISIONS,
  LIVE2D_AUDIT_STATUSES,
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  SUITABILITY_CHECK_IDS,
  SUITABILITY_CHECK_STATUSES,
  SUITABILITY_OVERALL,
  boardReferenceAssetsSchema,
  decisionLive2DAuditInputSchema,
  generateReadyArtInputSchema,
  live2dBoardGenerateInputSchema,
  live2dBoardPromptInputSchema,
  live2dBoardPromptReplaceInputSchema,
  live2dBoardGenerationSchema,
  live2dBoardPromptSchema,
  markLive2DPreparationReadyInputSchema,
  startLive2DAuditInputSchema,
  suitabilityReportSchema,
  targetRequirementsSchema,
  visionObservationSchema
} from '../live2d-preparation'
import type {
  Live2DAuditDto,
  SuitabilityCheckId,
  SuitabilityCheckStatus,
  SuitabilityReport,
  TargetRequirements,
  VisionObservation
} from '../live2d-preparation'

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: false,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

function checksWith(
  statusByCheck: Partial<Record<SuitabilityCheckId, SuitabilityCheckStatus>> = {}
): Array<{ id: SuitabilityCheckId; status: SuitabilityCheckStatus; message: string }> {
  return SUITABILITY_CHECK_IDS.map((id) => ({
    id,
    status: statusByCheck[id] ?? 'pass',
    message: '检查完成'
  }))
}

function reportWith(overrides: Partial<SuitabilityReport> = {}): SuitabilityReport {
  return {
    schemaVersion: 'live2d-suitability-report/1',
    target: TARGET,
    overall: 'pass',
    checks: checksWith(),
    summary: '原图满足分层要求',
    ...overrides
  }
}

describe('Live2D suitability constants', () => {
  it('fixes the twelve check ids used by reports, vision and decisions', () => {
    expect(SUITABILITY_CHECK_IDS).toEqual([
      'canvas.bounds',
      'resolution.min',
      'background.separability',
      'color.separation',
      'subject.count',
      'layout.montage',
      'pose.occlusion',
      'body.range',
      'expression.info',
      'text.presence',
      'props.risk',
      'identity.anchors'
    ])
    expect(SUITABILITY_CHECK_STATUSES).toEqual(['pass', 'warning', 'blocker', 'needs_user', 'not_applicable'])
    expect(SUITABILITY_OVERALL).toEqual(['pass', 'warning', 'blocker', 'incomplete'])
    expect(LIVE2D_AUDIT_DECISIONS).toEqual(['acknowledge_warnings', 'accept_risk'])
    expect(LIVE2D_AUDIT_STATUSES).toEqual(['queued', 'running', 'preview_ready', 'failed', 'stale'])
  })
})

describe('Live2D target requirements', () => {
  it('fills defaults and accepts optional notes', () => {
    const parsed = targetRequirementsSchema.parse({
      schemaVersion: 'live2d-target-requirements/1',
      bodyRange: 'half_body',
      requireHands: false,
      requireFeet: false,
      notes: '腰以上半身'
    })
    expect(parsed).toEqual({
      schemaVersion: 'live2d-target-requirements/1',
      bodyRange: 'half_body',
      requireHands: false,
      requireFeet: false,
      expressions: [],
      mouthShapes: 'basic',
      motionRange: 'medium',
      background: 'transparent',
      notes: '腰以上半身'
    })
    expect(targetRequirementsSchema.parse(TARGET)).toEqual(TARGET)
  })

  it('rejects unknown keys, unknown enum values and over-long lists', () => {
    expect(() => targetRequirementsSchema.parse({ ...TARGET, extra: true })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, bodyRange: 'quarter_body' })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, schemaVersion: 'v2' })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, requireHands: 'yes' })).toThrow()
    expect(() =>
      targetRequirementsSchema.parse({
        ...TARGET,
        expressions: Array.from({ length: 21 }, (_, index) => `exp-${index}`)
      })
    ).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, expressions: [''] })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, expressions: ['a'.repeat(41)] })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, notes: 'a'.repeat(2001) })).toThrow()
  })
})

describe('Live2D suitability reports', () => {
  it('accepts a report covering all twelve checks once', () => {
    expect(suitabilityReportSchema.parse(reportWith())).toMatchObject({ overall: 'pass' })
    expect(
      suitabilityReportSchema.parse(
        reportWith({ overall: 'warning', checks: checksWith({ 'color.separation': 'warning' }) })
      ).overall
    ).toBe('warning')
    expect(
      suitabilityReportSchema.parse(
        reportWith({ overall: 'incomplete', checks: checksWith({ 'pose.occlusion': 'needs_user' }) })
      ).overall
    ).toBe('incomplete')
    expect(
      suitabilityReportSchema.parse(
        reportWith({ overall: 'blocker', checks: checksWith({ 'body.range': 'blocker' }) })
      ).overall
    ).toBe('blocker')
  })

  it('derives overall from the worst check and rejects inconsistencies', () => {
    const passWithBlocker = reportWith({ checks: checksWith({ 'body.range': 'blocker' }) })
    expect(() => suitabilityReportSchema.parse(passWithBlocker)).toThrow(/overall/i)

    const blockerWithoutBlocker = reportWith({ overall: 'blocker' })
    expect(() => suitabilityReportSchema.parse(blockerWithoutBlocker)).toThrow(/overall/i)

    const warningAsPass = reportWith({ checks: checksWith({ 'text.presence': 'warning' }) })
    expect(() => suitabilityReportSchema.parse(warningAsPass)).toThrow(/overall/i)

    const needsUserAsWarning = reportWith({
      overall: 'warning',
      checks: checksWith({ 'identity.anchors': 'needs_user' })
    })
    expect(() => suitabilityReportSchema.parse(needsUserAsWarning)).toThrow(/overall/i)
  })

  it('requires every check id exactly once', () => {
    const checks = checksWith()
    expect(() => suitabilityReportSchema.parse(reportWith({ checks: checks.slice(1) }))).toThrow()
    expect(() =>
      suitabilityReportSchema.parse(reportWith({ checks: [...checks.slice(0, 11), { ...checks[0]! }] }))
    ).toThrow()
    expect(() =>
      suitabilityReportSchema.parse(
        reportWith({
          checks: [...checks, { id: 'canvas.bounds', status: 'pass', message: '重复' }]
        })
      )
    ).toThrow()
  })

  it('rejects unknown report fields and over-long summaries', () => {
    expect(() => suitabilityReportSchema.parse({ ...reportWith(), extra: true })).toThrow()
    expect(() => suitabilityReportSchema.parse(reportWith({ summary: 'a'.repeat(2001) }))).toThrow()
    expect(() =>
      suitabilityReportSchema.parse(
        reportWith({ checks: [{ id: 'canvas.bounds', status: 'pass', message: '' }] })
      )
    ).toThrow()
  })
})

describe('Live2D vision observations', () => {
  it('accepts bounded observations with confidence and identity anchors', () => {
    const observation = {
      schemaVersion: 'live2d-vision-observation/1',
      checks: [
        { id: 'canvas.bounds', status: 'warning', message: '主体离边缘过近', confidence: 0.7 },
        {
          id: 'background.separability',
          status: 'blocker',
          message: '白发白底无法分离',
          confidence: 0.93,
          evidence: { sampledEdge: 'low-contrast' }
        }
      ],
      identityAnchors: ['银色短发', '红色围巾'],
      summary: '需要对比背景重制'
    } satisfies VisionObservation
    expect(visionObservationSchema.parse(observation)).toEqual(observation)
  })

  it('rejects unknown statuses, out-of-range confidence and over-long anchors', () => {
    const baseObservation = {
      schemaVersion: 'live2d-vision-observation/1'
    }
    expect(() =>
      visionObservationSchema.parse({
        ...baseObservation,
        checks: [{ id: 'canvas.bounds', status: 'not_applicable', message: 'n/a', confidence: 0.5 }]
      })
    ).toThrow()
    expect(() =>
      visionObservationSchema.parse({
        ...baseObservation,
        checks: [{ id: 'canvas.bounds', status: 'pass', message: 'ok', confidence: 1.2 }]
      })
    ).toThrow()
    expect(() =>
      visionObservationSchema.parse({
        ...baseObservation,
        checks: Array.from({ length: 13 }, () => ({
          id: 'canvas.bounds',
          status: 'pass',
          message: 'ok',
          confidence: 0.5
        }))
      })
    ).toThrow()
    expect(() =>
      visionObservationSchema.parse({
        ...baseObservation,
        checks: [],
        identityAnchors: Array.from({ length: 21 }, (_, index) => `anchor-${index}`)
      })
    ).toThrow()
    expect(() =>
      visionObservationSchema.parse({ ...baseObservation, checks: [], summary: 'a'.repeat(2001) })
    ).toThrow()
    expect(() => visionObservationSchema.parse({ ...baseObservation, checks: [], extra: true })).toThrow()
  })
})

describe('Live2D audit inputs', () => {
  it('starts an audit from the subject asset, target and optional consent-bound vision settings', () => {
    expect(startLive2DAuditInputSchema.parse({ subjectAssetId: 'ast_01H', target: TARGET })).toEqual({
      subjectAssetId: 'ast_01H',
      target: TARGET
    })
    expect(
      startLive2DAuditInputSchema.parse({
        subjectAssetId: 'ast_01H',
        target: TARGET,
        vision: { connectionId: 'conn_01H', modelId: 'vision-1', consentToken: 'consent-1' }
      })
    ).toMatchObject({ vision: { modelId: 'vision-1', consentToken: 'consent-1' } })
    expect(() =>
      startLive2DAuditInputSchema.parse({ subjectAssetId: 'a'.repeat(65), target: TARGET })
    ).toThrow()
    expect(() =>
      startLive2DAuditInputSchema.parse({
        subjectAssetId: 'ast_01H',
        target: TARGET,
        vision: { connectionId: 'conn_01H', modelId: 'vision-1', consentToken: '' }
      })
    ).toThrow()
    expect(() =>
      startLive2DAuditInputSchema.parse({
        subjectAssetId: 'ast_01H',
        target: TARGET,
        vision: { connectionId: 'conn_01H', modelId: 'vision-1', consentToken: 'c', extra: true }
      })
    ).toThrow()
  })

  it('accepts unique decisions over known checks only', () => {
    expect(
      decisionLive2DAuditInputSchema.parse({
        decision: 'accept_risk',
        checkIds: ['background.separability', 'props.risk'],
        reason: '  接受白背景与道具风险  '
      })
    ).toEqual({
      decision: 'accept_risk',
      checkIds: ['background.separability', 'props.risk'],
      reason: '接受白背景与道具风险'
    })
    expect(() =>
      decisionLive2DAuditInputSchema.parse({
        decision: 'acknowledge_warnings',
        checkIds: ['props.risk', 'props.risk'],
        reason: '重复'
      })
    ).toThrow()
    expect(() =>
      decisionLive2DAuditInputSchema.parse({ decision: 'accept_risk', checkIds: [], reason: '空' })
    ).toThrow()
    expect(() =>
      decisionLive2DAuditInputSchema.parse({
        decision: 'accept_risk',
        checkIds: ['unknown.check'],
        reason: '未知'
      })
    ).toThrow()
    expect(() =>
      decisionLive2DAuditInputSchema.parse({
        decision: 'accept_risk',
        checkIds: ['props.risk'],
        reason: 'a'.repeat(1001)
      })
    ).toThrow()
    expect(() =>
      decisionLive2DAuditInputSchema.parse({
        decision: 'accept_risk',
        checkIds: ['props.risk'],
        reason: 'x',
        extra: true
      })
    ).toThrow()
  })

  it('marks preparation ready from one audit id only', () => {
    expect(markLive2DPreparationReadyInputSchema.parse({ auditId: 'l2daud_01H' })).toEqual({
      auditId: 'l2daud_01H'
    })
    expect(() => markLive2DPreparationReadyInputSchema.parse({})).toThrow()
    expect(() => markLive2DPreparationReadyInputSchema.parse({ auditId: '' })).toThrow()
    expect(() => markLive2DPreparationReadyInputSchema.parse({ auditId: 'a'.repeat(65) })).toThrow()
    expect(() =>
      markLive2DPreparationReadyInputSchema.parse({ auditId: 'l2daud_01H', ready: true })
    ).toThrow()
  })

  it('bounds ready art generation to a plan hash and 2-4 candidates', () => {
    expect(generateReadyArtInputSchema.parse({ planHash: 'a'.repeat(64), count: 2 })).toEqual({
      planHash: 'a'.repeat(64),
      count: 2
    })
    expect(generateReadyArtInputSchema.parse({ planHash: 'b'.repeat(64), count: 4 }).count).toBe(4)
    expect(() => generateReadyArtInputSchema.parse({ planHash: 'a'.repeat(64), count: 1 })).toThrow()
    expect(() => generateReadyArtInputSchema.parse({ planHash: 'a'.repeat(64), count: 5 })).toThrow()
    expect(() => generateReadyArtInputSchema.parse({ planHash: 'a'.repeat(64), count: 2.5 })).toThrow()
    expect(() => generateReadyArtInputSchema.parse({ planHash: 'a'.repeat(63), count: 2 })).toThrow()
    expect(() => generateReadyArtInputSchema.parse({ planHash: 'A'.repeat(64), count: 2 })).toThrow()
    expect(() =>
      generateReadyArtInputSchema.parse({ planHash: 'a'.repeat(64), count: 2, extra: true })
    ).toThrow()
  })
})

describe('Live2D audit DTO', () => {
  it('exposes the report and decisions consumed by services and routes', () => {
    const report = suitabilityReportSchema.parse(
      reportWith({ overall: 'warning', checks: checksWith({ 'color.separation': 'warning' }) })
    )
    const audit = {
      id: 'l2da_01H',
      agentRunId: 'arun_01H',
      live2dProjectVersionId: 'l2dpv_01H',
      subjectAssetId: 'ast_01H',
      inputHash: 'a'.repeat(64),
      status: 'preview_ready',
      overall: 'warning',
      report,
      decisions: [
        {
          id: 'l2dad_01H',
          decision: 'acknowledge_warnings',
          checkIds: ['color.separation'],
          reason: '相近色有可见轮廓，可修复'
        }
      ],
      createdAt: 1,
      finishedAt: 2
    } satisfies Live2DAuditDto
    expect(audit.report?.overall).toBe('warning')
    expect(audit.decisions[0]?.checkIds).toEqual(['color.separation'])
  })
})

describe('Live2D character board contracts', () => {
  it('accepts one complete prompt and rejects an empty prompt', () => {
    expect(LIVE2D_BOARD_PROMPT_SCHEMA).toBe('live2d-board-prompt/1')
    expect(
      live2dBoardPromptSchema.parse({
        schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
        prompt: '单角色正面主视图，透明背景，双手完整可见。'
      })
    ).toEqual({
      schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
      prompt: '单角色正面主视图，透明背景，双手完整可见。'
    })
    expect(() =>
      live2dBoardPromptSchema.parse({ schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA, prompt: '   ' })
    ).toThrow()
    expect(() =>
      live2dBoardPromptSchema.parse({
        schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
        prompt: 'a'.repeat(30_001)
      })
    ).toThrow()
  })

  it('accepts a generated board main image with reference assets and frozen prompt provenance', () => {
    expect(LIVE2D_BOARD_GENERATION_SCHEMA).toBe('live2d-board-generation/1')
    expect(
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        boardReferenceAssets: [
          { assetId: 'ast_expression', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' },
          { assetId: 'ast_palette', role: 'palette', label: '配色参考' }
        ],
        promptHash: 'a'.repeat(64),
        generationSeq: 3,
        providerVersion: 'image-model-1'
      })
    ).toMatchObject({
      assetId: 'ast_board',
      generationSeq: 3,
      boardReferenceAssets: [
        { assetId: 'ast_expression', role: 'expression', expressionKey: '闭眼' },
        { assetId: 'ast_palette', role: 'palette' }
      ]
    })
    expect(
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        promptHash: 'a'.repeat(64),
        generationSeq: 3,
        providerVersion: 'image-model-1'
      })
    ).toMatchObject({ assetId: 'ast_board', generationSeq: 3, boardReferenceAssets: [] })
    expect(() =>
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        promptHash: 'a'.repeat(64),
        generationSeq: 0,
        providerVersion: 'image-model-1',
        extra: true
      })
    ).toThrow()
  })

  it('validates board prompt creation, manual replacement and generation inputs', () => {
    expect(
      live2dBoardPromptInputSchema.parse({
        feedback: '让手露出来',
        model: { connectionId: 'conn_vision', modelId: 'vision-1' }
      })
    ).toEqual({
      feedback: '让手露出来',
      model: { connectionId: 'conn_vision', modelId: 'vision-1' }
    })
    expect(live2dBoardPromptReplaceInputSchema.parse({ prompt: '完整提示词' })).toEqual({
      prompt: '完整提示词'
    })
    expect(live2dBoardGenerateInputSchema.parse({ boardPromptHash: 'b'.repeat(64) })).toEqual({
      boardPromptHash: 'b'.repeat(64)
    })
    expect(() => live2dBoardPromptReplaceInputSchema.parse({ prompt: '  ' })).toThrow()
    expect(() => live2dBoardGenerateInputSchema.parse({ boardPromptHash: 'B'.repeat(64) })).toThrow()
  })
})

describe('Live2D board reference contracts', () => {
  it('accepts explicit empty references and external references without action metadata', () => {
    expect(
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        boardReferenceAssets: [],
        promptHash: 'a'.repeat(64),
        generationSeq: 3,
        providerVersion: 'image-model-1'
      }).boardReferenceAssets
    ).toEqual([])
    expect(
      boardReferenceAssetsSchema.parse([
        { assetId: 'ast_ref', role: 'expression', label: '表情参考 · 闭眼', expressionKey: 'eyes.closed' },
        { assetId: 'ast_palette', role: 'palette', label: '配色参考' }
      ])
    ).toEqual([
      { assetId: 'ast_ref', role: 'expression', label: '表情参考 · 闭眼', expressionKey: 'eyes.closed' },
      { assetId: 'ast_palette', role: 'palette', label: '配色参考' }
    ])
  })
})
