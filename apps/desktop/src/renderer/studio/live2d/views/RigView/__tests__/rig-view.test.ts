import { describe, expect, it } from 'vitest'
import type { Live2DProbe } from '@agent2live/live2d-runtime'
import type { Live2DLayerDocumentState, Live2DRigDocumentState } from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto, ModelBuildDto } from '../../../api/types'
import {
  boundRigState,
  buildCanvasTransform,
  buildFailureMessage,
  buildProgressState,
  buildSourceLabel,
  buildStartBlockReason,
  defaultBuildId,
  handoffGate,
  isPreviewableBuild,
  latestHandoffReadyBuild,
  readRigDocumentState,
  rigBindingNotice,
  rigCandidateAcceptBlockReason,
  rigCandidateSummary,
  rigGateItems,
  rigLayerRootCause,
  rigPartRows,
  rigProbePlan,
  rigProbeRecordMatchesBuild,
  stageValidationBlockReason,
  stageValidationInputFromPlan
} from '../rig-view'
import type { StageGateStatus } from '../../../components/layout/stage-gates'

const LAYER_HASH = 'a'.repeat(64)

const OTHER_LAYER_HASH = 'b'.repeat(64)

const BUILD_INPUT_HASH = 'c'.repeat(64)

const OTHER_INPUT_HASH = 'd'.repeat(64)

const PSD_ASSET_ID = 'psd_0123456789ABCDEFGHJKMNPQRS'

function layerState(overrides: Partial<Live2DLayerDocumentState> = {}): Live2DLayerDocumentState {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 1024,
    height: 768,
    bindingReadyPsdAssetId: PSD_ASSET_ID,
    items: [
      {
        id: 'layer_face',
        name: '脸',
        role: 'face',
        bbox: [0, 0, 512, 512],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'asset_face',
        locked: false
      },
      {
        id: 'layer_eyes',
        name: '眼',
        role: 'eyes',
        bbox: [10, 10, 128, 128],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'asset_eyes',
        locked: false
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] },
    ...overrides
  }
}

function rigState(overrides: Partial<Live2DRigDocumentState> = {}): Live2DRigDocumentState {
  return {
    schema: 'live2d-rig-document/1',
    sourceLayerContentHash: LAYER_HASH,
    needsRebind: false,
    binderStateAssetId: null,
    parameters: [{ id: 'ParamAngleX', min: -30, max: 30, defaultValue: 0 }],
    parts: [{ id: 'part_face', layerIds: ['layer_face'], parentId: null }],
    deformers: [],
    physics: null,
    validation: { passed: true, blockers: [], warnings: [] },
    ...overrides
  }
}

function documentOf(
  id: string,
  kind: 'preparation' | 'layers' | 'rig',
  state: Record<string, unknown>,
  contentHash: string,
  rowVersion: number
): Live2DDocumentDto {
  return {
    id,
    live2dProjectVersionId: 'l2dv_1',
    kind,
    state: state as Record<string, unknown>,
    contentHash,
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion
  }
}

