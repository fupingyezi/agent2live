import { describe, expect, it } from 'vitest'
import { hashCanonical, newId } from '@agent2live/contracts'
import { createTestApp } from '../../helpers/app'
import { multipartPayload, seedProject, specWithAsset } from '../../helpers/seed-prompt'
import { png } from '../../helpers/files'
import {
  applyGenerationConversion,
  generationRequestSchema,
  preflightGenerationConversion
} from '../../../src/domains/artwork'

type Ctx = Awaited<ReturnType<typeof createTestApp>>

interface GenerationResult {
  id: string
  status: string
  requestHash: string
  candidates: Array<{ id: string; assetId: string; status: string }>
}

interface LegacyArtBefore {
  source_json: string
  content_hash: string
  validation_json: string
  canvas_transform_json: string
}

interface LegacyFixture {
  convertedId: string
  archivedId: string
  newArtVersionId: string
  legacyArtVersionId: string
  legacyArtContentHash: string
  newRequestHash: string
  legacyRequestHash: string
  archivedBefore: { request_json: string; request_hash: string }
  legacyArtBefore: LegacyArtBefore
  forkId: string
}

async function committedPrompt(ctx: Ctx) {
  const { project } = await seedProject(ctx)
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
      materials: [
        {
          partName: 'face',
          fileField: 'file_face',
          role: 'identity_reference',
          note: '脸型',
          weight: 1,
          locked: true,
          sortOrder: 0
        }
      ]
    })
  )
  form.append('file_face', new Blob([new Uint8Array(await png(320, 480))], { type: 'image/png' }), 'face.png')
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
  const saved = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${inputBody.draft.id}`,
    headers: { ...ctx.auth, 'if-match': `"${inputBody.draft.rowVersion}"` },
    payload: { state: specWithAsset(inputBody.submission.materials[0]!.assetId) }
  })
  expect(saved.statusCode).toBe(200)
  const commit = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${inputBody.draft.id}/commit`,
    headers: {
      ...ctx.auth,
      'if-match': `"${saved.json<{ rowVersion: number }>().rowVersion}"`,
      'idempotency-key': 'gen-conv-commit-0001'
    },
    payload: {}
  })
  expect(commit.statusCode).toBe(201)
  return { project, versionId: commit.json<{ version: { id: string } }>().version.id }
}

async function mockImageConnection(ctx: Ctx, key: string) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': key },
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
          sizes: ['512x896', '1024x1792']
        }
      }
    }
  })
  expect(response.statusCode).toBe(201)
  return response.json<{ id: string }>()
}

async function runGeneration(
  ctx: Ctx,
  projectId: string,
  promptVersionId: string,
  connectionId: string,
  key: string,
  count: number
): Promise<GenerationResult> {
  const created = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-projects/${projectId}/generations`,
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload: { promptVersionId, providerConnectionId: connectionId, count, size: '512x896' }
  })
  expect(created.statusCode).toBe(202)
  const runId = created.json<{ runId: string }>().runId
  await ctx.services.agent.harness.awaitTerminal(runId)
  const fetched = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/generations/by-agent-run/${runId}`,
    headers: ctx.auth
  })
  expect(fetched.statusCode).toBe(200)
  return fetched.json<GenerationResult>()
}

function requestRow(ctx: Ctx, generationId: string): { request_json: string; request_hash: string } {
  return ctx.db
    .prepare('select request_json, request_hash from generation_jobs where id = ?')
    .get(generationId) as { request_json: string; request_hash: string }
}

/** 把新格式请求改写成升级前形态：旧字段名、可选去掉 model，并按旧键重算请求哈希。 */
function legacyRequestJson(currentJson: string, keepModel: boolean): { json: string; hash: string } {
  const current = JSON.parse(currentJson) as Record<string, unknown>
  const legacy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(current)) {
    if (key === 'generationId') legacy['generationJobId'] = value
    else if (key === 'requestHash' || (!keepModel && key === 'model')) continue
    else legacy[key] = value
  }
  const hash = hashCanonical(legacy)
  return { json: JSON.stringify({ ...legacy, requestHash: hash }), hash }
}

