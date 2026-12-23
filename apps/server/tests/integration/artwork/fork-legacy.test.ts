import { describe, expect, it } from 'vitest'
import { hashCanonical, newId, promptSpecSchema, type PromptSpecV2 } from '@agent2live/contracts'
import { createTestApp } from '../../helpers/app'
import { postMetadataOnlyInput, seedProject, specWithAsset } from '../../helpers/seed-prompt'
import { deriveFullPrompt, specContentHash } from '../../../src/domains/prompt'

type Ctx = Awaited<ReturnType<typeof createTestApp>>

async function committedPrompt(ctx: Ctx) {
  const { project, asset } = await seedProject(ctx)
  const input = await postMetadataOnlyInput(ctx, project.id, {
    globalNotes: '清透',
    requirements: [
      { id: 'req_identity', text: '银白长发与蓝色眼睛', strength: 'must' },
      { id: 'req_style', text: '清爽赛璐璐', strength: 'prefer' },
      { id: 'req_avoid', text: '避免写实皮肤', strength: 'avoid' }
    ],
    materials: [
      {
        partName: 'face',
        assetId: asset.id,
        role: 'identity_reference',
        note: '脸型',
        weight: 1,
        locked: true,
        sortOrder: 0
      }
    ]
  })
  expect(input.statusCode).toBe(201)
  const body = input.json<{ draft: { id: string; rowVersion: number } }>()
  const saved = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${body.draft.id}`,
    headers: { ...ctx.auth, 'if-match': `"${body.draft.rowVersion}"` },
    payload: { state: specWithAsset(asset.id) }
  })
  expect(saved.statusCode).toBe(200)
  const commit = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${body.draft.id}/commit`,
    headers: {
      ...ctx.auth,
      'if-match': `"${saved.json<{ rowVersion: number }>().rowVersion}"`,
      'idempotency-key': 'fork-legacy-commit'
    },
    payload: {}
  })
  expect(commit.statusCode).toBe(201)
  return { project, asset, versionId: commit.json<{ version: { id: string } }>().version.id }
}

async function insertLegacyPromptVersion(ctx: Ctx, projectId: string, sourceVersionId: string) {
  const source = ctx.db
    .prepare('select content_json, input_submission_id from prompt_versions where id = ?')
    .get(sourceVersionId) as { content_json: string; input_submission_id: string }
  const parsed = promptSpecSchema.parse(JSON.parse(source.content_json))
  const legacy: PromptSpecV2 = {
    ...parsed,
    fullPrompt: '',
    materialRefs: [],
    blocks: parsed.blocks.map((block) => ({ ...block, materialRefs: [], evidence: [] })),
    negativeBlocks: parsed.negativeBlocks.map((block) => ({ ...block, materialRefs: [], evidence: [] }))
  }
  const hash = specContentHash(legacy)
  const id = newId('promptVersion')
  ctx.db
    .prepare(
      `insert into prompt_versions
       (id, art_project_id, input_submission_id, content_json, content_hash, version_number, created_at)
       values (?, ?, ?, ?, ?, 2, ?)`
    )
    .run(
      id,
      projectId,
      source.input_submission_id,
      JSON.stringify({ ...legacy, contentHash: hash }),
      hash,
      ctx.clock.now()
    )
  return { id, hash, expectedPrompt: deriveFullPrompt(legacy).fullPrompt }
}

function insertArtVersion(ctx: Ctx, projectId: string, promptVersionId: string, assetId: string): string {
  const id = newId('artVersion')
  ctx.db
    .prepare(
      `insert into art_versions
       (id, art_project_id, parent_version_id, origin_version_id, prompt_version_id, artwork_asset_id,
        generation_job_id, source_kind, source_json, validation_json, canvas_transform_json,
        content_hash, version_number, created_at)
       values (?, ?, null, ?, ?, ?, null, 'manual_upload', '{}', '{}', '{}', ?, 1, ?)`
    )
    .run(id, projectId, id, promptVersionId, assetId, hashCanonical({ id }), ctx.clock.now())
  return id
}

describe('legacy prompt forks', () => {
  it('normalizes a legacy prompt version before writing the seed version', async () => {
    const ctx = await createTestApp()
    try {
      const { project, versionId } = await committedPrompt(ctx)
      const legacy = await insertLegacyPromptVersion(ctx, project.id, versionId)
      const forked = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-versions/${legacy.id}/forks`,
        headers: { ...ctx.auth, 'idempotency-key': 'fork-legacy-prompt-0001' },
        payload: { title: '旧版分叉', branchLabel: '旧版分叉' }
      })
      expect(forked.statusCode).toBe(201)
      const body = forked.json<{
        fork: { sourceHash: string }
        seedPromptVersion: { contentHash: string; state: { fullPrompt: string; contentHash?: string } }
      }>()
      expect(legacy.expectedPrompt).not.toBe('')
      expect(body.fork.sourceHash).toBe(legacy.hash)
      expect(body.seedPromptVersion.state.fullPrompt).toBe(legacy.expectedPrompt)
      expect(body.seedPromptVersion.state.contentHash).toBe(body.seedPromptVersion.contentHash)
      expect(body.seedPromptVersion.contentHash).not.toBe(legacy.hash)
    } finally {
      await ctx.close()
    }
  })

  it('normalizes the prompt source when forking a legacy art version', async () => {
    const ctx = await createTestApp()
    try {
      const { project, asset, versionId } = await committedPrompt(ctx)
      const legacy = await insertLegacyPromptVersion(ctx, project.id, versionId)
      const artId = insertArtVersion(ctx, project.id, legacy.id, asset.id)
      const forked = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-versions/${artId}/forks`,
        headers: { ...ctx.auth, 'idempotency-key': 'fork-legacy-art-0001' },
        payload: { title: '旧版立绘分叉', branchLabel: '旧版立绘分叉' }
      })
      expect(forked.statusCode).toBe(201)
      const body = forked.json<{
        seedPromptVersion: { contentHash: string; state: { fullPrompt: string; contentHash?: string } }
        seedArtVersion: { id: string } | null
      }>()
      expect(body.seedPromptVersion.state.fullPrompt).toBe(legacy.expectedPrompt)
      expect(body.seedPromptVersion.state.contentHash).toBe(body.seedPromptVersion.contentHash)
      expect(body.seedArtVersion).not.toBeNull()
    } finally {
      await ctx.close()
    }
  })
})