function probe(overrides: Partial<Live2DProbe> = {}): Live2DProbe {
  return {
    parameterIds: ['ParamAngleX', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamMouthOpenY', 'ParamBreath'],
    partIds: ['part_head'],
    drawableCount: 12,
    canvasWidth: 1024,
    canvasHeight: 1024,
    coreVersion: '4.2.0',
    motionGroups: { Idle: 1 },
    expressions: ['Smile'],
    idleStarted: true,
    ...overrides
  }
}

function build(overrides: Partial<ModelBuildDto> = {}): ModelBuildDto {
  return {
    id: 'bld_1',
    live2dProjectVersionId: 'l2dv_1',
    sourceKind: 'binder',
    bindingReadyPsdAssetId: PSD_ASSET_ID,
    preparationDocumentHash: 'e'.repeat(64),
    layerState: {},
    rigState: {},
    canvasTransform: {},
    inputManifest: {},
    inputHash: BUILD_INPUT_HASH,
    binderVersion: 'psd2live',
    status: 'validation_pending',
    stageValidation: {
      schemaVersion: 'live2d-build-validation/1',
      entry: 'Haru.model3.json',
      mocVersion: 3,
      capabilities: { motions: ['Idle'], expressions: 1, physics: true, pose: false },
      warnings: ['texture is large']
    },
    jobId: 'job_1',
    rowVersion: 5,
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: '2026-11-29T02:01:00.000Z',
    ...overrides
  }
}

function stageEvidence(probes: Record<string, { passed: boolean; required?: boolean }> = {}) {
  return {
    schemaVersion: 'live2d-stage-validation/1',
    modelLoaded: true,
    idlePassed: true,
    probes: {
      idle: { passed: true, required: true },
      blink: { passed: true, required: true },
      speaking: { passed: true, required: true },
      expression: { passed: true, required: true },
      motion: { passed: true, required: true },
      ...probes
    },
    recordedAt: 1_000
  }
}

function candidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'edit_run_1',
    agentRunId: 'agent_run_1',
    documentId: 'doc_rig',
    intent: '调整头部参数范围',
    operationSource: 'ai',
    status: 'preview_ready',
    proposalSchema: 'live2d-rig-agent-proposal/1',
    proposalHash: 'f'.repeat(64),
    baseRowVersion: 4,
    baseContentHash: LAYER_HASH,
    context: {},
    candidateState: rigState() as unknown as Record<string, unknown>,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: { summary: '收紧角度参数并新增头部部件' },
    createdAt: '2026-11-29T03:00:00.000Z',
    finishedAt: '2026-11-29T03:01:00.000Z',
    ...overrides
  }
}

describe('rigProbePlan', () => {
  it('requires idle and reports supported capabilities as passed probes', () => {
    const plan = rigProbePlan(probe())

    expect(plan.modelLoaded).toBe(true)
    expect(plan.idlePassed).toBe(true)
    expect(plan.parameterIds).toEqual(probe().parameterIds)
    expect(plan.rows.map((row) => row.id)).toEqual(['idle', 'blink', 'speaking', 'expression', 'motion'])
    expect(plan.rows.find((row) => row.id === 'idle')).toMatchObject({ required: true, passed: true })
    expect(plan.rows.every((row) => row.supported)).toBe(true)
    expect(plan.rows.every((row) => row.passed === row.supported)).toBe(true)
  })

  it('disables probes whose model capability is missing instead of failing handoff', () => {
    const plan = rigProbePlan(
      probe({
        parameterIds: ['ParamAngleX', 'ParamBreath'],
        motionGroups: {},
        expressions: []
      })
    )

    for (const id of ['blink', 'speaking', 'expression', 'motion'] as const) {
      const row = plan.rows.find((candidateRow) => candidateRow.id === id)
      expect(row).toMatchObject({ supported: false, required: false, passed: false })
    }
    expect(
      stageValidationBlockReason(
        plan,
        {
          buildId: 'bld_1',
          inputHash: BUILD_INPUT_HASH,
          modelUrl: 'agent2live-model://models/bld_1/Haru.model3.json',
          probe: probe({ parameterIds: ['ParamAngleX'], motionGroups: {}, expressions: [] })
        },
        build()
      )
    ).toBeNull()
  })

  it('leaves idle failed when the Idle motion did not start', () => {
    const plan = rigProbePlan(probe({ idleStarted: false }))

    expect(plan.idlePassed).toBe(false)
    expect(plan.rows.find((row) => row.id === 'idle')).toMatchObject({ required: true, passed: false })
    expect(plan.rows.find((row) => row.id === 'blink')).toMatchObject({ required: true, passed: true })
  })
})

