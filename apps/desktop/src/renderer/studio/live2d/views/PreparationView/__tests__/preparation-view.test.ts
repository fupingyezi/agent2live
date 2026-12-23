import { describe, expect, it } from 'vitest'
import {
  SUITABILITY_CHECK_IDS,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus,
  type SuitabilityReport,
  type TargetRequirements
} from '@agent2live/contracts'
import type { Live2DAuditDto, Live2DEditRunDto } from '../../../api/types'
import {
  auditChecks,
  boardPromptDiff,
  boardPromptSections,
  boardPromptStats,
  canCompletePreparation,
  decisionsForCheck,
  latestAudit,
  pendingCheckIds,
  planRefinementCandidates,
  preparationAuditSubject,
  preparationCheckLabel,
  preparationDecisionsComplete,
  preparationDirty,
  preparationGateItems,
  preparationOverlayBoxes,
  preparationPlanHash,
  preparationSuggestions,
  live2dPreparationCta,
  live2dPreparationPromptIsStale,
  readPreparationPlan,
  readLive2DPreparationV2,
  readyArtCandidates,
  sourceIsLayerReadyInput,
  type PreparationDraft,
  type PreparationPlan
} from '../preparation-view'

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
  statuses: Partial<Record<SuitabilityCheckId, SuitabilityCheckStatus>> = {},
  messages: Partial<Record<SuitabilityCheckId, string>> = {},
  evidence: Partial<Record<SuitabilityCheckId, unknown>> = {}
): SuitabilityReport {
  const checks: SuitabilityCheck[] = SUITABILITY_CHECK_IDS.map((id) => ({
    id,
    status: statuses[id] ?? 'pass',
    message: messages[id] ?? `检查 ${id}`,
    ...(evidence[id] === undefined ? {} : { evidence: evidence[id] as Record<string, unknown> })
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
    resultId: 'default',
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
    candidateOperations: null,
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

describe('Live2D preparation V2 view', () => {
  it('reads no prompt as an empty writable preparation', () => {
    const view = readLive2DPreparationV2({
      source: { kind: 'art_version', assetId: 'asset_source', artVersionId: 'art_1', promptVersionId: 'pv_1' }
    })

    expect(view.boardPrompt).toBeNull()
    expect(view.boardArtAssetId).toBeNull()
    expect(live2dPreparationCta(view)).toBe('write_prompt')
  })

  it('uses the current applied prompt as the only board prompt', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: null
    })

    expect(view.boardPrompt).toBe('完整角色板提示词')
    expect(view.boardPromptHash).toBe('a'.repeat(64))
    expect(live2dPreparationCta(view)).toBe('generate_board')
  })

  it('prioritizes transient agent and proposal states in the primary action', () => {
    const noPrompt = readLive2DPreparationV2({})
    const withPrompt = readLive2DPreparationV2({
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    })

    expect(live2dPreparationCta(noPrompt, { promptRunning: true })).toBe('prompt_running')
    expect(live2dPreparationCta(noPrompt, { promptProposalReady: true })).toBe('apply_prompt')
    expect(live2dPreparationCta(withPrompt, { boardCandidateReady: true })).toBe('accept_board')
    expect(live2dPreparationCta(withPrompt, { boardRunning: true })).toBe('board_running')
  })

  it('keeps an old-prompt board available for layering while marking it stale', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '新的角色板提示词',
      boardPromptHash: 'b'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 3
    })

    expect(live2dPreparationPromptIsStale(view)).toBe(true)
    expect(live2dPreparationCta(view)).toBe('enter_layers')
  })

  it('reads a current board generated from the active prompt', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '当前角色板提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 2,
      ready: true
    })

    expect(live2dPreparationPromptIsStale(view)).toBe(false)
    expect(live2dPreparationCta(view)).toBe('enter_layers')
  })

  it('reads accepted board reference assets and ignores malformed values', () => {
    const view = readLive2DPreparationV2({
      boardArtAssetId: 'asset_board',
      boardReferenceAssets: [
        { assetId: 'asset_expression', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' },
        { assetId: 'asset_palette', role: 'palette', label: '配色参考' }
      ]
    })
    expect(view.boardReferenceAssets).toEqual([
      { assetId: 'asset_expression', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' },
      { assetId: 'asset_palette', role: 'palette', label: '配色参考' }
    ])
    expect(readLive2DPreparationV2({ boardReferenceAssets: [{ role: 'bad' }] }).boardReferenceAssets).toEqual(
      []
    )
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

describe('preparationOverlayBoxes', () => {
  it('maps valid evidence bbox percentages into labeled overlays', () => {
    const audit = makeAudit({
      report: reportWith(
        { 'identity.anchors': 'warning' },
        {},
        {
          'identity.anchors': { bbox: { x: 10, y: 20, width: 30, height: 40 } },
          'canvas.bounds': { bbox: [5, 6, 7, 8] }
        }
      )
    })

    const boxes = preparationOverlayBoxes(audit)

    expect(boxes.find((box) => box.id === 'identity.anchors')).toEqual({
      id: 'identity.anchors',
      label: '身份锚点',
      status: 'warning',
      bounds: { x: 10, y: 20, width: 30, height: 40 }
    })
    expect(boxes.find((box) => box.id === 'canvas.bounds')?.bounds).toEqual({
      x: 5,
      y: 6,
      width: 7,
      height: 8
    })
    expect(preparationCheckLabel('background.separability')).toBe('背景可分性')
  })

  it('returns no boxes without a completed report', () => {
    expect(preparationOverlayBoxes(null)).toEqual([])
    expect(preparationOverlayBoxes(makeAudit({ report: null }))).toEqual([])
  })

  it('keeps bounds null for missing, negative, non-finite, malformed and out-of-range evidence', () => {
    const invalidEvidence: unknown[] = [
      undefined,
      { bbox: null },
      { bbox: [] },
      { bbox: [10, 10, 20] },
      { bbox: [10, 10, -20, 30] },
      { bbox: [Number.NaN, 10, 20, 30] },
      { bbox: [10, 10, Number.POSITIVE_INFINITY, 30] },
      { bbox: { x: 101, y: 10, width: 20, height: 30 } },
      { bbox: { x: 10, y: 10, width: 0, height: 30 } },
      { bbox: { x: 90, y: 10, width: 20, height: 30 } },
      { bbox: { x: 10, y: 10, width: 20, height: 95 } },
      { bbox: { x: '10', y: 10, width: 20, height: 30 } },
      { bbox: { y: 10, width: 20, height: 30 } }
    ]

    for (const evidence of invalidEvidence) {
      const audit = makeAudit({ report: reportWith({}, {}, { 'props.risk': evidence }) })
      const box = preparationOverlayBoxes(audit).find((candidate) => candidate.id === 'props.risk')
      expect(box?.bounds, JSON.stringify(evidence)).toBeNull()
    }
  })
})

describe('preparationSuggestions', () => {
  it('orders blockers before warnings and needs-user checks and drops resolved items', () => {
    const audit = makeAudit({
      report: reportWith({
        'identity.anchors': 'warning',
        'props.risk': 'blocker',
        'expression.info': 'needs_user',
        'color.separation': 'warning'
      })
    })

    expect(preparationSuggestions(audit).map((check) => check.id)).toEqual([
      'props.risk',
      'color.separation',
      'identity.anchors',
      'expression.info'
    ])
    expect(preparationSuggestions(null)).toEqual([])
    expect(preparationSuggestions(makeAudit({ report: null }))).toEqual([])
  })
})

describe('preparationGateItems', () => {
  it('maps the four acceptance checks to gate states with human labels', () => {
    const audit = makeAudit({
      report: reportWith(
        {
          'canvas.bounds': 'pass',
          'background.separability': 'blocker',
          'body.range': 'warning',
          'identity.anchors': 'needs_user'
        },
        { 'background.separability': '背景是渐变并带地面投影' }
      )
    })

    const gates = preparationGateItems(audit)

    expect(gates.map((gate) => [gate.id, gate.label, gate.status])).toEqual([
      ['canvas.bounds', '主体唯一', 'pass'],
      ['background.separability', '背景纯色', 'blocked'],
      ['body.range', '全身入画', 'warning'],
      ['identity.anchors', '双手可见', 'pending']
    ])
    expect(gates.find((gate) => gate.id === 'background.separability')?.detail).toBe('背景是渐变并带地面投影')
    expect(gates.find((gate) => gate.id === 'canvas.bounds')?.detail).toBe('检查 canvas.bounds')
  })

  it('turns decided risks into passed gates instead of leaving a stale blocker', () => {
    const audit = makeAudit({
      report: reportWith({ 'background.separability': 'blocker', 'body.range': 'warning' }),
      decisions: [
        {
          id: 'decision_1',
          decision: 'accept_risk',
          checkIds: ['background.separability'],
          reason: '接受'
        },
        {
          id: 'decision_2',
          decision: 'acknowledge_warnings',
          checkIds: ['body.range'],
          reason: '已确认'
        }
      ]
    })

    const gates = preparationGateItems(audit)

    expect(gates.find((gate) => gate.id === 'background.separability')).toMatchObject({
      status: 'pass',
      detail: '已接受风险'
    })
    expect(gates.find((gate) => gate.id === 'body.range')).toMatchObject({
      status: 'pass',
      detail: '已确认警告'
    })
  })

  it('reports every gate as pending before a report exists', () => {
    expect(preparationGateItems(null).map((gate) => gate.status)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending'
    ])
    expect(preparationGateItems(makeAudit({ report: null, status: 'running' }))[0]?.detail).toBe('审计运行中')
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

describe('boardPromptSections', () => {
  it('groups bracketed headings with the paragraph that follows them', () => {
    expect(boardPromptSections('【角色与气质】\n银白长发。\n\n【画面构成】\n正面全身。')).toEqual([
      { title: '角色与气质', text: '银白长发。' },
      { title: '画面构成', text: '正面全身。' }
    ])
  })

  it('keeps untitled paragraphs and drops headings without body text', () => {
    expect(boardPromptSections('第一段\n\n第二段\n\n【空标题】')).toEqual([
      { title: null, text: '第一段' },
      { title: null, text: '第二段' }
    ])
    expect(boardPromptSections(null)).toEqual([])
  })

  it('counts visible sections and ignores layout whitespace in characters', () => {
    expect(boardPromptStats('【角色】\n银白 长发。\n\n【画面】\n全身。')).toEqual({
      chars: 16,
      sections: 2
    })
  })
})

describe('boardPromptDiff', () => {
  it('pairs changed sections as a removal followed by an addition', () => {
    const diff = boardPromptDiff(
      '【画面构成】\n双手藏在袖子里。\n\n【发丝】\n银白长发。',
      '【画面构成】\n双手完整露出。\n\n【发丝】\n银白长发。'
    )

    expect(diff.removedCount).toBe(1)
    expect(diff.addedCount).toBe(1)
    expect(diff.unchangedCount).toBe(1)
    expect(diff.blocks).toEqual([
      { kind: 'removed', title: '画面构成', text: '双手藏在袖子里。' },
      { kind: 'added', title: '画面构成', text: '双手完整露出。' }
    ])
  })

  it('treats every paragraph as added when there is no current prompt', () => {
    const diff = boardPromptDiff(null, '第一段。\n\n第二段。')

    expect(diff.blocks.map((block) => block.kind)).toEqual(['added', 'added'])
    expect(diff.unchangedCount).toBe(0)
  })

  it('reports sections only present in the current prompt as removed', () => {
    const diff = boardPromptDiff('【旧节】\n旧文。', '【新节】\n新文。')

    expect(diff.blocks).toEqual([
      { kind: 'added', title: '新节', text: '新文。' },
      { kind: 'removed', title: '旧节', text: '旧文。' }
    ])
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

describe('readLive2DPreparationV2 compatibility', () => {
  it('reads old preparation states without facial metadata fields', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '旧提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardReferenceAssets: [
        { assetId: 'asset_ref', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' }
      ],
      boardGenerationCount: 1
    })
    expect(view).toMatchObject({
      boardPrompt: '旧提示词',
      boardArtAssetId: 'asset_board',
      boardArtContentHash: null,
      boardExpressionFailures: [],
      target: null
    })
    expect(view.boardReferenceAssets).toHaveLength(1)
    expect(view.boardReferenceAssets[0]?.expressionMeta).toBeUndefined()
  })
})
