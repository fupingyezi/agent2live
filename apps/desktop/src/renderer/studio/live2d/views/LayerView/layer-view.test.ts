import { describe, expect, it } from 'vitest'
import type { Live2DDocumentDto, Live2DEditRunDto, Live2DLayerRunDto } from '../../api/types'
import {
  candidateAcceptBlockReason,
  candidateAcceptable,
  candidateSource,
  candidateSourceLabel,
  LAYER_ROLE_LABELS,
  layerAcceptHref,
  layerCandidatePreviews,
  layerGateItems,
  layerPageState,
  layerStageFacts,
  layerSummary,
  preparationLayerReadyAssetId,
  restoredLayerRun
} from './layer-view'

interface LayerItemInput {
  id: string
  role: string
  name?: string
  previewAssetId?: string
}

function layerItems(roles: LayerItemInput[]) {
  return roles.map((item) => ({
    id: item.id,
    name: item.name ?? item.id,
    role: item.role,
    bbox: [0, 0, 1024, 1024],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: item.previewAssetId ?? `ast_${item.id}`,
    locked: false
  }))
}

const REQUIRED_ITEMS: LayerItemInput[] = [
  { id: 'layer_body', role: 'body' },
  { id: 'layer_face', role: 'face' },
  { id: 'layer_eyes', role: 'eyes' },
  { id: 'layer_mouth', role: 'mouth' }
]

function layerState(
  overrides: {
    items?: LayerItemInput[]
    passed?: boolean
    blockers?: string[]
    warnings?: string[]
    sourceKind?: 'psd_import' | 'see_through'
  } = {}
): Record<string, unknown> {
  const items = layerItems(overrides.items ?? REQUIRED_ITEMS)
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: overrides.sourceKind ?? 'psd_import',
    width: 1024,
    height: 1024,
    bindingReadyPsdAssetId: 'psd_1',
    items,
    validation: {
      passed: overrides.passed ?? (overrides.blockers ?? []).length === 0,
      blockers: overrides.blockers ?? [],
      warnings: overrides.warnings ?? []
    }
  }
}

function documentOf(
  kind: 'preparation' | 'layers',
  state: Record<string, unknown>,
  contentHash = 'hash_current_layers'
): Live2DDocumentDto {
  return {
    id: kind === 'preparation' ? 'doc_prep' : 'doc_layers',
    live2dProjectVersionId: 'l2dv_1',
    kind,
    state,
    contentHash,
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: 4
  }
}

function preparationDoc(layerReadyArtAssetId: string | null): Live2DDocumentDto {
  return documentOf('preparation', layerReadyArtAssetId === null ? {} : { layerReadyArtAssetId }, 'hash_prep')
}

function layersDoc(contentHash = 'hash_current_layers'): Live2DDocumentDto {
  return documentOf('layers', layerState(), contentHash)
}

function candidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'edit_run_1',
    agentRunId: 'agent_run_1',
    documentId: 'doc_layers',
    intent: '导入 PSD 生成图层文档候选',
    operationSource: 'manual',
    status: 'preview_ready',
    proposalSchema: 'live2d-layer-document/1',
    proposalHash: 'a'.repeat(64),
    baseRowVersion: 4,
    baseContentHash: 'hash_current_layers',
    context: { sourceKind: 'psd_import' },
    candidateState: layerState(),
    beforeAssetIds: [],
    afterAssetIds: ['ast_layer_body', 'ast_layer_face', 'ast_layer_eyes', 'ast_layer_mouth', 'ast_composite'],
    evidence: {},
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

describe('preparationLayerReadyAssetId', () => {
  it('reads only the explicit layer-ready art id', () => {
    expect(preparationLayerReadyAssetId(preparationDoc('asset_ready'))).toBe('asset_ready')
    expect(preparationLayerReadyAssetId(preparationDoc(null))).toBeNull()
    expect(preparationLayerReadyAssetId(null)).toBeNull()
  })
})