describe('stageValidationInputFromPlan', () => {
  it('submits model-load, idle and every probe flag exactly', () => {
    expect(stageValidationInputFromPlan(rigProbePlan(probe()))).toEqual({
      modelLoaded: true,
      idlePassed: true,
      parameterIds: probe().parameterIds,
      probes: {
        idle: { passed: true, required: true },
        blink: { passed: true, required: true },
        speaking: { passed: true, required: true },
        expression: { passed: true, required: true },
        motion: { passed: true, required: true }
      }
    })
  })

  it('keeps missing capabilities optional in the submitted evidence', () => {
    const input = stageValidationInputFromPlan(rigProbePlan(probe({ motionGroups: {}, expressions: [] })))

    expect(input.probes['motion']).toEqual({ passed: false, required: false })
    expect(input.probes['expression']).toEqual({ passed: false, required: false })
    expect(input.probes['idle']).toEqual({ passed: true, required: true })
  })
})

describe('stageValidationBlockReason', () => {
  const record = {
    buildId: 'bld_1',
    inputHash: BUILD_INPUT_HASH,
    modelUrl: 'agent2live-model://models/bld_1/Haru.model3.json',
    probe: probe()
  }

  it('blocks builds that are not awaiting stage validation', () => {
    expect(stageValidationBlockReason(rigProbePlan(probe()), record, build({ status: 'running' }))).toContain(
      '还不能提交验收记录'
    )
    expect(stageValidationBlockReason(rigProbePlan(probe()), record, null)).toContain('构建')
  })

  it('blocks evidence taken from another build or input', () => {
    expect(
      stageValidationBlockReason(rigProbePlan(probe()), { ...record, inputHash: OTHER_INPUT_HASH }, build())
    ).toContain('旧的构建')
    expect(
      stageValidationBlockReason(rigProbePlan(probe()), { ...record, buildId: 'bld_other' }, build())
    ).toContain('旧的构建')
  })

  it('blocks missing probes and failed idle', () => {
    expect(stageValidationBlockReason(null, null, build())).toContain('验收检查')
    expect(
      stageValidationBlockReason(rigProbePlan(probe({ idleStarted: false })), record, build())
    ).toContain('待机')
  })

  it('allows a loaded model whose required probes passed', () => {
    expect(stageValidationBlockReason(rigProbePlan(probe()), record, build())).toBeNull()
  })
})

describe('handoffGate', () => {
  const identity = { buildId: 'bld_1', inputHash: BUILD_INPUT_HASH }

  it('never enables handoff from Binder success alone', () => {
    const gate = handoffGate(build(), identity, ['idle', 'blink', 'speaking', 'expression', 'motion'])

    expect(gate.ready).toBe(false)
    expect(gate.reason).toContain('体验验收')
  })

  it('enables handoff only for persisted passing evidence of the exact build and input', () => {
    const staged = build({ stageValidation: stageEvidence(), rowVersion: 6 })
    const gate = handoffGate(staged, identity, ['idle', 'blink', 'speaking', 'expression', 'motion'])

    expect(gate).toEqual({ ready: true, reason: null })
  })

  it('rejects a different build id, changed input hash or different status', () => {
    const staged = build({ stageValidation: stageEvidence(), rowVersion: 6 })
    expect(handoffGate(staged, { ...identity, buildId: 'bld_other' }, ['idle']).ready).toBe(false)
    expect(handoffGate(staged, { ...identity, inputHash: OTHER_INPUT_HASH }, ['idle']).reason).toContain(
      '输入'
    )
    expect(handoffGate({ ...staged, status: 'handoff_ready' }, identity, ['idle']).ready).toBe(false)
    expect(handoffGate(staged, null, ['idle']).ready).toBe(false)
  })

  it('rejects evidence missing a required probe or without model load', () => {
    const missingMotion = build({
      stageValidation: stageEvidence({ motion: { passed: false, required: true } }),
      rowVersion: 6
    })
    expect(handoffGate(missingMotion, identity, ['idle', 'motion']).reason).toContain('motion')

    const notLoaded = build({
      stageValidation: { ...stageEvidence(), modelLoaded: false },
      rowVersion: 6
    })
    expect(handoffGate(notLoaded, identity, ['idle']).reason).toContain('模型')
  })
})

