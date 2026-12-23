import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  live2dLayerDocumentStateSchema,
  newId,
  type PsdAssetDto
} from '@agent2live/contracts'
import {
  createDefaultPolicyEngine,
  toolSpecOfHandle,
  validateAgentDefinition,
  type ToolHandle
} from '@agent2live/agent-runtime'
import {
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA,
  live2dLayerImportPsdDefinition,
  layersImportPsdInput
} from '../../../src/domains/live2d/layers/agent-definitions'
import {
  LAYERS_IMPORT_PSD_TOOL_ID,
  createLayerImportToolHandles
} from '../../../src/domains/live2d/layers/import-tools'
import type { AppError } from '../../../src/platform/errors'
import { createLive2DHostDomain } from '../../../src/domains/live2d/agent-domain'
import {
  createLayerDocumentCandidate,
  layerCandidatePsdFromAsset,
  type LayerCandidatePsd
} from '../../../src/domains/live2d/layers/layer-document'
import { parsePsdBytes } from '../../../src/domains/live2d/layers/psd-parser'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import {
  PSD_FIXTURE_HEIGHT,
  PSD_FIXTURE_LAYER_NAMES,
  PSD_FIXTURE_WIDTH,
  buildPsdWithLayerNames,
  fixturePsdBytes
} from '../../helpers/live2d-psd-fixture'
import { jpeg, png } from '../../helpers/files'
import { multipartPayload } from '../../helpers/seed-prompt'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-layer-document-test', traceId: 'live2d-layer-document-test' }

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

interface ImportStartResult {
  agentRunId: string
  psdAssetId: string
}

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp({
    psdParse: async ({ bytes, limits }) => parsePsdBytes({ bytes, limits })
  })
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

async function ingest(ctx: TestApp, bytes: Buffer, originalName: string): Promise<PsdAssetDto> {
  return ctx.services.live2dPsdAssets.ingest({ bytes, originalName })
}

function candidateOf(asset: PsdAssetDto): Record<string, unknown> {
  return createLayerDocumentCandidate({
    parsedPsd: layerCandidatePsdFromAsset(asset),
    sourceKind: 'psd_import',
    sourceAssetId: asset.id
  })
}