describe('layerPageState', () => {
  it('is empty when the accepted layer-ready art is missing', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc(null),
        candidates: [candidate()],
        activeRun: null
      })
    ).toBe('empty')
    expect(layerPageState({ preparationDoc: null, candidates: [], activeRun: null })).toBe('empty')
  })

  it('is uploading while a PSD import run is still active', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [],
        activeRun: { kind: 'psd_import', status: 'running' }
      })
    ).toBe('uploading')
  })

  it('is decomposing while a See-through run is still active', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [],
        activeRun: { kind: 'see_through', status: 'waiting_approval' }
      })
    ).toBe('decomposing')
  })

  it('is preview_ready when a well-formed candidate exists', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [candidate()],
        activeRun: null
      })
    ).toBe('preview_ready')
  })

  it('is blocked when candidates exist but none can be adopted', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [candidate({ status: 'stale' })],
        activeRun: null
      })
    ).toBe('blocked')
  })

  it('is blocked before any candidate exists', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [],
        activeRun: null
      })
    ).toBe('blocked')
  })

  it('is preview_ready once the layer document itself holds layers', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [],
        activeRun: null,
        layersDocument: layersDoc()
      })
    ).toBe('preview_ready')
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [],
        activeRun: null,
        layersDocument: documentOf('layers', {})
      })
    ).toBe('blocked')
  })

  it('is failed when the latest active run ended in failure', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [],
        activeRun: { kind: 'see_through', status: 'failed' }
      })
    ).toBe('failed')
  })

  it('returns to candidate readiness after a completed run', () => {
    expect(
      layerPageState({
        preparationDoc: preparationDoc('asset_ready'),
        candidates: [candidate()],
        activeRun: { kind: 'psd_import', status: 'completed' }
      })
    ).toBe('preview_ready')
  })
})

describe('layerSummary', () => {
  it('reports the layer count, present and missing roles, blockers and warnings', () => {
    const summary = layerSummary(
      layerState({
        items: [...REQUIRED_ITEMS, { id: 'layer_hair', role: 'hair_front' }],
        passed: false,
        blockers: ['missing required layer role: mouth'],
        warnings: ['duplicate layer role candidate ignored: eyes']
      })
    )

    expect(summary).not.toBeNull()
    expect(summary?.layerCount).toBe(5)
    expect(summary?.rolesPresent).toEqual(['body', 'face', 'hair_front', 'eyes', 'mouth'])
    expect(summary?.rolesMissing).toEqual([])
    expect(summary?.blockers).toEqual(['missing required layer role: mouth'])
    expect(summary?.warnings).toEqual(['duplicate layer role candidate ignored: eyes'])
    expect(summary?.passed).toBe(false)
  })

  it('lists the required roles that are absent', () => {
    const summary = layerSummary(
      layerState({
        items: [
          { id: 'layer_body', role: 'body' },
          { id: 'layer_face', role: 'face' },
          { id: 'layer_eyes', role: 'eyes' }
        ],
        passed: false,
        blockers: ['missing required layer role: mouth']
      })
    )

    expect(summary?.rolesMissing).toEqual(['mouth'])
  })

  it('rejects unreadable candidate state', () => {
    expect(layerSummary(null)).toBeNull()
    expect(layerSummary({ schema: 'other' })).toBeNull()
  })
})

describe('preparationLayerReadyAssetId', () => {
  it('uses the accepted character board and falls back to the legacy layer-ready asset', () => {
    expect(
      preparationLayerReadyAssetId(documentOf('preparation', { boardArtAssetId: 'asset_board' }, 'hash'))
    ).toBe('asset_board')
    expect(preparationLayerReadyAssetId(preparationDoc('asset_legacy'))).toBe('asset_legacy')
    expect(preparationLayerReadyAssetId(preparationDoc(null))).toBeNull()
  })
})

