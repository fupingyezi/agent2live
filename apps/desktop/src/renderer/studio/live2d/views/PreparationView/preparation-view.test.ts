import { describe, expect, it } from 'vitest'
import {
  SUITABILITY_CHECK_IDS,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus,
  type SuitabilityReport,
  type TargetRequirements
} from '@agent2live/contracts'
import type { Live2DAuditDto, Live2DEditRunDto } from '../../api/types'
import {
  auditChecks,
  canCompletePreparation,
  decisionsForCheck,
  latestAudit,
  pendingCheckIds,
  planRefinementCandidates,
  preparationAuditSubject,
  preparationDecisionsComplete,
  preparationDirty,
  preparationPlanHash,
  readPreparationPlan,
  readyArtCandidates,
  sourceIsLayerReadyInput,
  type PreparationDraft,
  type PreparationPlan
} from './preparation-view'

const target: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: true,
  expressions: ['smile'],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

const plan: PreparationPlan = {
  schemaVersion: 'live2d-preparation-plan/1',
  target,
  identityAnchors: ['保持发色'],
  promptBlocks: [
    { id: 'identity.preserve', category: 'identity', text: '保持身份', locked: true },
    { id: 'source.notes', category: 'notes', text: '补充说明', locked: false }
  ],
  negativeRules: ['禁止文字'],
  summary: '测试计划'
}

const savedState = { plan, planHash: 'a'.repeat(64), target, identityAnchors: ['保持发色'] }

function makeDraft(overrides: Partial<PreparationDraft> = {}): PreparationDraft {
  return {
    target,
    identityAnchors: ['保持发色'],
    promptBlocks: plan.promptBlocks.map((block) => ({ ...block })),
    negativeRules: [...plan.negativeRules],
    ...overrides
  }
}

function reportWith(
  statuses: Partial<Record<SuitabilityCheckId, SuitabilityCheckStatus>> = {}
): SuitabilityReport {
  const checks: SuitabilityCheck[] = SUITABILITY_CHECK_IDS.map((id) => ({
    id,
    status: statuses[id] ?? 'pass',
    message: `检查 ${id}`
  }))
  const overall = checks.some((check) => check.status === 'blocker')
    ? 'blocker'
    : checks.some((check) => check.status === 'needs_user')
      ? 'incomplete'
      : checks.some((check) => check.status === 'warning')
        ? 'warning'
        : 'pass'
  return {
    schemaVersion: 'live2d-suitability-report/1',
    target,
    overall,
    checks,
    summary: '报告摘要'
  }
}

function makeAudit(overrides: Partial<Live2DAuditDto> = {}): Live2DAuditDto {
  return {
    id: 'audit_1',
    agentRunId: 'run_1',
    live2dProjectVersionId: 'l2dv_1',
    subjectAssetId: 'asset_ready',
    inputHash: 'b'.repeat(64),
    status: 'preview_ready',
    overall: 'pass',
    report: reportWith(),
    decisions: [],
    createdAt: '2026-11-27T08:00:00.000Z',
    finishedAt: '2026-11-27T08:01:00.000Z',
    ...overrides
  }
}

function makeAuditWithDecisions(
  checkIds: SuitabilityCheckId[],
  decision: 'acknowledge_warnings' | 'accept_risk'
) {
  return makeAudit({
    decisions: [{ id: 'decision_1', decision, checkIds, reason: '已核对' }]
  })
}

function makeEditRun(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'edit_1',
    agentRunId: 'run_edit_1',
    documentId: 'doc_1',
    intent: '候选',
    operationSource: 'ai',
    status: 'preview_ready',
    proposalSchema: 'live2d-preparation-ready-art/1',
    proposalHash: 'c'.repeat(64),
    baseRowVersion: 3,
    baseContentHash: 'd'.repeat(64),
    context: {},
    candidateState: null,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    createdAt: '2026-11-27T08:00:00.000Z',
    finishedAt: '2026-11-27T08:01:00.000Z',
    ...overrides
  }
}

describe('latestAudit', () => {
  it('returns the audit with the newest creation time', () => {
    const older = makeAudit({ id: 'audit_old', createdAt: '2026-11-26T08:00:00.000Z' })
    const newer = makeAudit({ id: 'audit_new', createdAt: '2026-11-27T09:00:00.000Z' })

    expect(latestAudit([older, newer])?.id).toBe('audit_new')
    expect(latestAudit([newer, older])?.id).toBe('audit_new')
    expect(latestAudit([])).toBeNull()
  })
})