describe('boundRigState', () => {
  it('records the current layer hash, clears rebinding and revalidates against layer items', () => {
    const before = rigState({ needsRebind: true, sourceLayerContentHash: OTHER_LAYER_HASH })
    const bound = boundRigState(before, LAYER_HASH, layerState().items)

    expect(bound.sourceLayerContentHash).toBe(LAYER_HASH)
    expect(bound.needsRebind).toBe(false)
    expect(bound.validation.passed).toBe(true)
    expect(before.sourceLayerContentHash).toBe(OTHER_LAYER_HASH)
  })

  it('recalculates validation blockers for unknown layer references', () => {
    const before = rigState({
      parts: [{ id: 'part_face', layerIds: ['layer_missing'], parentId: null }]
    })
    const bound = boundRigState(before, LAYER_HASH, layerState().items)

    expect(bound.validation.passed).toBe(false)
    expect(bound.validation.blockers.join(' ')).toContain('layer_missing')
  })
})

describe('rigCandidateAcceptBlockReason', () => {
  const document = documentOf(
    'doc_rig',
    'rig',
    rigState() as unknown as Record<string, unknown>,
    LAYER_HASH,
    4
  )

  it('requires a loaded rig document', () => {
    expect(rigCandidateAcceptBlockReason(candidate(), null, layerState())).toContain('尚未加载')
  })

  it('refuses candidates that are not preview-ready on the current base', () => {
    expect(rigCandidateAcceptBlockReason(candidate({ status: 'stale' }), document, layerState())).toContain(
      '绑定已变化'
    )
    expect(
      rigCandidateAcceptBlockReason(candidate({ baseContentHash: OTHER_LAYER_HASH }), document, layerState())
    ).toContain('旧的')
    expect(rigCandidateAcceptBlockReason(candidate({ baseRowVersion: 3 }), document, layerState())).toContain(
      '旧的'
    )
    expect(
      rigCandidateAcceptBlockReason(candidate({ candidateState: {} }), document, layerState())
    ).toContain('无法读取')
  })

  it('accepts a preview-ready candidate whose structure validates', () => {
    expect(rigCandidateAcceptBlockReason(candidate(), document, layerState())).toBeNull()
  })

  it('refuses a candidate that references layers outside the layer document', () => {
    const foreign = rigState({
      parts: [{ id: 'part_face', layerIds: ['layer_missing'], parentId: null }]
    })
    expect(
      rigCandidateAcceptBlockReason(
        candidate({ candidateState: foreign as unknown as Record<string, unknown> }),
        document,
        layerState()
      )
    ).toContain('图层')
  })
})

describe('rigCandidateSummary', () => {
  it('counts parts and parameters and exposes validation and evidence', () => {
    const summary = rigCandidateSummary(candidate(), layerState())

    expect(summary).toMatchObject({
      parameterCount: 1,
      partCount: 1,
      passed: true,
      summary: '收紧角度参数并新增头部部件'
    })
    expect(summary?.warnings).toEqual([])
  })

  it('keeps long evidence summaries untruncated', () => {
    const long = '绑定改动说明'.repeat(120)
    const summary = rigCandidateSummary(candidate({ evidence: { summary: long } }), layerState())

    expect(summary?.summary).toBe(long)
  })

  it('returns null for unreadable candidate state', () => {
    expect(rigCandidateSummary(candidate({ candidateState: {} }), layerState())).toBeNull()
  })
})

