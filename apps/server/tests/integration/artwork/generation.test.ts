import { describe, expect, it, vi } from 'vitest'
import { hashCanonical, newId } from '@agent2live/contracts'
import { ProviderError } from '@agent2live/providers'
import { createTestApp } from '../../helpers/app'
import { multipartPayload, seedProject, specWithAsset } from '../../helpers/seed-prompt'
import { png } from '../../helpers/files'
import { generationRequestSchema } from '../../../src/domains/artwork'

type Ctx = Awaited<ReturnType<typeof createTestApp>>

async function startGeneration(ctx: Ctx, projectId: string, key: string, input: Record<string, unknown>) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/agent-runs',
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload: {
      definitionId: 'artwork.image.generate',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: projectId },
      context: { operation: 'art.generate', input },
      provider: null,
      idempotencyKey: key
    }
  })
}

async function waitForGeneration(ctx: Ctx, runId: string) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const runResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/agent-runs/${runId}`,
      headers: ctx.auth
    })
    const run = runResponse.json<{ status: string; errorCode: string | null }>()
    if (['completed', 'failed', 'cancelled', 'unknown_outcome'].includes(run.status)) {
      const response = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/generations/by-agent-run/${runId}`,
        headers: ctx.auth
      })
      if (response.statusCode === 200) {
        return { run, generation: response.json<Record<string, unknown>>() }
      }
      if (run.status !== 'completed') return { run, generation: null }
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('generation run did not settle')
}

async function committedPrompt(ctx: Ctx, options: { materials?: number } = {}) {
  const { project } = await seedProject(ctx)
  const materialCount = options.materials ?? 1
  const materials = Array.from({ length: materialCount }, (_, index) => ({
    partName: index === 0 ? 'face' : `part_${index}`,
    fileField: `file_${index}`,
    role: index === 0 ? 'identity_reference' : 'style_reference',
    note: index === 0 ? '脸型' : `参考${index}`,
    weight: 1,
    locked: index === 0,
    sortOrder: index
  }))
  const form = new FormData()
  form.append(
    'metadata',
    JSON.stringify({
      globalNotes: '清透',
      requirements: [
        { id: 'req_identity', text: '银白长发与蓝色眼睛', strength: 'must' },
        { id: 'req_style', text: '清爽赛璐璐', strength: 'prefer' },
        { id: 'req_avoid', text: '避免写实皮肤', strength: 'avoid' }
      ],
      materials
    })
  )
  for (const material of materials) {
    const source = await png(320, 480 + material.sortOrder * 10)
    const bytes = new Uint8Array(source.length)
    bytes.set(source)
    form.append(material.fileField, new Blob([bytes], { type: 'image/png' }), `${material.fileField}.png`)
  }
  const packed = await multipartPayload(form)
  const input = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-projects/${project.id}/prompt-inputs`,
    headers: { ...ctx.auth, 'content-type': packed.contentType },
    payload: packed.payload
  })
  expect(input.statusCode).toBe(201)
  const inputBody = input.json<{
    submission: { id: string; materials: Array<{ assetId: string }> }
    draft: { id: string; rowVersion: number }
  }>()
  const state = specWithAsset(inputBody.submission.materials[0]!.assetId) as {
    materialRefs: Array<Record<string, unknown>>
  }
  state.materialRefs = materials.map((material, index) => ({
    assetId: inputBody.submission.materials[index]!.assetId,
    role: material.role,
    note: material.note,
    weight: material.weight,
    locked: material.locked
  }))
  const saved = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${inputBody.draft.id}`,
    headers: { ...ctx.auth, 'if-match': `"${inputBody.draft.rowVersion}"` },
    payload: { state }
  })
  expect(saved.statusCode).toBe(200)
  const draft = saved.json<{ rowVersion: number }>()
  const commit = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${inputBody.draft.id}/commit`,
    headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"`, 'idempotency-key': 'gen-commit-0001' },
    payload: {}
  })
  expect(commit.statusCode).toBe(201)
  return {
    project,
    version: commit.json<{ version: { id: string } }>().version,
    materialAssetIds: inputBody.submission.materials.map((material) => material.assetId)
  }
}

let providerCreateSeq = 0
function nextProviderKey(prefix: string): string {
  providerCreateSeq += 1
  return `${prefix}-${String(providerCreateSeq).padStart(4, '0')}`
}