describe('auditChecks', () => {
  it('returns all twelve checks ordered blockers first and status severity next', () => {
    const report = reportWith({
      'props.risk': 'blocker',
      'expression.info': 'needs_user',
      'color.separation': 'warning',
      'text.presence': 'not_applicable'
    })

    const checks = auditChecks(report)

    expect(checks).toHaveLength(12)
    expect(checks.map((check) => check.id)).toEqual([
      'props.risk',
      'expression.info',
      'color.separation',
      'canvas.bounds',
      'resolution.min',
      'background.separability',
      'subject.count',
      'layout.montage',
      'pose.occlusion',
      'body.range',
      'identity.anchors',
      'text.presence'
    ])
    expect(auditChecks(null)).toEqual([])
  })
})

describe('decisionsForCheck', () => {
  it('matches only the decision that covers the check', () => {
    const audit = makeAuditWithDecisions(['color.separation'], 'acknowledge_warnings')

    expect(decisionsForCheck(audit, 'color.separation').map((decision) => decision.id)).toEqual([
      'decision_1'
    ])
    expect(decisionsForCheck(audit, 'props.risk')).toEqual([])
    expect(decisionsForCheck(null, 'props.risk')).toEqual([])
  })
})

describe('pendingCheckIds', () => {
  it('keeps blocker, needs_user and warning checks without the matching decision pending', () => {
    const audit = makeAudit({
      report: reportWith({
        'props.risk': 'blocker',
        'expression.info': 'needs_user',
        'color.separation': 'warning'
      }),
      decisions: [
        { id: 'decision_1', decision: 'accept_risk', checkIds: ['props.risk'], reason: '接受风险' },
        {
          id: 'decision_2',
          decision: 'acknowledge_warnings',
          checkIds: ['color.separation'],
          reason: '已确认'
        }
      ]
    })

    expect(pendingCheckIds(audit)).toEqual(['expression.info'])
  })

  it('treats a decision of the wrong kind as not covering the check', () => {
    const audit = makeAudit({
      report: reportWith({ 'props.risk': 'blocker' }),
      decisions: [
        { id: 'decision_1', decision: 'acknowledge_warnings', checkIds: ['props.risk'], reason: '错类型' }
      ]
    })

    expect(pendingCheckIds(audit)).toEqual(['props.risk'])
  })

  it('returns nothing when the audit has no report', () => {
    expect(pendingCheckIds(makeAudit({ report: null }))).toEqual([])
    expect(pendingCheckIds(null)).toEqual([])
  })
})

describe('canCompletePreparation', () => {
  it('allows completion only for a preview-ready audit with no pending checks and a layer-ready asset', () => {
    const audit = makeAudit()

    expect(canCompletePreparation({ layerReadyArtAssetId: 'asset_ready' }, audit)).toBe(true)
    expect(
      canCompletePreparation({ layerReadyArtAssetId: 'asset_ready' }, makeAudit({ status: 'running' }))
    ).toBe(false)
    expect(canCompletePreparation({ layerReadyArtAssetId: 'asset_ready' }, makeAudit({ report: null }))).toBe(
      false
    )
    expect(
      canCompletePreparation(
        { layerReadyArtAssetId: 'asset_ready' },
        makeAudit({
          report: reportWith({ 'props.risk': 'blocker' }),
          decisions: []
        })
      )
    ).toBe(false)
    expect(canCompletePreparation({}, audit)).toBe(false)
  })

  it('accepts the explicit source-artwork marker instead of a layer-ready asset', () => {
    const audit = makeAudit({ subjectAssetId: 'asset_source' })

    expect(canCompletePreparation({ useSourceDirectly: true }, audit)).toBe(true)
    expect(
      canCompletePreparation(
        { useSourceDirectly: true },
        makeAudit({ report: reportWith({ 'text.presence': 'warning' }) })
      )
    ).toBe(false)
  })

  it('does not treat the character reference board as a layer-ready input', () => {
    const audit = makeAudit({ subjectAssetId: 'asset_source' })
    const state = { characterReferenceBoardAssetId: 'asset_board' }

    expect(sourceIsLayerReadyInput(state)).toBe(false)
    expect(canCompletePreparation(state, audit)).toBe(false)
  })

  it('keeps the same gating result on repeated completion attempts after the document is ready', () => {
    const audit = makeAudit({ subjectAssetId: 'asset_source' })
    const state = { useSourceDirectly: true, ready: true }

    expect(canCompletePreparation(state, audit)).toBe(true)
    expect(canCompletePreparation(state, audit)).toBe(true)
  })
})