describe('buildProgressState', () => {
  it('represents missing, queued and running builds', () => {
    expect(buildProgressState(null)).toMatchObject({ phase: 'none', label: '还没有构建' })
    expect(buildProgressState(build({ status: 'queued' }))).toMatchObject({
      phase: 'queued',
      label: '构建排队中'
    })
    expect(buildProgressState(build({ status: 'running' }))).toMatchObject({
      phase: 'running',
      label: '正在构建模型'
    })
  })

  it('does not equate Binder success with handoff readiness', () => {
    const progress = buildProgressState(build())

    expect(progress).toMatchObject({
      phase: 'validation_pending',
      awaitingStageValidation: true,
      isBinderSuccess: true
    })
    expect(progress.label).toContain('等待体验验收')
    expect(progress.evidence.entry).toBe('Haru.model3.json')
    expect(progress.evidence.warnings).toEqual(['texture is large'])
  })

  it('reports explicit handoff_ready state without claiming the pet loaded it', () => {
    const progress = buildProgressState(build({ status: 'handoff_ready', stageValidation: stageEvidence() }))

    expect(progress.phase).toBe('handoff_ready')
    expect(progress.label).toBe('已标记交付就绪')
  })

  it('keeps partial Binder evidence for failures and unknown outcomes', () => {
    const failure = {
      schemaVersion: 'live2d-build-failure/1',
      code: 'LIVE2D_BINDER_TIMEOUT',
      failure: {},
      phases: [{ step: 'import', status: 'failed', durationMs: 1200, code: 'MCP_TIMEOUT' }],
      partialFiles: [{ relativePath: 'export/Haru.model3.json', sizeBytes: 32, sha256: 'a'.repeat(64) }],
      processExited: false,
      binderVersion: 'psd2live',
      durationMs: 1200
    }
    const failed = buildProgressState(build({ status: 'failed', stageValidation: failure }))
    expect(failed).toMatchObject({ phase: 'failed', label: '构建失败' })
    expect(failed.evidence.code).toBe('LIVE2D_BINDER_TIMEOUT')
    expect(failed.evidence.phases.join(' ')).toContain('import')
    expect(failed.evidence.partialFiles).toEqual(['export/Haru.model3.json'])
    expect(failed.evidence.processExited).toBe(false)

    const unknown = buildProgressState(build({ status: 'unknown_outcome', stageValidation: failure }))
    expect(unknown.phase).toBe('unknown_outcome')
    expect(unknown.label).toContain('结果未知')
  })
})

describe('buildStartBlockReason', () => {
  const ready = {
    versionStage: 'rig',
    layerState: layerState(),
    rigState: rigState(),
    layerContentHash: LAYER_HASH,
    starting: false
  }

  it('allows a bound document with a binding-ready PSD', () => {
    expect(buildStartBlockReason(ready)).toBeNull()
  })

  it('blocks missing documents, PSD, stale bindings and unsupported stages', () => {
    expect(buildStartBlockReason({ ...ready, starting: true })).toContain('正在进行')
    expect(buildStartBlockReason({ ...ready, layerState: null })).toContain('图层')
    expect(
      buildStartBlockReason({
        ...ready,
        layerState: { ...layerState(), bindingReadyPsdAssetId: '' }
      })
    ).toContain('PSD')
    expect(buildStartBlockReason({ ...ready, rigState: rigState({ needsRebind: true }) })).toContain(
      '标记绑定'
    )
    expect(
      buildStartBlockReason({ ...ready, rigState: rigState({ sourceLayerContentHash: OTHER_LAYER_HASH }) })
    ).toContain('标记绑定')
    expect(buildStartBlockReason({ ...ready, versionStage: 'layers' })).toContain('阶段')
  })

  it('allows another build while the version stays handoff_ready', () => {
    expect(buildStartBlockReason({ ...ready, versionStage: 'handoff_ready' })).toBeNull()
  })

  it('defers the binding check when the caller syncs the binding first', () => {
    expect(
      buildStartBlockReason({
        ...ready,
        rigState: rigState({ needsRebind: true }),
        allowBindingSync: true
      })
    ).toBeNull()
  })
})

describe('buildCanvasTransform', () => {
  it('freezes the layer canvas size into the build request', () => {
    expect(buildCanvasTransform(layerState())).toEqual({
      width: 1024,
      height: 768,
      offsetX: 0,
      offsetY: 0
    })
  })
})

describe('defaultBuildId', () => {
  it('prefers the current validation_pending build', () => {
    const builds = [
      build({ id: 'bld_failed', status: 'failed' }),
      build({ id: 'bld_running', status: 'running' }),
      build({ id: 'bld_pending', status: 'validation_pending' })
    ]
    expect(defaultBuildId(builds)).toBe('bld_pending')
  })

  it('falls back to the newest record and handles emptiness', () => {
    expect(defaultBuildId([])).toBeNull()
    expect(defaultBuildId([build({ id: 'bld_failed', status: 'failed' })])).toBe('bld_failed')
  })
})