describe('candidateAcceptable', () => {
  it('accepts a preview-ready candidate whose validation passed on the current base', () => {
    expect(candidateAcceptable(candidate(), layersDoc())).toBe(true)
    expect(candidateAcceptBlockReason(candidate(), layersDoc())).toBeNull()
  })

  it('keeps a stale candidate visible but refuses adoption', () => {
    const stale = candidate({ status: 'stale' })
    expect(layerSummary(stale.candidateState)?.layerCount).toBe(4)
    expect(candidateAcceptable(stale, layersDoc())).toBe(false)
    expect(candidateAcceptBlockReason(stale, layersDoc())).toContain('基准图层已变化')
  })

  it('refuses a candidate based on a different layer content hash', () => {
    expect(candidateAcceptable(candidate(), layersDoc('hash_newer_layers'))).toBe(false)
    expect(candidateAcceptBlockReason(candidate(), layersDoc('hash_newer_layers'))).toContain('旧的图层内容')
  })

  it('refuses a candidate recorded against an older row version', () => {
    const older = candidate({ baseRowVersion: 3 })
    expect(candidateAcceptable(older, layersDoc())).toBe(false)
    expect(candidateAcceptBlockReason(older, layersDoc())).toContain('旧的图层版本')
  })

  it('disables adoption when a required role is missing even if validation claims to pass', () => {
    const missingMouth = candidate({
      candidateState: layerState({
        items: [
          { id: 'layer_body', role: 'body' },
          { id: 'layer_face', role: 'face' },
          { id: 'layer_eyes', role: 'eyes' }
        ],
        passed: true
      })
    })
    expect(candidateAcceptable(missingMouth, layersDoc())).toBe(false)
    expect(candidateAcceptBlockReason(missingMouth, layersDoc())).toContain('缺少必需角色')
  })

  it('refuses a candidate whose validation did not pass', () => {
    const blocked = candidate({
      candidateState: layerState({
        passed: false,
        blockers: ['layer name contains a path separator: layer_1']
      })
    })
    expect(candidateAcceptable(blocked, layersDoc())).toBe(false)
    expect(candidateAcceptBlockReason(blocked, layersDoc())).toContain('未通过验证')
  })

  it('refuses adoption while the layer document is unavailable', () => {
    expect(candidateAcceptable(candidate(), null)).toBe(false)
    expect(candidateAcceptBlockReason(candidate(), null)).toContain('图层文档')
  })
})

describe('candidate source', () => {
  it('labels PSD import candidates', () => {
    expect(candidateSource(candidate())).toBe('psd_import')
    expect(candidateSourceLabel('psd_import')).toBe('PSD 导入')
  })

  it('labels See-through candidates from the decomposition proposal schema', () => {
    const decompose = candidate({
      operationSource: 'ai',
      proposalSchema: 'live2d-layer-decomposition/1',
      context: { providerMode: 'private_worker' }
    })
    expect(candidateSource(decompose)).toBe('see_through')
    expect(candidateSourceLabel('see_through')).toBe('See-through 分解')
  })

  it('falls back to the operation source when the context is incomplete', () => {
    expect(candidateSource(candidate({ context: {}, operationSource: 'ai' }))).toBe('see_through')
    expect(candidateSource(candidate({ context: {}, operationSource: 'manual' }))).toBe('psd_import')
  })
})

describe('candidate previews', () => {
  it('separates the composite preview from per-layer previews', () => {
    const previews = layerCandidatePreviews(candidate())
    expect(previews?.compositeAssetId).toBe('ast_composite')
    expect(previews?.layers.map((layer) => layer.previewAssetId)).toEqual([
      'ast_layer_body',
      'ast_layer_face',
      'ast_layer_eyes',
      'ast_layer_mouth'
    ])
    expect(previews?.layers.map((layer) => layer.role)).toEqual(['body', 'face', 'eyes', 'mouth'])
    expect(previews?.layers.map((layer) => layer.frame)).toEqual(
      Array.from({ length: 4 }, () => ({ left: 0, top: 0, width: 1, height: 1 }))
    )
  })

  it('positions layer-space previews by their bbox', () => {
    const base = layerState()
    const items = (base.items as Array<Record<string, unknown>>).map((item) => ({
      ...item,
      bbox: [256, 128, 768, 640]
    }))
    const previews = layerCandidatePreviews(
      candidate({ candidateState: { ...base, previewSpace: 'layer', items } })
    )
    expect(previews?.layers[0]?.frame).toEqual({ left: 0.25, top: 0.125, width: 0.5, height: 0.5 })
  })

  it('omits the composite preview when every candidate asset belongs to a layer', () => {
    const previews = layerCandidatePreviews(
      candidate({ afterAssetIds: ['ast_layer_body', 'ast_layer_face', 'ast_layer_eyes', 'ast_layer_mouth'] })
    )
    expect(previews?.compositeAssetId).toBeNull()
  })

  it('returns null for unreadable state', () => {
    expect(layerCandidatePreviews(candidate({ candidateState: null }))).toBeNull()
  })
})

