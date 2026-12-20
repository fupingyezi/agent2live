import { describe, expect, it } from 'vitest'
import { isId, newId } from '../../system/ids'
import {
  LIVE2D_DOCUMENT_KINDS,
  LIVE2D_EDIT_HISTORY_LIMIT,
  LIVE2D_STAGES,
  createLive2DProjectInputSchema,
  createLive2DProjectVersionInputSchema,
  openLive2DProjectVersionInputSchema,
  patchLive2DDocumentInputSchema,
  setLive2DStageInputSchema
} from '../live2d'
import type {
  Live2DDocumentDto,
  Live2DEditOperationDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto,
  ModelBuildDto
} from '../live2d'

describe('live2d ids', () => {
  it('creates prefixed ULIDs for every Live2D and model entity kind', () => {
    for (const [kind, prefix] of [
      ['live2dProjectVersion', 'l2dpv'],
      ['live2dDocument', 'l2ddoc'],
      ['live2dEditOperation', 'l2dop'],
      ['live2dEditRun', 'l2drun'],
      ['live2dAudit', 'l2daud'],
      ['live2dAuditDecision', 'l2ddec'],
      ['modelBuild', 'bld'],
      ['modelArtifact', 'mdl']
    ] as const) {
      const id = newId(kind)
      expect(id).toMatch(new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`))
      expect(isId(kind, id)).toBe(true)
    }
  })

  it('keeps Live2D kinds disjoint from each other and from the project prefix', () => {
    const versionId = newId('live2dProjectVersion')
    expect(isId('live2dProject', versionId)).toBe(false)
    expect(isId('live2dDocument', versionId)).toBe(false)
    expect(isId('live2dEditRun', newId('live2dEditOperation'))).toBe(false)
    expect(isId('live2dAudit', newId('live2dAuditDecision'))).toBe(false)
    expect(isId('live2dAuditDecision', newId('live2dAudit'))).toBe(false)
    expect(isId('modelBuild', newId('modelArtifact'))).toBe(false)
  })
})

describe('live2d constants', () => {
  it('keeps exactly the three editable document kinds', () => {
    expect(LIVE2D_DOCUMENT_KINDS).toEqual(['preparation', 'layers', 'rig'])
    expect(LIVE2D_DOCUMENT_KINDS.length).toBe(3)
  })

  it('keeps the canonical stage sequence without hidden stale or per-stage states', () => {
    expect(LIVE2D_STAGES).toEqual(['preparation', 'layers', 'psd', 'rig', 'handoff_ready', 'handed_off'])
    const stages: readonly string[] = LIVE2D_STAGES
    expect(stages).not.toContain('stale')
    expect(stages).not.toContain('preparation_ready')
    expect(stages).not.toContain('layers_ready')
    expect(stages).not.toContain('psd_ready')
    expect(stages).not.toContain('rig_ready')
  })

  it('persists the latest 50 edit operations', () => {
    expect(LIVE2D_EDIT_HISTORY_LIMIT).toBe(50)
  })
})

describe('live2d input schemas', () => {
  it('accepts an optional trimmed title when creating a project', () => {
    expect(createLive2DProjectInputSchema.parse({})).toEqual({})
    expect(createLive2DProjectInputSchema.parse({ title: '  新项目  ' })).toEqual({ title: '新项目' })
    expect(() => createLive2DProjectInputSchema.parse({ title: '' })).toThrow()
    expect(() => createLive2DProjectInputSchema.parse({ artProjectId: 'artp_01H' })).toThrow()
  })

  it('defaults the duplicate source decision to false', () => {
    expect(createLive2DProjectVersionInputSchema.parse({ sourceArtVersionId: 'av_01H' })).toEqual({
      sourceArtVersionId: 'av_01H',
      allowDuplicateSource: false
    })
    expect(
      createLive2DProjectVersionInputSchema.parse({
        sourceArtVersionId: 'av_01H',
        allowDuplicateSource: true
      })
    ).toEqual({ sourceArtVersionId: 'av_01H', allowDuplicateSource: true })
    expect(() => createLive2DProjectVersionInputSchema.parse({})).toThrow()
    expect(() =>
      createLive2DProjectVersionInputSchema.parse({
        sourceArtVersionId: 'av_01H',
        allowDuplicateSource: 'yes'
      })
    ).toThrow()
    expect(() =>
      createLive2DProjectVersionInputSchema.parse({
        sourceArtVersionId: 'av_01H',
        versionNumber: 2
      })
    ).toThrow()
  })

  it('opens a version by id only', () => {
    expect(openLive2DProjectVersionInputSchema.parse({ versionId: 'l2dpv_01H' })).toEqual({
      versionId: 'l2dpv_01H'
    })
    expect(() => openLive2DProjectVersionInputSchema.parse({})).toThrow()
    expect(() =>
      openLive2DProjectVersionInputSchema.parse({ versionId: 'l2dpv_01H', stage: 'layers' })
    ).toThrow()
  })

  it('accepts only canonical stages', () => {
    for (const stage of LIVE2D_STAGES) {
      expect(setLive2DStageInputSchema.parse({ stage })).toEqual({ stage })
    }
    expect(() => setLive2DStageInputSchema.parse({ stage: 'stale' })).toThrow()
    expect(() => setLive2DStageInputSchema.parse({})).toThrow()
  })

  it('requires a state object for document patches', () => {
    expect(patchLive2DDocumentInputSchema.parse({ state: { layers: [] } })).toEqual({
      state: { layers: [] }
    })
    expect(patchLive2DDocumentInputSchema.parse({ state: {} })).toEqual({ state: {} })
    expect(() => patchLive2DDocumentInputSchema.parse({})).toThrow()
    expect(() => patchLive2DDocumentInputSchema.parse({ state: [] })).toThrow()
    expect(() => patchLive2DDocumentInputSchema.parse({ state: {}, kind: 'layers' })).toThrow()
  })

  it('accepts an optional declared operation batch with the state', () => {
    const operations = [{ type: 'set_opacity', layerId: 'l1', opacity: 0.5 }]
    expect(patchLive2DDocumentInputSchema.parse({ state: {}, operations })).toEqual({
      state: {},
      operations
    })
    expect(() => patchLive2DDocumentInputSchema.parse({ state: {}, operations: [] })).toThrow()
    expect(() =>
      patchLive2DDocumentInputSchema.parse({
        state: {},
        operations: [{ type: 'set_opacity', layerId: 'l1', opacity: 2 }]
      })
    ).toThrow()
    expect(() => patchLive2DDocumentInputSchema.parse({ state: {}, operations: 'x' })).toThrow()
  })
})

describe('live2d DTO shapes', () => {
  it('exposes the project and version fields consumed by services and routes', () => {
    const project = {
      id: 'l2d_01H',
      artProjectId: 'artp_01H',
      title: 'Live2D 项目',
      activeVersionId: null,
      createdAt: 1,
      updatedAt: 1,
      rowVersion: 1
    } satisfies Live2DProjectDto
    const version = {
      id: 'l2dpv_01H',
      live2dProjectId: 'l2d_01H',
      parentVersionId: null,
      sourceArtVersionId: 'av_01H',
      sourceArtVersionNumber: 1,
      versionNumber: 1,
      stage: 'preparation',
      createdAt: 1,
      updatedAt: 1,
      rowVersion: 1
    } satisfies Live2DProjectVersionDto
    expect(project.activeVersionId).toBeNull()
    expect(version.stage).toBe('preparation')
  })

  it('exposes document and edit operation fields', () => {
    const document = {
      id: 'l2ddoc_01H',
      live2dProjectVersionId: 'l2dpv_01H',
      kind: 'layers',
      state: {},
      contentHash: 'a'.repeat(64),
      createdAt: 1,
      updatedAt: 1,
      rowVersion: 1
    } satisfies Live2DDocumentDto
    const operation = {
      id: 'l2dop_01H',
      documentId: 'l2ddoc_01H',
      sequence: 1,
      source: 'manual',
      status: 'applied',
      resultRowVersion: 2,
      createdAt: 1,
      undoneAt: null
    } satisfies Live2DEditOperationDto
    expect(document.kind).toBe('layers')
    expect(operation.status).toBe('applied')
  })

  it('exposes edit run and model build fields', () => {
    const run = {
      id: 'l2drun_01H',
      agentRunId: 'arun_01H',
      resultId: 'default',
      documentId: 'l2ddoc_01H',
      intent: '整理图层',
      operationSource: 'ai',
      status: 'preview_ready',
      proposalSchema: 'live2d/layers-proposal/1',
      proposalHash: 'a'.repeat(64),
      baseRowVersion: 1,
      baseContentHash: 'b'.repeat(64),
      context: {},
      candidateState: null,
      candidateOperations: null,
      beforeAssetIds: [],
      afterAssetIds: [],
      evidence: {},
      createdAt: 1,
      finishedAt: null
    } satisfies Live2DEditRunDto
    const build = {
      id: 'bld_01H',
      live2dProjectVersionId: 'l2dpv_01H',
      sourceKind: 'binder',
      bindingReadyPsdAssetId: null,
      preparationDocumentHash: 'a'.repeat(64),
      layerState: {},
      rigState: {},
      canvasTransform: {},
      inputManifest: {},
      inputHash: 'b'.repeat(64),
      binderVersion: 'binder/1',
      status: 'queued',
      stageValidation: {},
      jobId: 'job_01H',
      rowVersion: 1,
      createdAt: 1,
      finishedAt: null
    } satisfies ModelBuildDto
    expect(run.status).toBe('preview_ready')
    expect(build.status).toBe('queued')
  })
})