describe('latestHandoffReadyBuild', () => {
  it('picks the newest handoff_ready build and ignores unfinished ones', () => {
    const builds = [
      build({ id: 'bld_old', status: 'handoff_ready', finishedAt: '2026-11-29T02:00:00.000Z' }),
      build({ id: 'bld_new', status: 'handoff_ready', finishedAt: '2026-11-30T02:00:00.000Z' }),
      build({ id: 'bld_pending', status: 'validation_pending', finishedAt: '2026-12-01T02:00:00.000Z' })
    ]
    expect(latestHandoffReadyBuild(builds)?.id).toBe('bld_new')
  })

  it('falls back to createdAt for unfinished timestamps and handles emptiness', () => {
    const builds = [
      build({ id: 'bld_finished', status: 'handoff_ready', createdAt: '2026-11-29T02:00:00.000Z' }),
      build({
        id: 'bld_unfinished_stamp',
        status: 'handoff_ready',
        createdAt: '2026-11-30T02:00:00.000Z',
        finishedAt: null
      })
    ]
    expect(latestHandoffReadyBuild(builds)?.id).toBe('bld_unfinished_stamp')
    expect(latestHandoffReadyBuild([])).toBeNull()
    expect(latestHandoffReadyBuild([build({ status: 'validation_pending' })])).toBeNull()
  })
})

describe('external import builds', () => {
  const identity = { buildId: 'bld_1', inputHash: BUILD_INPUT_HASH }

  function importedBuild(overrides: Partial<ModelBuildDto> = {}): ModelBuildDto {
    return build({
      sourceKind: 'external_import',
      bindingReadyPsdAssetId: null,
      binderVersion: 'external-import',
      ...overrides
    })
  }

  it('labels the build source without equating static validation with Binder success', () => {
    expect(buildSourceLabel(build())).toBe('PSD2Live 构建')
    expect(buildSourceLabel(importedBuild())).toBe('外部模型包')

    const progress = buildProgressState(importedBuild())
    expect(progress).toMatchObject({
      phase: 'validation_pending',
      awaitingStageValidation: true,
      isBinderSuccess: false
    })
    expect(progress.detail).toContain('导入模型')
    expect(progress.detail).toContain('体验验收')
  })

  it('routes the imported build into preview and the shared handoff gate', () => {
    const imported = importedBuild()
    expect(isPreviewableBuild(imported)).toBe(true)
    expect(defaultBuildId([build({ id: 'bld_failed', status: 'failed' }), imported])).toBe(imported.id)

    const beforeValidation = handoffGate(imported, identity, ['idle', 'motion', 'expression'])
    expect(beforeValidation.ready).toBe(false)
    expect(beforeValidation.reason).toContain('体验验收')

    const validated = importedBuild({ stageValidation: stageEvidence(), rowVersion: 6 })
    expect(handoffGate(validated, identity, ['idle', 'motion', 'expression'])).toEqual({
      ready: true,
      reason: null
    })
  })
})

describe('rigPartRows', () => {
  it('resolves layer names and reports missing layer references', () => {
    const state = rigState({
      parts: [
        { id: 'part_face', layerIds: ['layer_face', 'layer_missing'], parentId: null },
        { id: 'part_eyes', layerIds: ['layer_eyes'], parentId: 'part_face' }
      ]
    })
    const rows = rigPartRows(state, layerState().items)

    expect(rows).toEqual([
      {
        id: 'part_face',
        layerIds: ['layer_face', 'layer_missing'],
        layerNames: ['脸'],
        missingLayerIds: ['layer_missing'],
        parentId: null
      },
      {
        id: 'part_eyes',
        layerIds: ['layer_eyes'],
        layerNames: ['眼'],
        missingLayerIds: [],
        parentId: 'part_face'
      }
    ])
  })
})