async function waitFor<T>(read: () => T | null, timeoutMs = 5_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function uploadPsd(
  ctx: TestApp,
  projectVersionId: string,
  bytes: Buffer,
  filename: string
): Promise<ReturnType<TestApp['app']['inject']>> {
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/vnd.adobe.photoshop' }), filename)
  const { payload, contentType } = await multipartPayload(form)
  return ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-project-versions/${projectVersionId}/layers/psd`,
    headers: { ...ctx.auth, 'content-type': contentType },
    payload
  })
}

function agentRunsFor(ctx: TestApp, scopeId: string): number {
  const row = ctx.db
    .prepare(
      `select count(*) as count from agent_runs
       where definition_id = ? and definition_version = ? and scope_kind = 'live2dDocument' and scope_id = ?`
    )
    .get(LIVE2D_LAYERS_IMPORT_PSD_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION, scopeId) as { count: number }
  return row.count
}

function layerTool(ctx: TestApp, importPsd = vi.fn()): ToolHandle {
  const handle = createLayerImportToolHandles({
    documents: ctx.services.live2dDocuments,
    psdAssets: ctx.services.live2dPsdAssets,
    importPsd,
    decompose: async () => {
      throw new Error('layers.decompose is not used by this test')
    }
  }).find((candidate) => candidate.id === LAYERS_IMPORT_PSD_TOOL_ID)
  if (!handle) throw new Error('layers.import_psd tool is not registered')
  return handle
}

describe('live2d layer document candidate', () => {
  it('preserves the bottom-to-top order of PSD layer records', async () => {
    const { ctx } = await fixture()
    try {
      const asset = await ingest(ctx, fixturePsdBytes(), 'character.psd')
      const candidate = live2dLayerDocumentStateSchema.parse(candidateOf(asset))

      expect(candidate.schema).toBe(LIVE2D_LAYER_DOCUMENT_SCHEMA)
      expect(candidate.sourceKind).toBe('psd_import')
      expect(candidate.width).toBe(PSD_FIXTURE_WIDTH)
      expect(candidate.height).toBe(PSD_FIXTURE_HEIGHT)
      expect(candidate.bindingReadyPsdAssetId).toBe(asset.id)
      expect(candidate.items.map((item) => item.name)).toEqual([...PSD_FIXTURE_LAYER_NAMES])
      expect(candidate.items.map((item) => item.previewAssetId)).toEqual(
        asset.metadata.layers.map((layer) => layer.previewAssetId)
      )
      expect(candidate.previewSpace).toBe('layer')
      expect(candidate.items.map((item) => item.pixelAssetId)).toEqual(
        asset.metadata.layers.map((layer) => layer.pixelAssetId)
      )

      const face = candidate.items.find((item) => item.name === 'face')
      expect(face).toMatchObject({
        role: 'face',
        bbox: [252, 140, 772, 700],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false
      })
      const hair = candidate.items.find((item) => item.name === 'hair')
      expect(hair).toMatchObject({ visible: false, blendMode: 'multiply' })
      expect(hair?.role).toMatch(/^hair_(front|back)$/)
      expect(hair?.opacity).toBeCloseTo(0.6, 2)
      expect(candidate.items.map((item) => item.role)).toEqual(
        expect.arrayContaining(['body', 'face', 'eyes', 'mouth'])
      )
      expect(candidate.validation.passed).toBe(true)
      expect(candidate.validation.blockers).toEqual([])
      expect(candidate.validation.warnings.join(' ')).toMatch(/duplicate.*eyes/i)
    } finally {
      await ctx.close()
    }
  })

  it('preserves bottom-to-top order already emitted by See-through', () => {
    const names = ['back hair', 'body', 'face', 'eyes', 'mouth', 'front hair']
    const layer = (id: string, name: string, role: string): LayerCandidatePsd['layers'][number] => ({
      id,
      name,
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      bounds: { left: 0, top: 0, right: 1280, bottom: 1280 },
      roleGuesses: [role],
      previewAssetId: `ast_${id}`
    })
    const candidate = live2dLayerDocumentStateSchema.parse(
      createLayerDocumentCandidate({
        parsedPsd: {
          width: 1280,
          height: 1280,
          layers: [
            layer('l1', names[0]!, 'hair_back'),
            layer('l2', names[1]!, 'body'),
            layer('l3', names[2]!, 'face'),
            layer('l4', names[3]!, 'eyes'),
            layer('l5', names[4]!, 'mouth'),
            layer('l6', names[5]!, 'hair_front')
          ]
        },
        sourceKind: 'see_through',
        sourceAssetId: 'psd_see_through'
      })
    )

    expect(candidate.items.map((item) => item.name)).toEqual(names)
    // 没有原生像素的候选显式记录整篇文档尺寸的预览空间。
    expect(candidate.previewSpace).toBe('document')
  })

  it('preserves negative layer origins instead of normalizing them', () => {
    const source: LayerCandidatePsd = {
      width: 100,
      height: 120,
      layers: [
        {
          id: 'l1',
          name: 'body',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          bounds: { left: -20, top: 35, right: 80, bottom: 90 },
          roleGuesses: ['body'],
          previewAssetId: 'ast_preview'
        }
      ]
    }
    const candidate = live2dLayerDocumentStateSchema.parse(
      createLayerDocumentCandidate({
        parsedPsd: source,
        sourceKind: 'psd_import',
        sourceAssetId: 'psd_source'
      })
    )
    expect(candidate.items[0]?.bbox).toEqual([-20, 35, 80, 90])
  })

  it('reports missing required roles as blockers', async () => {
    const { ctx } = await fixture()
    try {
      const asset = await ingest(ctx, buildPsdWithLayerNames(['body', 'face']), 'tiny.psd')
      const candidate = live2dLayerDocumentStateSchema.parse(candidateOf(asset))
      expect(candidate.validation.passed).toBe(false)
      expect(candidate.validation.blockers).toEqual([
        'missing required layer role: eyes',
        'missing required layer role: mouth'
      ])
    } finally {
      await ctx.close()
    }
  })

  it('keeps the first owner of a duplicated role and warns instead of overwriting', async () => {
    const { ctx } = await fixture()
    try {
      const bytes = buildPsdWithLayerNames(['face', 'face', 'eyes', 'mouth', 'body'])
      const asset = await ingest(ctx, bytes, 'duplicate.psd')
      const candidate = live2dLayerDocumentStateSchema.parse(candidateOf(asset))
      expect(candidate.items.filter((item) => item.role === 'face')).toHaveLength(1)
      expect(candidate.items.find((item) => item.name === 'face' && item.role === 'other')).toBeDefined()
      expect(candidate.validation.warnings.join(' ')).toMatch(/duplicate.*face/i)
      expect(candidate.validation.blockers).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('blocks path-like layer names without dropping the layer', () => {
    const source: LayerCandidatePsd = {
      width: 100,
      height: 100,
      layers: [
        {
          id: 'l1',
          name: 'face/left',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          bounds: { left: 0, top: 0, right: 10, bottom: 10 },
          roleGuesses: ['face'],
          previewAssetId: 'ast_left'
        },
        {
          id: 'l2',
          name: 'body',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          bounds: { left: 0, top: 0, right: 10, bottom: 10 },
          roleGuesses: ['body'],
          previewAssetId: 'ast_body'
        },
        {
          id: 'l3',
          name: 'eyes',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          bounds: { left: 0, top: 0, right: 10, bottom: 10 },
          roleGuesses: ['eyes'],
          previewAssetId: 'ast_eyes'
        },
        {
          id: 'l4',
          name: 'mouth',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          bounds: { left: 0, top: 0, right: 10, bottom: 10 },
          roleGuesses: ['mouth'],
          previewAssetId: 'ast_mouth'
        }
      ]
    }
    const candidate = live2dLayerDocumentStateSchema.parse(
      createLayerDocumentCandidate({
        parsedPsd: source,
        sourceKind: 'psd_import',
        sourceAssetId: 'psd_source'
      })
    )
    expect(candidate.items).toHaveLength(4)
    expect(candidate.validation.passed).toBe(false)
    expect(candidate.validation.blockers.join(' ')).toMatch(/path separator/i)
  })
})

describe('live2d layer agent registration', () => {
  it('registers the import tool as a workspace-write, base-bound layers tool', async () => {
    const { ctx, seed } = await fixture()
    try {
      const asset = await ingest(ctx, fixturePsdBytes(), 'character.psd')
      const importPsd = vi.fn()
      const tool = layerTool(ctx, importPsd)
      const spec = toolSpecOfHandle(tool)
      expect(spec).toMatchObject({
        id: LAYERS_IMPORT_PSD_TOOL_ID,
        sideEffect: 'workspace-write',
        approval: 'never',
        scope: { kinds: ['live2dDocument'], requiresBase: true }
      })

      const validInput = { documentId: seed.documentIds.layers, psdAssetId: asset.id }
      const layersScope = { kind: 'live2dDocument', id: seed.documentIds.layers }
      const binding = await spec!.scope!.resolveBinding(validInput, {
        run: { id: 'arun_scope', scope: layersScope }
      })
      const document = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      expect(binding).toEqual({
        rootScope: layersScope,
        resource: { kind: 'live2dDocument', id: document.id, baseHash: document.contentHash }
      })

      const wrongDocument = { ...layersScope, id: seed.documentIds.preparation }
      await expect(
        spec!.scope!.resolveBinding(validInput, { run: { id: 'arun_scope', scope: wrongDocument } })
      ).rejects.toThrow(/layers/)
      for (const kind of ['preparation', 'rig'] as const) {
        await expect(
          spec!.scope!.resolveBinding(validInput, {
            run: { id: 'arun_scope', scope: { kind: 'live2dDocument', id: seed.documentIds[kind] } }
          })
        ).rejects.toThrow(/layers/)
      }
      await expect(
        spec!.scope!.resolveBinding(
          { ...validInput, documentId: seed.documentIds.preparation },
          { run: { id: 'arun_scope', scope: layersScope } }
        )
      ).rejects.toThrow(/documentId/)

      const missing = await rejectionOf(
        spec!.scope!.resolveBinding(
          { ...validInput, psdAssetId: newId('live2dPsdAsset') },
          { run: { id: 'arun_scope', scope: layersScope } }
        )
      )
      expect(missing.code).toBe('RESOURCE_NOT_FOUND')

      const decision = createDefaultPolicyEngine().decide({
        run: { id: 'arun_scope', scope: layersScope, baseHashes: { live2dDocument: 'a'.repeat(64) } },
        tool: {
          id: tool.id,
          sideEffect: spec!.sideEffect,
          approval: spec!.approval,
          ...(spec!.scope === undefined ? {} : { scope: spec!.scope })
        },
        binding,
        definition: live2dLayerImportPsdDefinition
      })
      expect(decision).toEqual({ outcome: 'deny', rule: 'SCOPE_BASE_MISMATCH', code: 'TOOL_BASE_MISMATCH' })
      expect(importPsd).not.toHaveBeenCalled()
    } finally {
      await ctx.close()
    }
  })

  it('registers a bounded tool workflow definition with the layer document proposal', () => {
    expect(live2dLayerImportPsdDefinition).toMatchObject({
      id: LIVE2D_LAYERS_IMPORT_PSD_ID,
      version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      kind: 'workflow',
      allowedTools: [LAYERS_IMPORT_PSD_TOOL_ID, 'artifact.read'],
      proposalSchema: LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA,
      projection: null,
      limits: {}
    })
    expect(validateAgentDefinition(live2dLayerImportPsdDefinition)).toEqual([])
    expect(live2dLayerImportPsdDefinition.toolWorkflow?.[0]).toMatchObject({
      toolId: LAYERS_IMPORT_PSD_TOOL_ID
    })
    expect(layersImportPsdInput({ documentId: 'l2ddoc_one', psdAssetId: 'psd_one' })).toEqual({
      documentId: 'l2ddoc_one',
      psdAssetId: 'psd_one'
    })
    expect(() => layersImportPsdInput({ documentId: 'l2ddoc_one', psdAssetId: null })).toThrow(/psdAssetId/)
  })

  it('pins the run psd asset in the domain snapshot and includes the layer definition', async () => {
    const { ctx, seed } = await fixture()
    try {
      const asset = await ingest(ctx, fixturePsdBytes(), 'character.psd')
      const domain = createLive2DHostDomain({ documents: ctx.services.live2dDocuments })
      expect(domain.definitions.map((definition) => definition.id)).toContain(LIVE2D_LAYERS_IMPORT_PSD_ID)

      const resolved = await domain.resolveSnapshot(seed.documentIds.layers, {
        documentId: seed.documentIds.layers,
        documentKind: 'layers',
        projectVersionId: seed.live2dProjectVersionId,
        psdAssetId: asset.id
      })
      expect(resolved.snapshot).toMatchObject({ psdAssetId: asset.id })

      await expect(
        domain.resolveSnapshot(seed.documentIds.layers, {
          documentId: seed.documentIds.layers,
          documentKind: 'layers',
          projectVersionId: seed.live2dProjectVersionId,
          psdAssetId: ''
        })
      ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
      await expect(
        domain.resolveSnapshot(seed.documentIds.layers, {
          documentId: seed.documentIds.layers,
          documentKind: 'layers',
          projectVersionId: newId('live2dProjectVersion')
        })
      ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d layer psd route', () => {
  it('starts one run that writes the layer document directly as a manual edit', async () => {
    const { ctx, seed } = await fixture()
    try {
      const before = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const response = await uploadPsd(ctx, seed.live2dProjectVersionId, fixturePsdBytes(), 'character.psd')
      expect(response.statusCode).toBe(202)
      const started = response.json<ImportStartResult>()
      expect(started.agentRunId).toMatch(/^arun_/)
      expect(started.psdAssetId).toMatch(/^psd_/)
      expect(agentRunsFor(ctx, seed.documentIds.layers)).toBe(1)

      // 运行可能在响应返回前就写完文档；等图层文档第一次变成合法图层状态即可。
      const imported = await waitFor(() => {
        const document = ctx.services.live2dDocuments.get(seed.documentIds.layers)
        return live2dLayerDocumentStateSchema.safeParse(document.state).success ? document : null
      })
      const expected = live2dLayerDocumentStateSchema.parse(
        candidateOf(ctx.services.live2dPsdAssets.get(started.psdAssetId))
      )
      expect(imported.state).toEqual(expected)
      expect(expected.items).toHaveLength(PSD_FIXTURE_LAYER_NAMES.length)
      expect(expected.validation.passed).toBe(true)

      const operations = ctx.services.live2dDocuments.listOperations(seed.documentIds.layers)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ source: 'manual', status: 'applied', resultRowVersion: 2 })
      // 导入路径直接写文档，不再产生候选。
      expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)).toEqual([])

      const undone = ctx.services.live2dDocuments.undo(seed.documentIds.layers, imported.rowVersion, IDS)
      expect(undone.state).toEqual(before.state)
      expect(ctx.services.live2dDocuments.listOperations(seed.documentIds.layers)[0]).toMatchObject({
        source: 'manual',
        status: 'undone'
      })
    } finally {
      await ctx.close()
    }
  })

  it('rejects non-PSD uploads with the stable PSD error and starts no run', async () => {
    const { ctx, seed } = await fixture()
    try {
      const badMagic = await uploadPsd(
        ctx,
        seed.live2dProjectVersionId,
        Buffer.from('not a psd at all'),
        'bogus.psd'
      )
      expect(badMagic.statusCode).toBe(422)
      expect(badMagic.json<ProblemJson>().error).toMatchObject({
        code: 'LIVE2D_PSD_INVALID',
        details: { reasons: expect.any(Array) }
      })

      const badExtension = await uploadPsd(ctx, seed.live2dProjectVersionId, fixturePsdBytes(), 'bogus.png')
      expect(badExtension.statusCode).toBe(422)
      expect(badExtension.json<ProblemJson>().error.code).toBe('LIVE2D_PSD_INVALID')
      expect(agentRunsFor(ctx, seed.documentIds.layers)).toBe(0)
      expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d layer document manual patch', () => {
  function layerItem(id: string, role: string, opacity = 1): Record<string, unknown> {
    return {
      id,
      name: id,
      role,
      bbox: [0, 0, 64, 64],
      visible: true,
      opacity,
      blendMode: 'normal',
      previewAssetId: `preview_${id}`,
      locked: false
    }
  }

  function layerState(items: Array<Record<string, unknown>>): Record<string, unknown> {
    return {
      schema: 'live2d-layer-document/1',
      sourceKind: 'psd_import',
      width: 64,
      height: 64,
      bindingReadyPsdAssetId: 'psd_asset',
      items,
      validation: { passed: true, blockers: [], warnings: [] }
    }
  }

  const baseItems = [
    layerItem('l_body', 'body'),
    layerItem('l_face', 'face'),
    layerItem('l_eyes', 'eyes'),
    layerItem('l_mouth', 'mouth')
  ]

  async function patch(
    ctx: TestApp,
    documentId: string,
    rowVersion: number,
    body: Record<string, unknown>
  ): Promise<{ statusCode: number; json: () => ProblemJson & { rowVersion?: number } }> {
    const response = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/live2d-documents/${documentId}`,
      headers: { ...ctx.auth, 'if-match': `"${String(rowVersion)}"` },
      payload: body
    })
    return { statusCode: response.statusCode, json: () => response.json() }
  }

  it('validates layer state, operation batches and their agreement', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documentId = seed.documentIds.layers
      const initial = await patch(ctx, documentId, 1, { state: layerState(baseItems) })
      expect(initial.statusCode).toBe(200)
      const rowVersion = initial.json().rowVersion!

      const invalidState = await patch(ctx, documentId, rowVersion, {
        state: { schema: 'live2d-layer-document/1', items: [] }
      })
      expect(invalidState.statusCode).toBe(400)
      expect(invalidState.json().error.code).toBe('REQUEST_INVALID')

      const invalidBatch = await patch(ctx, documentId, rowVersion, {
        state: layerState(baseItems),
        operations: [{ type: 'set_opacity', layerId: 'l_missing', opacity: 0.5 }]
      })
      expect(invalidBatch.statusCode).toBe(400)
      expect(invalidBatch.json().error.details.reason).toContain('LAYER_NOT_FOUND')

      const mismatched = await patch(ctx, documentId, rowVersion, {
        state: layerState([
          layerItem('l_body', 'body'),
          layerItem('l_face', 'face', 0.5),
          ...baseItems.slice(2)
        ]),
        operations: [{ type: 'set_opacity', layerId: 'l_face', opacity: 0.6 }]
      })
      expect(mismatched.statusCode).toBe(400)
      expect(String(mismatched.json().error.details.reason)).toContain('does not match')

      const applied = await patch(ctx, documentId, rowVersion, {
        state: layerState([
          layerItem('l_body', 'body'),
          layerItem('l_face', 'face', 0.5),
          ...baseItems.slice(2)
        ]),
        operations: [{ type: 'set_opacity', layerId: 'l_face', opacity: 0.5 }]
      })
      expect(applied.statusCode).toBe(200)
      expect(applied.json().rowVersion).toBe(rowVersion + 1)
    } finally {
      await ctx.close()
    }
  })

  it('rejects manual pixel replacements that are not PNG or do not match the layer', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documentId = seed.documentIds.layers
      const initial = await patch(ctx, documentId, 1, { state: layerState(baseItems) })
      const rowVersion = initial.json().rowVersion!

      const jpegAsset = (
        await ctx.services.assets.ingestUpload({
          bytes: await jpeg(64, 64),
          declaredMime: 'image/jpeg',
          originalName: 'pixels.jpg',
          requestId: IDS.requestId,
          traceId: IDS.traceId
        })
      ).asset
      const jpegResponse = await patch(ctx, documentId, rowVersion, {
        state: layerState(baseItems),
        operations: [
          {
            type: 'replace_layer_pixels',
            layerId: 'l_face',
            assetId: jpegAsset.id,
            width: 64,
            height: 64
          }
        ]
      })
      expect(jpegResponse.statusCode).toBe(400)
      expect(String(jpegResponse.json().error.details.reason)).toContain('image/png')

      const pngAsset = (
        await ctx.services.assets.ingestUpload({
          bytes: await png(64, 64),
          declaredMime: 'image/png',
          originalName: 'pixels.png',
          requestId: IDS.requestId,
          traceId: IDS.traceId
        })
      ).asset
      const sizeResponse = await patch(ctx, documentId, rowVersion, {
        state: layerState(baseItems),
        operations: [
          {
            type: 'replace_layer_pixels',
            layerId: 'l_face',
            assetId: pngAsset.id,
            width: 32,
            height: 32
          }
        ]
      })
      expect(sizeResponse.statusCode).toBe(400)
      expect(String(sizeResponse.json().error.details.reason)).toContain('expected 32x32')
    } finally {
      await ctx.close()
    }
  })

  it('accepts a manual added layer whose uploaded PNG matches the new bbox', async () => {
    const { ctx, seed } = await fixture()
    try {
      const documentId = seed.documentIds.layers
      const initial = await patch(ctx, documentId, 1, { state: layerState(baseItems) })
      const rowVersion = initial.json().rowVersion!
      const asset = (
        await ctx.services.assets.ingestUpload({
          bytes: await png(64, 64, { r: 10, g: 20, b: 30 }),
          declaredMime: 'image/png',
          originalName: 'manual-layer.png',
          requestId: IDS.requestId,
          traceId: IDS.traceId
        })
      ).asset
      const added = {
        id: 'l_manual',
        name: 'manual',
        role: 'other',
        bbox: [0, 0, 64, 64],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: asset.id,
        pixelAssetId: asset.id,
        locked: false
      }
      const response = await patch(ctx, documentId, rowVersion, {
        state: {
          ...layerState([...baseItems, added]),
          // 服务端会按条目事实重算验证结论；other 角色只需要一致的无角色警告。
          validation: {
            passed: true,
            blockers: [],
            warnings: ['layer has no semantic role: l_manual']
          }
        },
        operations: [{ type: 'add_layer', layer: added }]
      })
      expect(response.statusCode).toBe(200)
      expect(response.json().rowVersion).toBe(rowVersion + 1)

      const stored = ctx.services.live2dDocuments.get(documentId)
      expect(
        (stored.state as { items: Array<{ id: string }> }).items.some((item) => item.id === 'l_manual')
      ).toBe(true)
    } finally {
      await ctx.close()
    }
  })
})