describe('preparationDecisionsComplete', () => {
  it('requires a preview-ready audit without pending checks', () => {
    expect(preparationDecisionsComplete(makeAudit())).toBe(true)
    expect(preparationDecisionsComplete(makeAudit({ status: 'queued' }))).toBe(false)
    expect(preparationDecisionsComplete(makeAudit({ report: reportWith({ 'props.risk': 'blocker' }) }))).toBe(
      false
    )
  })
})

describe('preparationDirty', () => {
  it('is false for the saved draft and true after any editable field changes', () => {
    expect(preparationDirty(makeDraft(), savedState)).toBe(false)

    const changedBlock = makeDraft({
      promptBlocks: [
        { ...plan.promptBlocks[0]!, text: '被修改的锁定块' },
        { ...plan.promptBlocks[1]!, text: '新补充' }
      ]
    })
    expect(preparationDirty(changedBlock, savedState)).toBe(true)

    const changedTarget = makeDraft({ target: { ...target, expressions: ['smile', 'blink'] } })
    expect(preparationDirty(changedTarget, savedState)).toBe(true)

    expect(preparationDirty(makeDraft({ negativeRules: ['新增禁止项'] }), savedState)).toBe(true)
    expect(preparationDirty(makeDraft({ identityAnchors: ['保持发色', '保持瞳色'] }), savedState)).toBe(true)
  })

  it('compares against the target when no plan has been generated yet', () => {
    const emptyDraft = makeDraft({ identityAnchors: [], promptBlocks: [], negativeRules: [] })

    expect(preparationDirty(emptyDraft, { target })).toBe(false)
    expect(preparationDirty({ ...emptyDraft, target: { ...target, bodyRange: 'bust' } }, { target })).toBe(
      true
    )
  })
})

describe('readPreparationPlan', () => {
  it('parses a stored plan and rejects malformed state', () => {
    expect(readPreparationPlan({ plan })).toEqual(plan)
    expect(readPreparationPlan({ plan: { ...plan, promptBlocks: 'bad' } })).toBeNull()
    expect(readPreparationPlan({})).toBeNull()
  })
})

describe('preparationAuditSubject', () => {
  it('prefers a layer-ready asset and otherwise falls back to the source artwork', () => {
    expect(preparationAuditSubject({ layerReadyArtAssetId: 'asset_ready' }, 'asset_source')).toBe(
      'asset_ready'
    )
    expect(preparationAuditSubject({}, 'asset_source')).toBe('asset_source')
    expect(preparationAuditSubject({}, null)).toBeNull()
  })
})

describe('planRefinementCandidates', () => {
  it('selects only preview-ready plan refinement runs', () => {
    const refinement = makeEditRun({
      id: 'edit_plan',
      proposalSchema: 'live2d-preparation-plan/1',
      context: { refinedPlanHash: 'e'.repeat(64) }
    })
    const readyArt = makeEditRun({ id: 'edit_art' })
    const rejectedRefinement = makeEditRun({
      id: 'edit_plan_rejected',
      proposalSchema: 'live2d-preparation-plan/1',
      status: 'rejected'
    })

    expect(planRefinementCandidates([refinement, readyArt, rejectedRefinement]).map((run) => run.id)).toEqual(
      ['edit_plan']
    )
  })
})

describe('readyArtCandidates', () => {
  it('selects only preview-ready layer-ready artwork runs', () => {
    const readyArt = makeEditRun({ id: 'edit_art' })
    const refinement = makeEditRun({ id: 'edit_plan', proposalSchema: 'live2d-preparation-plan/1' })
    const staleArt = makeEditRun({ id: 'edit_stale', status: 'stale' })

    expect(readyArtCandidates([readyArt, refinement, staleArt]).map((run) => run.id)).toEqual(['edit_art'])
  })
})

describe('preparationPlanHash', () => {
  it('hashes the canonical JSON of the plan independently of key order', async () => {
    const reordered = {
      summary: plan.summary,
      negativeRules: plan.negativeRules,
      promptBlocks: plan.promptBlocks,
      identityAnchors: plan.identityAnchors,
      target: {
        background: target.background,
        motionRange: target.motionRange,
        mouthShapes: target.mouthShapes,
        expressions: target.expressions,
        requireFeet: target.requireFeet,
        requireHands: target.requireHands,
        bodyRange: target.bodyRange,
        schemaVersion: target.schemaVersion
      },
      schemaVersion: plan.schemaVersion
    }

    expect(await preparationPlanHash(plan)).toMatch(/^[0-9a-f]{64}$/)
    expect(await preparationPlanHash(reordered)).toBe(await preparationPlanHash(plan))
  })
})