describe('readRigDocumentState and probe identity', () => {
  it('normalizes dependency-only rig state and rejects malformed state', () => {
    const document = documentOf(
      'doc_rig',
      'rig',
      rigState() as unknown as Record<string, unknown>,
      LAYER_HASH,
      4
    )
    expect(readRigDocumentState(document)).toEqual(rigState())
    expect(
      readRigDocumentState(
        documentOf('doc_rig', 'rig', { needsRebind: true, sourceLayerContentHash: LAYER_HASH }, LAYER_HASH, 4)
      )
    ).toMatchObject({
      schema: 'live2d-rig-document/1',
      needsRebind: true,
      sourceLayerContentHash: null,
      parameters: [],
      parts: [],
      deformers: [],
      physics: null
    })
    expect(readRigDocumentState(documentOf('doc_rig', 'rig', { schema: 'wrong' }, LAYER_HASH, 4))).toBeNull()
  })

  it('matches probe records only to the exact build and input', () => {
    const record = {
      buildId: 'bld_1',
      inputHash: BUILD_INPUT_HASH,
      modelUrl: 'agent2live-model://models/bld_1/Haru.model3.json',
      probe: probe()
    }
    expect(rigProbeRecordMatchesBuild(record, build())).toBe(true)
    expect(rigProbeRecordMatchesBuild(record, build({ inputHash: OTHER_INPUT_HASH }))).toBe(false)
    expect(rigProbeRecordMatchesBuild(record, null)).toBe(false)
  })
})

describe('rigGateItems', () => {
  const record = {
    buildId: 'bld_1',
    inputHash: BUILD_INPUT_HASH,
    modelUrl: 'agent2live-model://models/bld_1/Haru.model3.json',
    probe: probe()
  }

  function gateStatus(items: ReturnType<typeof rigGateItems>, id: string): StageGateStatus | undefined {
    return items.find((item) => item.id === id)?.status
  }

  function gateDetail(items: ReturnType<typeof rigGateItems>, id: string): string | undefined {
    return items.find((item) => item.id === id)?.detail
  }

  it('reports every acceptance item as pending with readable text before a build exists', () => {
    const items = rigGateItems(null, null)

    expect(items.map((item) => item.id)).toEqual(['model-load', 'capability', 'probe', 'files', 'input'])
    expect(items.every((item) => item.status === 'pending')).toBe(true)
    expect(items.every((item) => (item.detail ?? '').length > 0)).toBe(true)
  })

  it('passes the loaded model and input while warning that experience evidence is missing', () => {
    const items = rigGateItems(build(), record)

    expect(gateStatus(items, 'model-load')).toBe('pass')
    expect(gateStatus(items, 'capability')).toBe('pass')
    expect(gateStatus(items, 'probe')).toBe('warning')
    expect(gateDetail(items, 'probe')).toContain('缺少验收记录')
    expect(gateStatus(items, 'files')).toBe('pass')
    expect(gateStatus(items, 'input')).toBe('pass')
    expect(gateDetail(items, 'model-load')).toContain('5 个参数')
  })

  it('passes the probe gate once stage validation evidence is saved to the build', () => {
    const items = rigGateItems(build({ stageValidation: stageEvidence(), rowVersion: 6 }), record)

    expect(gateStatus(items, 'probe')).toBe('pass')
    expect(gateDetail(items, 'probe')).toContain('验收记录')
  })

  it('blocks model and file gates when the build failed', () => {
    const items = rigGateItems(build({ status: 'failed' }), record)

    expect(gateStatus(items, 'model-load')).toBe('blocked')
    expect(gateStatus(items, 'files')).toBe('blocked')
    expect(gateDetail(items, 'files')).toContain('失败')
  })

  it('blocks the probe gate for a failed required experience', () => {
    const items = rigGateItems(build(), { ...record, probe: probe({ idleStarted: false }) })

    expect(gateStatus(items, 'probe')).toBe('blocked')
    expect(gateDetail(items, 'probe')).toContain('待机')
  })

  it('blocks the input gate when probe evidence belongs to another build', () => {
    const items = rigGateItems(build(), { ...record, buildId: 'bld_other' })

    expect(gateStatus(items, 'input')).toBe('blocked')
    expect(gateDetail(items, 'input')).toContain('旧的构建')
    expect(gateStatus(items, 'probe')).toBe('pending')
  })

  it('warns about unsupported capabilities without failing the acceptance gate', () => {
    const limited = probe({ parameterIds: ['ParamAngleX'], motionGroups: {}, expressions: [] })
    const items = rigGateItems(build(), { ...record, probe: limited })

    expect(gateStatus(items, 'capability')).toBe('warning')
    expect(gateDetail(items, 'capability')).toContain('缺少')
    expect(gateStatus(items, 'probe')).toBe('warning')
  })

  it('keeps a handoff_ready build passing with its saved evidence', () => {
    const items = rigGateItems(
      build({ status: 'handoff_ready', stageValidation: stageEvidence(), rowVersion: 6 }),
      record
    )

    expect(gateStatus(items, 'probe')).toBe('pass')
    expect(gateStatus(items, 'files')).toBe('pass')
  })
})