async function mockImageConnection(ctx: Ctx, overrides: Record<string, unknown> = {}) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': nextProviderKey('provider-mock-image') },
    payload: {
      label: 'Mock image',
      kind: 'image',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        image: {
          maxReferenceImages: 4,
          maxPromptChars: 20_000,
          supportsNegativePrompt: true,
          supportsWeightSyntax: true,
          supportsSeed: true,
          maxCount: 4,
          sizes: ['512x896', '1024x1792'],
          ...overrides
        }
      }
    }
  })
  expect(response.statusCode).toBe(201)
  return response.json<{ id: string }>()
}

async function multiModelImageConnection(ctx: Ctx) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': nextProviderKey('provider-mock-image-multi') },
    payload: {
      label: 'Mock image multi',
      kind: 'image',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        image: {
          maxReferenceImages: 4,
          maxPromptChars: 20_000,
          supportsNegativePrompt: true,
          supportsWeightSyntax: true,
          supportsSeed: true,
          maxCount: 4,
          sizes: ['512x896', '1024x1792']
        }
      },
      models: [
        {
          id: 'mock-image-a',
          name: null,
          kind: 'image',
          adapter: 'mock',
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            image: {
              maxReferenceImages: 4,
              maxPromptChars: 20_000,
              supportsNegativePrompt: true,
              supportsWeightSyntax: true,
              supportsSeed: true,
              maxCount: 4,
              sizes: ['512x896', '1024x1792']
            }
          }
        },
        {
          id: 'mock-image-b',
          name: null,
          kind: 'image',
          adapter: 'mock',
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            image: {
              maxReferenceImages: 0,
              maxPromptChars: 20_000,
              supportsNegativePrompt: false,
              supportsWeightSyntax: false,
              supportsSeed: false,
              maxCount: 1,
              sizes: ['1024x1024']
            }
          }
        }
      ]
    }
  })
  expect(response.statusCode).toBe(201)
  return response.json<{ id: string }>()
}

function seedArtVersion(
  ctx: Ctx,
  projectId: string,
  promptVersionId: string,
  artworkAssetId: string,
  options: { versionNumber?: number; activate?: boolean } = {}
): string {
  const now = ctx.clock.now()
  const versionId = newId('artVersion')
  const versionNumber = options.versionNumber ?? 1
  ctx.db
    .prepare(
      `insert into art_versions
     (id, art_project_id, parent_version_id, origin_version_id, prompt_version_id,
      artwork_asset_id, generation_job_id, source_kind, source_json, validation_json,
      canvas_transform_json, content_hash, version_number, created_at)
     values (?, ?, null, ?, ?, ?, null, 'manual_upload', '{}', '{}', '{}', ?, ?, ?)`
    )
    .run(
      versionId,
      projectId,
      versionId,
      promptVersionId,
      artworkAssetId,
      hashCanonical({ versionId }),
      versionNumber,
      now
    )
  if (options.activate !== false) {
    ctx.db
      .prepare(
        `update art_projects
       set active_version_id = ?, stage = 'art_version_active', updated_at = ?, row_version = row_version + 1
       where id = ?`
      )
      .run(versionId, now, projectId)
  }
  return versionId
}

/** 把已入队的请求改写成升级前形态：旧字段名、可选去掉 model，并按旧键重算请求哈希。 */
function rewriteGenerationAsLegacy(ctx: Ctx, generationId: string, keepModel: boolean): string {
  const row = ctx.db.prepare('select request_json from generation_jobs where id = ?').get(generationId) as {
    request_json: string
  }
  const current = JSON.parse(row.request_json) as Record<string, unknown>
  const legacy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(current)) {
    if (key === 'generationId') legacy['generationJobId'] = value
    else if (key === 'requestHash' || (!keepModel && key === 'model')) continue
    else legacy[key] = value
  }
  const legacyHash = hashCanonical(legacy)
  const legacyJson = JSON.stringify({ ...legacy, requestHash: legacyHash })
  ctx.db
    .prepare('update generation_jobs set request_json = ?, request_hash = ? where id = ?')
    .run(legacyJson, legacyHash, generationId)
  return legacyJson
}