describe('restored layer run', () => {
  function run(overrides: Partial<Live2DLayerRunDto> = {}): Live2DLayerRunDto {
    return {
      id: 'agent_run_1',
      definitionId: 'live2d.layers.decompose',
      status: 'waiting_approval',
      createdAt: '2026-11-29T03:00:00.000Z',
      finishedAt: null,
      errorCode: null,
      ...overrides
    }
  }

  it('restores the newest non-terminal run for either layer definition', () => {
    expect(restoredLayerRun([run()])).toMatchObject({
      id: 'agent_run_1',
      kind: 'see_through',
      status: 'waiting_approval',
      createdAt: '2026-11-29T03:00:00.000Z',
      errorCode: null
    })
    expect(
      restoredLayerRun([
        run({ id: 'agent_run_psd', definitionId: 'live2d.layers.import_psd', status: 'running' })
      ])
    ).toMatchObject({ kind: 'psd_import' })
  })

  it('restores the latest failure but ignores completed runs and foreign definitions', () => {
    expect(restoredLayerRun([run({ status: 'completed', finishedAt: '2026-11-29T03:05:00.000Z' })])).toBe(
      null
    )
    expect(
      restoredLayerRun([run({ status: 'failed', errorCode: 'LIVE2D_DECOMPOSE_UNAVAILABLE' })])
    ).toMatchObject({ status: 'failed' })
    expect(restoredLayerRun([run({ definitionId: 'live2d.layers.optimize' })])).toBeNull()
  })
})

describe('adoption target', () => {
  it('keeps the same version and moves to the PSD stage', () => {
    const href = layerAcceptHref({ characterId: 'chr_1', projectId: 'l2d_1', versionId: 'l2dv_1' })
    const params = new URL(href, 'http://localhost').searchParams
    expect(params.get('project')).toBe('l2d_1')
    expect(params.get('version')).toBe('l2dv_1')
    expect(params.get('stage')).toBe('psd')
  })
})

describe('role labels', () => {
  it('covers every document role', () => {
    expect(LAYER_ROLE_LABELS.body).toBe('身体')
    expect(LAYER_ROLE_LABELS.face).toBe('脸')
    expect(LAYER_ROLE_LABELS.eyes).toBe('眼睛')
    expect(LAYER_ROLE_LABELS.mouth).toBe('嘴')
    expect(Object.keys(LAYER_ROLE_LABELS)).toHaveLength(10)
  })
})