describe('rigBindingNotice', () => {
  const layers = documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4)

  it('describes a never-bound document as unbound rather than stale', () => {
    expect(
      rigBindingNotice(rigState({ needsRebind: true, sourceLayerContentHash: null }), LAYER_HASH, layers)
    ).toMatchObject({
      phase: 'unbound',
      title: '尚未完成绑定',
      actionLabel: '完成绑定'
    })
  })

  it('describes a layer-hash change as a rebind', () => {
    const notice = rigBindingNotice(
      rigState({ needsRebind: true, sourceLayerContentHash: OTHER_LAYER_HASH }),
      LAYER_HASH,
      layers
    )
    expect(notice).toMatchObject({
      phase: 'needs_rebind',
      title: '图层已改，绑定需要重做',
      actionLabel: '重新绑定'
    })
    expect(notice?.description).toContain('改过 3 步')
  })

  it('returns no notice when the binding matches the layer content', () => {
    expect(rigBindingNotice(rigState(), LAYER_HASH, layers)).toBeNull()
  })
})

describe('rigLayerRootCause', () => {
  it('ignores implicit or unrelated evidence', () => {
    expect(rigLayerRootCause({})).toBeNull()
    expect(rigLayerRootCause({ summary: '袖下摆穿模' })).toBeNull()
    expect(rigLayerRootCause({ rootCause: 'rig' })).toBeNull()
    expect(rigLayerRootCause({ rootCause: { stage: 'rig' } })).toBeNull()
  })

  it('reads an explicit layer root cause with the affected layer and region', () => {
    expect(
      rigLayerRootCause({
        rootCause: {
          stage: 'layers',
          layerIds: ['layer_sleeve'],
          summary: '袖下摆缺少 36 px 不透明像素',
          region: '637,301–698,352'
        }
      })
    ).toEqual({
      layerIds: ['layer_sleeve'],
      summary: '袖下摆缺少 36 px 不透明像素',
      region: '637,301–698,352'
    })
    expect(rigLayerRootCause({ rootCause: 'layers' })).toEqual({
      layerIds: [],
      summary: null,
      region: null
    })
  })
})

describe('buildFailureMessage', () => {
  it('explains a failed rebuild while the previous model stays previewable', () => {
    const failed = build({
      status: 'failed',
      stageValidation: {
        schemaVersion: 'live2d-build-failure/1',
        code: 'LIVE2D_BINDER_UNAVAILABLE',
        failure: { reason: 'psd2live_dir_missing' }
      }
    })
    expect(buildFailureMessage(failed)).toBe(
      '最近一次模型构建失败：PSD2Live 不可用，请安装或配置后重试。当前预览仍是上一次成功构建的模型。'
    )
  })

  it('stays silent for successful and pending builds', () => {
    expect(buildFailureMessage(build())).toBeNull()
    expect(buildFailureMessage(build({ status: 'running' }))).toBeNull()
    expect(buildFailureMessage(null)).toBeNull()
  })
})