function rewriteGeneration(
  ctx: Ctx,
  generationId: string,
  currentJson: string,
  keepModel: boolean
): { json: string; hash: string } {
  const legacy = legacyRequestJson(currentJson, keepModel)
  ctx.db
    .prepare('update generation_jobs set request_json = ?, request_hash = ? where id = ?')
    .run(legacy.json, legacy.hash, generationId)
  return legacy
}

async function acceptCandidate(ctx: Ctx, candidateId: string, key: string): Promise<string> {
  const accepted = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/generation-candidates/${candidateId}/accept`,
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload: { expectedActiveArtVersionId: null }
  })
  expect(accepted.statusCode).toBe(201)
  return accepted.json<{ artVersion: { id: string } }>().artVersion.id
}

interface LegacyArtInsert {
  id: string
  projectId: string
  promptVersionId: string
  generationId: string
  candidate: { id: string; assetId: string }
  assetSha256: string
  parentVersionId: string
  generationRequestHash: string
}

function insertLegacyArtVersion(
  ctx: Ctx,
  input: LegacyArtInsert
): { contentHash: string; source: Record<string, unknown> } {
  const validation = { schemaVersion: 'art-validation/1', status: 'passed' }
  const canvasTransform = { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 }
  const source = {
    schemaVersion: 'art-source/1',
    kind: 'generation_candidate',
    candidateId: input.candidate.id,
    generationJobId: input.generationId,
    generationRequestHash: input.generationRequestHash
  }
  const contentHash = hashCanonical({
    schemaVersion: 'art-version/2',
    artwork: { assetId: input.candidate.assetId, sha256: input.assetSha256 },
    promptVersionId: input.promptVersionId,
    generationJobId: input.generationId,
    generationRequestHash: input.generationRequestHash,
    parentVersionId: input.parentVersionId,
    originVersionId: input.id,
    sourceKind: 'generated',
    source,
    validation,
    canvasTransform
  })
  ctx.db
    .prepare(
      `insert into art_versions
       (id, art_project_id, parent_version_id, origin_version_id, prompt_version_id, artwork_asset_id,
        generation_job_id, source_kind, source_json, validation_json, canvas_transform_json,
        content_hash, version_number, created_at)
       values (?, ?, ?, ?, ?, ?, ?, 'generated', ?, ?, ?, ?, 2, ?)`
    )
    .run(
      input.id,
      input.projectId,
      input.parentVersionId,
      input.id,
      input.promptVersionId,
      input.candidate.assetId,
      input.generationId,
      JSON.stringify(source),
      JSON.stringify(validation),
      JSON.stringify(canvasTransform),
      contentHash,
      ctx.clock.now()
    )
  return { contentHash, source }
}

async function legacyFixture(ctx: Ctx): Promise<LegacyFixture> {
  const { project, versionId } = await committedPrompt(ctx)
  const connection = await mockImageConnection(ctx, 'gen-conv-provider-0001')
  const generation = await runGeneration(ctx, project.id, versionId, connection.id, 'gen-conv-0001', 2)
  expect(generation.candidates).toHaveLength(2)
  const newArtVersionId = await acceptCandidate(ctx, generation.candidates[0]!.id, 'gen-conv-accept-0001')
  const newArtRow = ctx.db
    .prepare('select source_json from art_versions where id = ?')
    .get(newArtVersionId) as { source_json: string }
  expect(JSON.parse(newArtRow.source_json)).toMatchObject({ generationId: generation.id })

  const current = requestRow(ctx, generation.id)
  const legacy = rewriteGeneration(ctx, generation.id, current.request_json, true)
  const candidate = generation.candidates[1]!
  const asset = ctx.db.prepare('select id, sha256 from assets where id = ?').get(candidate.assetId) as {
    id: string
    sha256: string
  }
  const legacyArtVersionId = newId('artVersion')
  const legacyArt = insertLegacyArtVersion(ctx, {
    id: legacyArtVersionId,
    projectId: project.id,
    promptVersionId: versionId,
    generationId: generation.id,
    candidate: { id: candidate.id, assetId: asset.id },
    assetSha256: asset.sha256,
    parentVersionId: newArtVersionId,
    generationRequestHash: legacy.hash
  })
  const forked = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-versions/${legacyArtVersionId}/forks`,
    headers: { ...ctx.auth, 'idempotency-key': 'gen-conv-fork-0001' },
    payload: { title: '旧版分叉', branchLabel: '旧版分叉' }
  })
  expect(forked.statusCode).toBe(201)
  const fork = forked.json<{ fork: { id: string; sourceHash: string } }>().fork
  expect(fork.sourceHash).toBe(legacyArt.contentHash)

  const archived = await runGeneration(ctx, project.id, versionId, connection.id, 'gen-conv-0002', 1)
  const archivedCurrent = requestRow(ctx, archived.id)
  rewriteGeneration(ctx, archived.id, archivedCurrent.request_json, false)
  const legacyArtBefore = ctx.db
    .prepare(
      'select source_json, content_hash, validation_json, canvas_transform_json from art_versions where id = ?'
    )
    .get(legacyArtVersionId) as LegacyArtBefore
  return {
    convertedId: generation.id,
    archivedId: archived.id,
    newArtVersionId,
    legacyArtVersionId,
    legacyArtContentHash: legacyArt.contentHash,
    newRequestHash: current.request_hash,
    legacyRequestHash: legacy.hash,
    archivedBefore: requestRow(ctx, archived.id),
    legacyArtBefore,
    forkId: fork.id
  }
}