async function rejectionOf(run: Promise<unknown>): Promise<AppError> {
  try {
    await run
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to reject')
}

function conversionLayerItem(id: string, role: string): Record<string, unknown> {
  return {
    id,
    name: id,
    role,
    bbox: [0, 0, 64, 64],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `preview_${id}`,
    locked: false
  }
}

function conversionLayerState(items: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 64,
    height: 64,
    bindingReadyPsdAssetId: 'psd_asset',
    items,
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

const CONVERSION_BASE_ITEMS = [
  conversionLayerItem('l_body', 'body'),
  conversionLayerItem('l_face', 'face'),
  conversionLayerItem('l_eyes', 'eyes'),
  conversionLayerItem('l_mouth', 'mouth')
]

async function patchConversionDocument(
  ctx: TestApp,
  documentId: string,
  rowVersion: number,
  body: Record<string, unknown>
): Promise<{ statusCode: number; json: () => { rowVersion?: number } }> {
  const response = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/live2d-documents/${documentId}`,
    headers: { ...ctx.auth, 'if-match': `"${String(rowVersion)}"` },
    payload: body
  })
  return { statusCode: response.statusCode, json: () => response.json() }
}

it('treats a legacy document without layerStates as empty across add state, reopen and undo', async () => {
  const { ctx, seed } = await fixture()
  try {
    const documentId = seed.documentIds.layers
    const initial = await patchConversionDocument(ctx, documentId, 1, {
      state: conversionLayerState(CONVERSION_BASE_ITEMS)
    })
    expect(initial.statusCode).toBe(200)
    const rowVersion = initial.json().rowVersion!
    expect(
      live2dLayerDocumentStateSchema.parse(ctx.services.live2dDocuments.get(documentId).state).layerStates
    ).toEqual([])

    const stateLayer = { ...conversionLayerItem('l_closed', 'eyes'), visible: false }
    const nextState = {
      ...conversionLayerState([...CONVERSION_BASE_ITEMS, stateLayer]),
      layerStates: [
        {
          id: 'eyes.closed',
          label: '闭眼',
          showLayerIds: ['l_closed'],
          hideLayerIds: [],
          source: 'manual',
          editRunId: 'manual'
        }
      ]
    }
    const added = await patchConversionDocument(ctx, documentId, rowVersion, { state: nextState })
    expect(added.statusCode).toBe(200)

    const reopened = ctx.services.live2dDocuments.get(documentId)
    expect(live2dLayerDocumentStateSchema.parse(reopened.state).layerStates).toHaveLength(1)

    const undone = ctx.services.live2dDocuments.undo(documentId, reopened.rowVersion, IDS)
    const undoneState = live2dLayerDocumentStateSchema.parse(undone.state)
    expect(undoneState.layerStates).toEqual([])
    expect(undoneState.items.map((item) => item.id)).toEqual(CONVERSION_BASE_ITEMS.map((item) => item.id))

    const redone = ctx.services.live2dDocuments.redo(documentId, undone.rowVersion, IDS)
    expect(live2dLayerDocumentStateSchema.parse(redone.state).layerStates?.map((state) => state.id)).toEqual([
      'eyes.closed'
    ])
  } finally {
    await ctx.close()
  }
})

it('opens and edits legacy layers without fabricating source or pixel references', async () => {
  const { ctx, seed } = await fixture()
  try {
    const documentId = seed.documentIds.layers
    const initial = await patchConversionDocument(ctx, documentId, 1, {
      state: conversionLayerState(CONVERSION_BASE_ITEMS)
    })
    expect(initial.statusCode).toBe(200)
    const rowVersion = initial.json().rowVersion!
    const renamedState = conversionLayerState(
      CONVERSION_BASE_ITEMS.map((item) => (item.id === 'l_face' ? { ...item, name: 'face-renamed' } : item))
    )
    const renamed = await patchConversionDocument(ctx, documentId, rowVersion, {
      state: renamedState,
      operations: [{ type: 'rename_layer', layerId: 'l_face', name: 'face-renamed' }]
    })
    expect(renamed.statusCode).toBe(200)
    const reopened = ctx.services.live2dDocuments.get(documentId)
    const parsed = live2dLayerDocumentStateSchema.parse(reopened.state)
    expect(parsed.items.find((item) => item.id === 'l_face')?.name).toBe('face-renamed')
    for (const item of parsed.items) {
      expect(item.source).toBeUndefined()
      expect(item.pixelAssetId).toBeUndefined()
      expect(item.selectionMaskAssetId).toBeUndefined()
    }
  } finally {
    await ctx.close()
  }
})
