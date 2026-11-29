import { describe, expect, it } from 'vitest'
import {
  SUITABILITY_CHECK_IDS,
  type SuitabilityCheckId,
  type TargetRequirements
} from '@agent2live/contracts'
import { scriptAuditResultSchema } from '../src/agent/tools/live2d-preparation'
import {
  SCRIPT_AUDIT_THRESHOLDS,
  SCRIPT_AUDIT_VERSION,
  runScriptAudit,
  toScriptAuditToolResult,
  type ScriptAuditResult
} from '../src/live2d/preparation/audit-script'
import {
  edgeTouching,
  lowResolution,
  montage,
  transparentSingle,
  twoSubjects,
  whiteOnWhite,
  type Live2DPreparationFixture
} from './helpers/live2d-preparation-fixtures'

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

const PIXEL_UNDECIDABLE: SuitabilityCheckId[] = [
  'pose.occlusion',
  'expression.info',
  'text.presence',
  'props.risk',
  'identity.anchors'
]

const REQUIRED_METRICS = [
  'width',
  'height',
  'alphaCoverage',
  'foregroundPixels',
  'componentCount',
  'largestComponentShare',
  'bboxWidth',
  'bboxHeight',
  'backgroundDistance',
  'colorShare'
]

function audit(fixture: Live2DPreparationFixture): Promise<ScriptAuditResult> {
  return runScriptAudit({ assetBytes: fixture.bytes, target: TARGET })
}

function checkOf(result: ScriptAuditResult, id: SuitabilityCheckId): ScriptAuditResult['checks'][number] {
  const check = result.checks.find((candidate) => candidate.id === id)
  if (!check) throw new Error(`missing suitability check ${id}`)
  return check
}

function expectInvariants(result: ScriptAuditResult): void {
  expect(result.schemaVersion).toBe(SCRIPT_AUDIT_VERSION)
  expect(result.checks).toHaveLength(SUITABILITY_CHECK_IDS.length)
  expect(result.checks.map((check) => check.id)).toEqual([...SUITABILITY_CHECK_IDS])
  expect(new Set(result.checks.map((check) => check.id)).size).toBe(SUITABILITY_CHECK_IDS.length)

  const [left, top, right, bottom] = result.foreground.bbox
  expect(left).toBeGreaterThanOrEqual(0)
  expect(top).toBeGreaterThanOrEqual(0)
  expect(right).toBeGreaterThanOrEqual(left)
  expect(bottom).toBeGreaterThanOrEqual(top)
  expect(right).toBeLessThan(result.width)
  expect(bottom).toBeLessThan(result.height)

  expect(result.foregroundMask).toHaveLength(result.foregroundMaskWidth * result.foregroundMaskHeight)
  expect(result.metrics.width).toBe(result.width)
  expect(result.metrics.height).toBe(result.height)
  for (const key of REQUIRED_METRICS) expect(result.metrics[key]).toBeTypeOf('number')
  for (const value of Object.values(result.metrics)) expect(Number.isFinite(value)).toBe(true)

  for (const id of PIXEL_UNDECIDABLE) expect(checkOf(result, id).status).toBe('not_applicable')
  expect(checkOf(result, 'body.range').status).toBe('needs_user')

  for (const check of result.checks) {
    expect(check.message.length).toBeGreaterThan(0)
    expect(check.message.length).toBeLessThanOrEqual(500)
    if (check.confidence !== undefined) {
      expect(check.confidence).toBeGreaterThanOrEqual(0)
      expect(check.confidence).toBeLessThanOrEqual(1)
    }
  }
}

describe('runScriptAudit', () => {
  const cases: Array<{
    name: string
    fixture: Live2DPreparationFixture
    expected: Array<[SuitabilityCheckId, string]>
  }> = [
    {
      name: 'transparent single subject',
      fixture: transparentSingle,
      expected: [
        ['canvas.bounds', 'pass'],
        ['subject.count', 'pass'],
        ['background.separability', 'pass']
      ]
    },
    {
      name: 'white on white',
      fixture: whiteOnWhite,
      expected: [
        ['background.separability', 'blocker'],
        ['canvas.bounds', 'blocker']
      ]
    },
    {
      name: 'two subjects',
      fixture: twoSubjects,
      expected: [['subject.count', 'warning']]
    },
    {
      name: 'montage',
      fixture: montage,
      expected: [['layout.montage', 'blocker']]
    },
    {
      name: 'edge touching',
      fixture: edgeTouching,
      expected: [['canvas.bounds', 'warning']]
    },
    {
      name: 'low resolution',
      fixture: lowResolution,
      expected: [['resolution.min', 'blocker']]
    }
  ]

  for (const testCase of cases) {
    it(`reports the expected checks for ${testCase.name}`, async () => {
      const result = await audit(testCase.fixture)
      expectInvariants(result)
      for (const [id, status] of testCase.expected) {
        expect(checkOf(result, id).status).toBe(status)
      }
    })
  }

  it('counts separated subjects and montage panels', async () => {
    expect((await audit(twoSubjects)).metrics.componentCount).toBe(2)
    expect((await audit(montage)).metrics.componentCount).toBe(4)
  })

  it('does not request user input when hands and feet are not required', async () => {
    const result = await runScriptAudit({
      assetBytes: transparentSingle.bytes,
      target: { ...TARGET, requireHands: false, requireFeet: false }
    })
    expect(checkOf(result, 'body.range').status).toBe('pass')
  })

  it('is deterministic for identical bytes', async () => {
    const first = await audit(transparentSingle)
    const second = await audit(transparentSingle)
    expect(second.checks).toEqual(first.checks)
    expect(second.metrics).toEqual(first.metrics)
    expect(second.foreground).toEqual(first.foreground)
    expect(Buffer.from(second.foregroundMask).equals(Buffer.from(first.foregroundMask))).toBe(true)
  })

  it('produces a tool result that matches the image.inspect schema', async () => {
    const result = await audit(transparentSingle)
    const toolResult = toScriptAuditToolResult(result)
    expect('foregroundMask' in toolResult).toBe(false)
    expect('foregroundMaskWidth' in toolResult).toBe(false)
    expect('foregroundMaskHeight' in toolResult).toBe(false)
    const parsed = scriptAuditResultSchema.safeParse(toolResult)
    expect(parsed.success).toBe(true)
  })

  it('keeps the audit version and thresholds stable', () => {
    expect(SCRIPT_AUDIT_VERSION).toBe('live2d-script-audit/1')
    expect(Object.isFrozen(SCRIPT_AUDIT_THRESHOLDS)).toBe(true)
    expect(SCRIPT_AUDIT_THRESHOLDS).toEqual({
      alphaThreshold: 8,
      maxAnalysisEdge: 1024,
      borderBandRatio: 0.05,
      minComponentAreaRatio: 0.005,
      backgroundDistanceBlocker: 12,
      backgroundDistanceWarning: 30,
      colorQuantizeShift: 3,
      colorShareWarning: 0.98,
      canvasEdgeTolerance: 1,
      canvasBoundsBlockerCoverage: 0.5,
      resolutionPassMin: 1024,
      resolutionWarningMin: 512
    })
  })

  it('rejects malformed image bytes', async () => {
    await expect(
      runScriptAudit({ assetBytes: Buffer.from('not an image'), target: TARGET })
    ).rejects.toThrow()
  })
})