describe('generation conversion preflight', () => {
  it('maps request hashes and preserves rows without writing', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const before = requestRow(ctx, f.convertedId)
      const report = preflightGenerationConversion(ctx.db)

      expect(report).toMatchObject({
        mode: 'preflight',
        generations: 1,
        archived: [f.archivedId],
        artVersions: 2,
        candidates: 2,
        forks: 1,
        skipped: []
      })
      expect(report.requestHashMappings).toEqual([
        {
          generationId: f.convertedId,
          legacyRequestHash: f.legacyRequestHash,
          requestHash: f.newRequestHash
        }
      ])
      const legacyArt = report.artVersionHashMappings.find(
        (mapping) => mapping.artVersionId === f.legacyArtVersionId
      )
      expect(legacyArt).toMatchObject({
        generationId: f.convertedId,
        legacyContentHash: f.legacyArtContentHash
      })
      expect(legacyArt!.canonicalContentHash).not.toBe(legacyArt!.legacyContentHash)
      const newArt = report.artVersionHashMappings.find(
        (mapping) => mapping.artVersionId === f.newArtVersionId
      )
      expect(newArt!.legacyContentHash).toBe(newArt!.canonicalContentHash)
      expect(requestRow(ctx, f.convertedId)).toEqual(before)
      expect(requestRow(ctx, f.archivedId)).toEqual(f.archivedBefore)
    } finally {
      await ctx.close()
    }
  })
})