describe('generation jobs', () => {
  it('pins the current artwork as the default base and rejects a stale explicit base', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version, materialAssetIds } = await committedPrompt(ctx, { materials: 2 })
      const connection = await mockImageConnection(ctx)
      const currentArtVersionId = seedArtVersion(ctx, project.id, version.id, materialAssetIds[0]!)
      const staleArtVersionId = seedArtVersion(ctx, project.id, version.id, materialAssetIds[1]!, {
        versionNumber: 2,
        activate: false
      })
      const payload = {
        promptVersionId: version.id,
        providerConnectionId: connection.id,
        count: 1,
        size: '512x896'
      }

      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-current-art-0001' },
        payload
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      expect(settled.generation).toMatchObject({ baseArtVersionId: currentArtVersionId })

      const stale = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-stale-art-0001' },
        payload: { ...payload, baseArtVersionId: staleArtVersionId }
      })
      expect(stale.statusCode).toBe(409)
      expect(stale.json()).toMatchObject({ error: { code: 'ART_ACTIVE_VERSION_CHANGED' } })
    } finally {
      await ctx.close()
    }
  })

  it('runs a mock generation and records decodable ready candidates', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version } = await committedPrompt(ctx)
      const connection = await mockImageConnection(ctx)
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0001' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          count: 2,
          size: '512x896',
          seed: 7
        }
      })
      expect(created.statusCode).toBe(202)
      const runId = created.json<{ runId: string }>().runId
      const settled = await waitForGeneration(ctx, runId)
      expect(settled.run.status).toBe('completed')
      const settledGeneration = settled.generation as {
        id: string
        status: string
        baseArtVersionId: string | null
        request: {
          referenceAssetIds: string[]
          references: {
            mode: string
            requested: Array<{ source: string }>
            fingerprint: string
          }
        }
        candidates: Array<{
          status: string
          assetId: string
          validation: { width: number; height: number; sha256: string }
          asset: { id: string; mediaType: string }
        }>
      }
      expect(settledGeneration.request.referenceAssetIds).toHaveLength(1)
      expect(settledGeneration.request.references.mode).toBe('full')
      expect(settledGeneration.request.references.requested).toHaveLength(1)
      expect(settledGeneration.request.references.requested[0]!.source).toBe('prompt_version')
      expect(settledGeneration.request.references.fingerprint).toHaveLength(64)

      const generation = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/generations/${settledGeneration.id}`,
        headers: ctx.auth
      })
      expect(generation.statusCode).toBe(200)
      const body = generation.json<{
        status: string
        baseArtVersionId: string | null
        candidates: Array<{
          status: string
          assetId: string
          validation: { width: number; height: number; sha256: string }
          asset: { id: string; mediaType: string }
        }>
      }>()
      expect(body.status).toBe('succeeded')
      expect(body.baseArtVersionId).toBeNull()
      expect(ctx.db.prepare('select stage from art_projects where id = ?').get(project.id)).toEqual({
        stage: 'candidate_review'
      })
      expect(body.candidates).toHaveLength(2)
      for (const candidate of body.candidates) {
        expect(candidate.status).toBe('ready')
        expect(candidate.asset.id).toBe(candidate.assetId)
        expect(candidate.asset.mediaType).toBe('image/png')
        expect(candidate.validation.width).toBe(512)
        expect(candidate.validation.height).toBe(896)
        expect(candidate.validation.sha256).toHaveLength(64)
      }

      const replay = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0001' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          count: 2,
          size: '512x896',
          seed: 7
        }
      })
      expect(replay.statusCode).toBe(202)
      expect(replay.json<{ runId: string }>().runId).toBe(runId)

      const reused = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0001' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          count: 1,
          size: '512x896',
          seed: 7
        }
      })
      expect(reused.statusCode).toBe(409)
      expect(reused.json()).toMatchObject({
        error: {
          code: 'IDEMPOTENCY_KEY_REUSED',
          details: { scope: `generation.create:${project.id}` }
        }
      })
    } finally {
      await ctx.close()
    }
  })

  it('rejects sizes, counts, and seeds outside the connection profile', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version } = await committedPrompt(ctx)
      const noSeed = await mockImageConnection(ctx, { supportsSeed: false })
      const unsupportedSize = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0002' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: noSeed.id,
          count: 1,
          size: '999x999'
        }
      })
      expect(unsupportedSize.statusCode).toBe(400)
      expect(unsupportedSize.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const unsupportedCount = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0003' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: noSeed.id,
          count: 9,
          size: '512x896'
        }
      })
      expect(unsupportedCount.statusCode).toBe(400)
      expect(unsupportedCount.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const unsupportedSeed = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0004' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: noSeed.id,
          count: 1,
          size: '512x896',
          seed: 1
        }
      })
      expect(unsupportedSeed.statusCode).toBe(422)
      expect(unsupportedSeed.json()).toMatchObject({
        error: { code: 'PROVIDER_CAPABILITY_UNSUPPORTED' }
      })
    } finally {
      await ctx.close()
    }
  })

  it('snapshots the selected image model and its capabilities', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version } = await committedPrompt(ctx)
      const connection = await multiModelImageConnection(ctx)
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-model-selection-0001' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          modelId: 'mock-image-b',
          count: 1,
          size: '1024x1024'
        }
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      expect(settled.generation).toMatchObject({
        modelId: 'mock-image-b',
        request: {
          model: {
            providerConnectionId: connection.id,
            modelId: 'mock-image-b',
            adapter: 'mock',
            capabilities: {
              image: { maxCount: 1, sizes: ['1024x1024'] }
            }
          }
        }
      })
      const invocation = ctx.db
        .prepare('select model from provider_invocations order by started_at desc limit 1')
        .get() as { model: string } | undefined
      expect(invocation?.model).toBe('mock-image-b')
    } finally {
      await ctx.close()
    }
  })

  it('rejects an image model missing from the catalog', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version } = await committedPrompt(ctx)
      const connection = await multiModelImageConnection(ctx)
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-model-missing-0001' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          modelId: 'missing-model',
          count: 1
        }
      })
      expect(created.statusCode).toBe(422)
      expect(created.json()).toMatchObject({ error: { code: 'PROVIDER_MODEL_NOT_AVAILABLE' } })
    } finally {
      await ctx.close()
    }
  })

  it('uses PromptVersion references and records an explicit base ArtVersion', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version, materialAssetIds } = await committedPrompt(ctx, { materials: 3 })
      const baseArtVersionId = seedArtVersion(ctx, project.id, version.id, materialAssetIds[2]!)
      const connection = await mockImageConnection(ctx, { maxReferenceImages: 2 })
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0005' },
        payload: {
          promptVersionId: version.id,
          baseArtVersionId,
          providerConnectionId: connection.id,
          count: 1,
          size: '512x896'
        }
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      const body = settled.generation as {
        id: string
        baseArtVersionId: string
        request: {
          referenceAssetIds: string[]
          references: {
            mode: string
            requested: Array<{ assetId: string; source: string; sortOrder: number }>
            sentAssetIds: string[]
            droppedAssetIds: string[]
            warnings: string[]
            fingerprint: string
          }
        }
      }
      expect(body.baseArtVersionId).toBe(baseArtVersionId)
      expect(body.request.referenceAssetIds).toEqual(materialAssetIds.slice(0, 2))
      expect(body.request.references.mode).toBe('truncated')
      expect(body.request.references.requested.map((reference) => reference.assetId)).toEqual(
        materialAssetIds
      )
      expect(
        body.request.references.requested.every((reference) => reference.source === 'prompt_version')
      ).toBe(true)
      expect(body.request.references.sentAssetIds).toEqual(materialAssetIds.slice(0, 2))
      expect(body.request.references.droppedAssetIds).toEqual([materialAssetIds[2]])
      expect(body.request.references.warnings).toContain('reference_budget_exceeded')
      expect(body.request.references.fingerprint).toHaveLength(64)
    } finally {
      await ctx.close()
    }
  })

  it('adds the current artwork as an extra reference when requested', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version, materialAssetIds } = await committedPrompt(ctx, { materials: 1 })
      const baseImage = await png(320, 480, { r: 12, g: 34, b: 56 })
      const baseAsset = await ctx.services.assets.ingestUpload({
        bytes: baseImage,
        declaredMime: 'image/png',
        originalName: 'base-artwork.png',
        requestId: 'test-base-artwork',
        traceId: 'test-base-artwork'
      })
      const baseArtVersionId = seedArtVersion(ctx, project.id, version.id, baseAsset.asset.id)
      const connection = await mockImageConnection(ctx, { maxReferenceImages: 4 })
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-current-artwork-reference-0001' },
        payload: {
          promptVersionId: version.id,
          baseArtVersionId,
          providerConnectionId: connection.id,
          count: 1,
          size: '512x896',
          includeBaseArtworkReference: true
        }
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      const body = settled.generation as {
        id: string
        request: {
          referenceAssetIds: string[]
          references: { mode: string; requested: Array<{ assetId: string; note: string }> }
        }
      }
      expect(body.request.referenceAssetIds).toEqual([materialAssetIds[0], baseAsset.asset.id])
      expect(body.request.references.mode).toBe('full')
      expect(body.request.references.requested).toHaveLength(2)
      expect(body.request.references.requested[1]).toMatchObject({
        assetId: baseAsset.asset.id,
        note: '当前立绘'
      })
    } finally {
      await ctx.close()
    }
  })

  it('does not duplicate the current artwork when it is already a prompt reference', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version, materialAssetIds } = await committedPrompt(ctx, { materials: 1 })
      const baseArtVersionId = seedArtVersion(ctx, project.id, version.id, materialAssetIds[0]!)
      const connection = await mockImageConnection(ctx, { maxReferenceImages: 4 })
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-current-artwork-duplicate-0001' },
        payload: {
          promptVersionId: version.id,
          baseArtVersionId,
          providerConnectionId: connection.id,
          count: 1,
          size: '512x896',
          includeBaseArtworkReference: true
        }
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      expect(settled.generation).toMatchObject({
        request: { referenceAssetIds: [materialAssetIds[0]] }
      })
    } finally {
      await ctx.close()
    }
  })

  it('sends only the first reference for a single-image provider', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version, materialAssetIds } = await committedPrompt(ctx, { materials: 2 })
      const connection = await mockImageConnection(ctx, { maxReferenceImages: 1 })
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-0006' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          count: 1,
          size: '512x896'
        }
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      const body = settled.generation as {
        id: string
        request: {
          referenceAssetIds: string[]
          compiled: { prompt: string; warnings: string[] }
          references: {
            mode: string
            requested: unknown[]
            sentAssetIds: string[]
            droppedAssetIds: string[]
            warnings: string[]
          }
        }
      }
      expect(body.request.referenceAssetIds).toEqual([materialAssetIds[0]])
      expect(body.request.references.mode).toBe('truncated')
      expect(body.request.references.sentAssetIds).toEqual([materialAssetIds[0]])
      expect(body.request.references.droppedAssetIds).toEqual([materialAssetIds[1]])
      expect(body.request.references.warnings).toContain('reference_budget_exceeded')
      expect(body.request.references.requested).toHaveLength(2)
      expect(body.request.compiled.prompt).not.toContain('were not sent to the image model')
      expect(body.request.compiled.warnings).toContain('reference_budget_exceeded')
    } finally {
      await ctx.close()
    }
  })

  it('records safe provider diagnostics and restores the previous stage when generation fails', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version } = await committedPrompt(ctx)
      const connection = await mockImageConnection(ctx, { sizes: ['1024x1024'] })
      vi.spyOn(ctx.services.providerRegistry, 'image').mockResolvedValue({
        kind: 'image',
        async generate() {
          throw new ProviderError('PROVIDER_UNAVAILABLE', 'upstream body must not leak', {
            providerStatus: 503,
            providerCode: 'InternalServiceError'
          })
        }
      })
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-failure' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          count: 1,
          size: '1024x1024'
        }
      })
      expect(created.statusCode).toBe(202)
      const runId = created.json<{ runId: string }>().runId
      const settled = await waitForGeneration(ctx, runId)
      const body = settled.generation as {
        status: string
        errorCode: string | null
        errorMessage: string | null
      }
      expect(settled.run.status).toBe('failed')
      expect(settled.run.errorCode).toBe('PROVIDER_UNAVAILABLE')
      expect(body.status).toBe('failed')
      expect(body.errorCode).toBe('PROVIDER_UNAVAILABLE')
      expect(body.errorMessage).toContain('模型服务暂时不可用')
      expect(body.errorMessage).toContain('HTTP 503')
      expect(body.errorMessage).toContain('InternalServiceError')
      expect(JSON.stringify(body)).not.toContain('upstream body must not leak')

      const invocation = ctx.db
        .prepare(
          `select status, error_code, error_detail_json from provider_invocations
           where purpose = 'image.generate'`
        )
        .get() as { status: string; error_code: string; error_detail_json: string | null }
      expect(invocation.status).toBe('failed')
      expect(invocation.error_code).toBe('PROVIDER_UNAVAILABLE')
      expect(JSON.parse(invocation.error_detail_json!)).toEqual({
        status: 503,
        providerCode: 'InternalServiceError'
      })
      expect(invocation.error_detail_json).not.toContain('upstream body must not leak')

      expect(ctx.db.prepare('select stage from art_projects where id = ?').get(project.id)).toEqual({
        stage: 'prompt_ready'
      })
    } finally {
      await ctx.close()
    }
  })

  it('restores the previous stage when a queued generation is cancelled', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version } = await committedPrompt(ctx)
      const connection = await mockImageConnection(ctx)
      vi.spyOn(ctx.services.providerRegistry, 'image').mockResolvedValue({
        kind: 'image',
        generate: (_request, requestContext) =>
          new Promise((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('late provider result')), 500)
            requestContext.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                reject(new Error('provider cancelled'))
              },
              { once: true }
            )
          })
      })
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'generation-key-cancel' },
        payload: {
          promptVersionId: version.id,
          providerConnectionId: connection.id,
          count: 1,
          size: '512x896'
        }
      })
      expect(created.statusCode).toBe(202)
      const runId = created.json<{ runId: string }>().runId
      expect(ctx.db.prepare('select stage from art_projects where id = ?').get(project.id)).toEqual({
        stage: 'generating'
      })

      const cancelled = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/agent-runs/${runId}/interrupt`,
        headers: ctx.auth
      })
      expect(cancelled.statusCode).toBe(202)
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        const stage = ctx.db.prepare('select stage from art_projects where id = ?').get(project.id) as {
          stage: string
        }
        if (stage.stage === 'prompt_ready') break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(ctx.db.prepare('select stage from art_projects where id = ?').get(project.id)).toEqual({
        stage: 'prompt_ready'
      })
    } finally {
      await ctx.close()
    }
  })

  it('exposes generation parameters, compile diagnostics and project history', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await committedPrompt(ctx)
      const connection = await mockImageConnection(ctx)
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${prepared.project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'gen-dto-0001' },
        payload: {
          promptVersionId: prepared.version.id,
          providerConnectionId: connection.id,
          count: 2,
          size: '512x896',
          seed: 42
        }
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      const generationId = String((settled.generation as { id: string }).id)
      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/generations/${generationId}`,
        headers: ctx.auth
      })
      const dto = detail.json<{
        count: number
        size: string
        seed: number | null
        droppedBlockIds: string[]
        compiledWarnings: string[]
      }>()
      expect(dto.count).toBe(2)
      expect(dto.size).toBe('512x896')
      expect(dto.seed).toBe(42)
      expect(Array.isArray(dto.droppedBlockIds)).toBe(true)
      expect(Array.isArray(dto.compiledWarnings)).toBe(true)

      const list = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/art-projects/${prepared.project.id}/generations?limit=10`,
        headers: ctx.auth
      })
      expect(list.statusCode).toBe(200)
      const items = list.json<{ items: Array<{ id: string }> }>().items
      expect(items.map((item) => item.id)).toContain(generationId)
    } finally {
      await ctx.close()
    }
  })

  it('keeps historical request parameters when request_json predates the model field', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await committedPrompt(ctx)
      const connection = await mockImageConnection(ctx)
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${prepared.project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'gen-legacy-request-0001' },
        payload: {
          promptVersionId: prepared.version.id,
          providerConnectionId: connection.id,
          count: 2,
          size: '512x896',
          seed: 9
        }
      })
      expect(created.statusCode).toBe(202)
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      const generationId = String((settled.generation as { id: string }).id)
      const legacyJson = rewriteGenerationAsLegacy(ctx, generationId, false)
      expect(generationRequestSchema.safeParse(JSON.parse(legacyJson)).success).toBe(false)

      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/generations/${generationId}`,
        headers: ctx.auth
      })
      expect(detail.statusCode).toBe(200)
      const dto = detail.json<{
        modelId: string | null
        count: number
        size: string
        seed: number | null
        droppedBlockIds: string[]
        compiledWarnings: string[]
        request: { generationJobId?: unknown; generationId?: unknown; model?: unknown } | null
      }>()
      expect(dto.modelId).toBeNull()
      expect(dto.count).toBe(2)
      expect(dto.size).toBe('512x896')
      expect(dto.seed).toBe(9)
      expect(Array.isArray(dto.droppedBlockIds)).toBe(true)
      expect(Array.isArray(dto.compiledWarnings)).toBe(true)
      expect(dto.request).not.toBeNull()
      expect(dto.request).not.toHaveProperty('model')
      expect(dto.request?.generationJobId).toBe(generationId)
      expect(dto.request).not.toHaveProperty('generationId')
    } finally {
      await ctx.close()
    }
  })

  it('discards ready candidates and stays idempotent', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await committedPrompt(ctx)
      const connection = await mockImageConnection(ctx)
      const created = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${prepared.project.id}/generations`,
        headers: { ...ctx.auth, 'idempotency-key': 'gen-discard-0001' },
        payload: {
          promptVersionId: prepared.version.id,
          providerConnectionId: connection.id,
          count: 2,
          size: '512x896'
        }
      })
      const settled = await waitForGeneration(ctx, created.json<{ runId: string }>().runId)
      const generationId = String((settled.generation as { id: string }).id)

      const first = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/generations/${generationId}/discard`,
        headers: { ...ctx.auth, 'idempotency-key': 'gen-discard-0002' },
        payload: {}
      })
      expect(first.statusCode).toBe(200)
      expect(
        first
          .json<{ candidates: Array<{ status: string }> }>()
          .candidates.every((candidate) => candidate.status === 'rejected')
      ).toBe(true)

      const second = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/generations/${generationId}/discard`,
        headers: { ...ctx.auth, 'idempotency-key': 'gen-discard-0002' },
        payload: {}
      })
      expect(second.statusCode).toBe(200)
    } finally {
      await ctx.close()
    }
  })
})