describe('layer gate items', () => {
  function gate(items: ReturnType<typeof layerGateItems>, id: string) {
    return items.find((item) => item.id === id)
  }

  it('passes the document and candidate gates when both are complete', () => {
    const items = layerGateItems(layersDoc(), candidate())

    expect(items.map((item) => item.id)).toEqual(['layer-document', 'layer-candidate'])
    expect(items.every((item) => item.status === 'pass')).toBe(true)
    expect(gate(items, 'layer-candidate')?.detail).toContain('4 层')
  })

  it('keeps both gates pending before a document and candidate exist', () => {
    const items = layerGateItems(null, null)

    expect(items.map((item) => item.status)).toEqual(['pending', 'pending'])
    expect(gate(items, 'layer-document')?.detail).toContain('采用图层候选后写入')
    expect(gate(items, 'layer-candidate')?.detail).toContain('还没有可审查的候选')
  })

  it('blocks a stale candidate with a readable reason', () => {
    const item = gate(layerGateItems(layersDoc(), candidate({ status: 'stale' })), 'layer-candidate')

    expect(item).toMatchObject({ status: 'blocked' })
    expect(item?.detail).toContain('基准图层已变化')
  })

  it('blocks a candidate that is missing a required role even when validation claims to pass', () => {
    const missingMouth = candidate({
      candidateState: layerState({
        items: [
          { id: 'layer_body', role: 'body' },
          { id: 'layer_face', role: 'face' },
          { id: 'layer_eyes', role: 'eyes' }
        ],
        passed: true
      })
    })

    const item = gate(layerGateItems(layersDoc(), missingMouth), 'layer-candidate')
    expect(item).toMatchObject({ status: 'blocked' })
    expect(item?.detail).toContain('缺少必需角色：嘴')
  })

  it('blocks a candidate recorded against another layer document', () => {
    const foreign = candidate({ documentId: 'doc_other' })
    const item = gate(layerGateItems(layersDoc(), foreign), 'layer-candidate')

    expect(item).toMatchObject({ status: 'blocked' })
    expect(item?.detail).toContain('不属于当前图层文档')
  })

  it('warns when the candidate only carries non-blocking warnings', () => {
    const withWarnings = candidate({
      candidateState: layerState({ warnings: ['duplicate layer role candidate ignored: eyes'] })
    })

    const item = gate(layerGateItems(layersDoc(), withWarnings), 'layer-candidate')
    expect(item).toMatchObject({ status: 'warning' })
    expect(item?.detail).toContain('1 条警告')
  })

  it('blocks the document gate when the document did not pass validation', () => {
    const blockedDocument = documentOf(
      'layers',
      layerState({ passed: false, blockers: ['layer name contains a path separator: layer_1'] })
    )

    const item = gate(layerGateItems(blockedDocument, null), 'layer-document')
    expect(item).toMatchObject({ status: 'blocked' })
    expect(item?.detail).toContain('未通过验证')
  })
})

describe('layer stage facts', () => {
  it('reads the canvas size and decomposer identity from candidate state and evidence', () => {
    const facts = layerStageFacts(
      layersDoc(),
      candidate({
        evidence: {
          providerMode: 'private_worker',
          providerVersion: 'decomposer-1.2.0',
          elapsedMs: 4200,
          feather: 0.5,
          minLayerAreaPx2: 400,
          compositeErrorPercent: 0.8,
          occludedRegions: 2,
          missingRiskRegions: 3,
          compositionNote: '脸层与服装层边界错位 2px',
          issueLayerRoles: ['face', 'clothes']
        }
      })
    )

    expect(facts).toMatchObject({
      width: 1024,
      height: 1024,
      providerMode: 'private_worker',
      providerVersion: 'decomposer-1.2.0',
      elapsedMs: 4200,
      feather: 0.5,
      minLayerAreaPx2: 400,
      compositeErrorPercent: 0.8,
      occludedRegions: 2,
      missingRiskRegions: 3,
      compositionNote: '脸层与服装层边界错位 2px',
      issueLayerRoles: ['face', 'clothes'],
      featherPx: null,
      radiusPx: null
    })
  })

  it('falls back to the accepted layer document size without a candidate', () => {
    expect(layerStageFacts(layersDoc(), null)).toMatchObject({
      width: 1024,
      height: 1024,
      providerMode: null,
      providerVersion: null,
      elapsedMs: null
    })
  })

  it('reports missing processing parameters as null rather than defaults', () => {
    const facts = layerStageFacts(layersDoc(), candidate())
    expect(facts.featherPx).toBeNull()
    expect(facts.radiusPx).toBeNull()
    expect(facts.feather).toBeNull()
    expect(facts.minLayerAreaPx2).toBeNull()
    expect(facts.compositeErrorPercent).toBeNull()
    expect(facts.occludedRegions).toBeNull()
    expect(facts.missingRiskRegions).toBeNull()
    expect(facts.compositionNote).toBeNull()
    expect(facts.issueLayerRoles).toEqual([])
  })
})