describe('generation conversion apply', () => {
  it('rewrites legacy requests to generationId with recomputed hashes', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const applied = applyGenerationConversion(ctx.db)
      expect(applied).toMatchObject({
        mode: 'apply',
        generations: 1,
        archived: [f.archivedId],
        artVersions: 2,
        candidates: 2,
        forks: 1,
        skipped: []
      })

      const convertedRow = requestRow(ctx, f.convertedId)
      const converted = JSON.parse(convertedRow.request_json) as Record<string, unknown>
      expect(converted).not.toHaveProperty('generationJobId')
      expect(converted['generationId']).toBe(f.convertedId)
      expect(convertedRow.request_hash).toBe(f.newRequestHash)
      expect(convertedRow.request_hash).not.toBe(f.legacyRequestHash)
      expect(converted['requestHash']).toBe(f.newRequestHash)
      expect(generationRequestSchema.parse(converted).model.providerConnectionId).toBeTypeOf('string')

      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/generations/${f.convertedId}`,
        headers: ctx.auth
      })
      expect(detail.statusCode).toBe(200)
      expect(detail.json<{ request: Record<string, unknown> }>().request['generationId']).toBe(f.convertedId)
    } finally {
      await ctx.close()
    }
  })

  it('keeps archived records byte-for-byte and viewable without a model', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const applied = applyGenerationConversion(ctx.db)
      expect(applied.archived).toEqual([f.archivedId])

      const archivedRow = requestRow(ctx, f.archivedId)
      expect(archivedRow).toEqual(f.archivedBefore)
      const archivedJson = JSON.parse(archivedRow.request_json) as Record<string, unknown>
      expect(archivedJson['generationJobId']).toBe(f.archivedId)
      expect(archivedJson).not.toHaveProperty('model')
      expect(generationRequestSchema.safeParse(archivedJson).success).toBe(false)
      const archivedDetail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/generations/${f.archivedId}`,
        headers: ctx.auth
      })
      expect(archivedDetail.statusCode).toBe(200)
      const archivedDto = archivedDetail.json<{
        modelId: string | null
        count: number
        request: Record<string, unknown> | null
      }>()
      expect(archivedDto.modelId).toBeNull()
      expect(archivedDto.count).toBe(1)
      expect(archivedDto.request).toMatchObject({ generationJobId: f.archivedId })
      expect(archivedDto.request).not.toHaveProperty('model')
      const legacyArtRow = ctx.db
        .prepare(
          'select source_json, content_hash, validation_json, canvas_transform_json from art_versions where id = ?'
        )
        .get(f.legacyArtVersionId) as LegacyArtBefore
      expect(legacyArtRow).toEqual(f.legacyArtBefore)
      const forkRow = ctx.db.prepare('select source_hash from project_forks where id = ?').get(f.forkId) as {
        source_hash: string
      }
      expect(forkRow.source_hash).toBe(f.legacyArtContentHash)
    } finally {
      await ctx.close()
    }
  })
})

describe('generation conversion idempotency', () => {
  it('leaves converted rows untouched on the second run', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      applyGenerationConversion(ctx.db)
      const snapshot = {
        converted: requestRow(ctx, f.convertedId),
        archived: requestRow(ctx, f.archivedId),
        art: ctx.db.prepare('select source_json, content_hash from art_versions order by id').all()
      }
      const second = applyGenerationConversion(ctx.db)
      expect(second).toMatchObject({
        mode: 'apply',
        generations: 0,
        archived: [f.archivedId],
        skipped: []
      })
      expect(second.requestHashMappings).toEqual([
        {
          generationId: f.convertedId,
          legacyRequestHash: f.legacyRequestHash,
          requestHash: f.newRequestHash
        }
      ])
      expect(requestRow(ctx, f.convertedId)).toEqual(snapshot.converted)
      expect(requestRow(ctx, f.archivedId)).toEqual(snapshot.archived)
      expect(ctx.db.prepare('select source_json, content_hash from art_versions order by id').all()).toEqual(
        snapshot.art
      )
    } finally {
      await ctx.close()
    }
  })
})

describe('generation conversion mismatches', () => {
  it('reports request hash mismatches without rewriting them', async () => {
    const ctx = await createTestApp()
    try {
      const f = await legacyFixture(ctx)
      const current = requestRow(ctx, f.convertedId)
      const tamperedRequest = {
        ...(JSON.parse(current.request_json) as Record<string, unknown>),
        requestHash: '0'.repeat(64)
      }
      ctx.db
        .prepare('update generation_jobs set request_json = ?, request_hash = ? where id = ?')
        .run(JSON.stringify(tamperedRequest), '0'.repeat(64), f.convertedId)
      const beforeBad = requestRow(ctx, f.convertedId)

      const report = applyGenerationConversion(ctx.db)
      expect(report.generations).toBe(0)
      expect(report.skipped).toEqual(
        expect.arrayContaining([{ kind: 'generation', id: f.convertedId, reason: 'request_hash_mismatch' }])
      )
      expect(requestRow(ctx, f.convertedId)).toEqual(beforeBad)
    } finally {
      await ctx.close()
    }
  })
})