describe('generation Ark routing', () => {
  it('routes Ark generation through the selected image model capability', async () => {
    const ctx = await createTestApp()
    try {
      const { project, version } = await committedPrompt(ctx)
      const arkChat = {
        id: 'doubao-seed-2-1-pro-260915',
        name: null,
        kind: 'chat' as const,
        adapter: 'openai-compatible' as const,
        capabilities: {
          schemaVersion: 'provider-capabilities/1' as const,
          chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
        }
      }
      const arkImage = {
        id: 'doubao-seedream-5-0-pro-260628',
        name: null,
        kind: 'image' as const,
        adapter: 'seedream' as const,
        capabilities: {
          schemaVersion: 'provider-capabilities/1' as const,
          image: {
            maxReferenceImages: 4,
            maxPromptChars: 20_000,
            supportsNegativePrompt: false,
            supportsWeightSyntax: false,
            supportsSeed: true,
            maxCount: 4,
            sizes: ['1024x1024']
          }
        }
      }
      const connection = ctx.services.providerConnections.create(
        {
          label: '火山方舟',
          kind: 'chat',
          adapter: 'openai-compatible',
          presetId: 'volcengine-ark',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [arkChat, arkImage],
          defaultModelId: arkImage.id
        },
        { requestId: 'req_ark_prepare', traceId: 'trc_ark_prepare' }
      )
      expect(ctx.services.providerConnections.resolveModel(connection.id, 'chat')).toMatchObject({
        modelId: arkChat.id,
        adapter: 'openai-compatible'
      })
      const prepared = ctx.services.generations.prepare(project.id, {
        promptVersionId: version.id,
        providerConnectionId: connection.id,
        count: 1,
        size: '1024x1024',
        includeBaseArtworkReference: false
      })
      expect(prepared.model).toMatchObject({ modelId: arkImage.id, adapter: 'seedream' })
      const explicit = ctx.services.generations.prepare(project.id, {
        promptVersionId: version.id,
        providerConnectionId: connection.id,
        modelId: arkImage.id,
        count: 1,
        includeBaseArtworkReference: false
      })
      expect(explicit.model).toMatchObject({ modelId: arkImage.id, adapter: 'seedream' })
    } finally {
      await ctx.close()
    }
  })
})
