import { describe, expect, it } from 'vitest'
import {
  SUITABILITY_CHECK_IDS,
  type SuitabilityCheckId,
  type TargetRequirements
} from '@agent2live/contracts'
import { scriptAuditResultSchema } from '../../../src/domains/live2d/preparation/agent-tools'
import {
  SCRIPT_AUDIT_THRESHOLDS,
  SCRIPT_AUDIT_VERSION,
  runScriptAudit,
  toScriptAuditToolResult,
  type ScriptAuditResult
} from '../../../src/domains/live2d/preparation/audit-script'
import {
  edgeTouching,
  largeCanvas,
  lowResolution,
  montage,
  orientationJpeg,
  solidBackgroundSubject,
  transparentSingle,
  twoSubjects,
  whiteOnWhite,
  type Live2DPreparationFixture
} from '../../helpers/live2d-preparation-fixtures'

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
        ['background.separability', 'warning'],
        ['canvas.bounds', 'pass'],
        ['subject.count', 'pass']
      ]
    },
    {
      name: 'opaque background with high-contrast subject',
      fixture: solidBackgroundSubject,
      expected: [
        ['background.separability', 'pass'],
        ['canvas.bounds', 'pass'],
        ['subject.count', 'pass']
      ]
    },
    {
      name: 'large canvas',
      fixture: largeCanvas,
      expected: [['background.separability', 'warning']]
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

  it('reports display dimensions and display-coordinate bbox for EXIF-oriented images', async () => {
    const result = await audit(orientationJpeg)
    expect(result.width).toBe(300)
    expect(result.height).toBe(400)
    expect(result.foregroundMaskWidth).toBe(300)
    expect(result.foregroundMaskHeight).toBe(400)
    expect(result.foregroundMask).toHaveLength(300 * 400)
    const [left, top, right, bottom] = result.foreground.bbox
    expect(left).toBeGreaterThanOrEqual(0)
    expect(top).toBeGreaterThanOrEqual(0)
    expect(right).toBeLessThan(300)
    expect(bottom).toBeLessThan(400)
    expect(result.metrics.width).toBe(300)
    expect(result.metrics.height).toBe(400)
    expect(checkOf(result, 'canvas.bounds').status).toBe('pass')
  })

  it('downscales large images and maps the bbox back to original coordinates', async () => {
    const result = await audit(largeCanvas)
    expect(result.width).toBe(1024)
    expect(result.height).toBe(1536)
    expect(result.foregroundMaskWidth).toBe(683)
    expect(result.foregroundMaskHeight).toBe(1024)
    expect(result.foregroundMask).toHaveLength(683 * 1024)
    const [left, top, right, bottom] = result.foreground.bbox
    expect(left).toBeGreaterThanOrEqual(0)
    expect(top).toBeGreaterThanOrEqual(0)
    expect(right).toBeLessThan(1024)
    expect(bottom).toBeLessThan(1536)
    expect(result.metrics.bboxWidth).toBeGreaterThan(200)
    expect(result.metrics.bboxWidth).toBeLessThan(600)
    expect(checkOf(result, 'background.separability').status).toBe('warning')
  })

  it('describes montage blockers as disconnected regions rather than a grid', async () => {
    const check = checkOf(await audit(twoSubjects), 'layout.montage')
    expect(check.status).toBe('blocker')
    expect(check.message).toContain('互不连通区域')
    expect(check.message).not.toContain('行')
    expect(check.message).not.toContain('列')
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
      chromaKeyDistance: 12,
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
