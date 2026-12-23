import { describe, expect, it, vi } from 'vitest'
import { getErrorDefinition } from '@agent2live/contracts'
import { createMockChatProvider, ProviderError } from '@agent2live/providers'
import { AppError } from '../../../src/platform/errors'
import { createTestApp } from '../../helpers/app'
import {
  multipartPayload,
  postMetadataOnlyInput,
  seedProject,
  specWithAsset
} from '../../helpers/seed-prompt'
import { png } from '../../helpers/files'

async function prepareDraft(ctx: Awaited<ReturnType<typeof createTestApp>>) {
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
  const source = await png(320, 480)
  const faceBytes = new Uint8Array(source.length)
  faceBytes.set(source)
  form.append('file_face', new Blob([faceBytes], { type: 'image/png' }), 'face.png')
  const packed = await multipartPayload(form)
  const input = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-projects/${project.id}/prompt-inputs`,
    headers: { ...ctx.auth, 'content-type': packed.contentType },
    payload: packed.payload
  })
  const body = input.json<{
    submission: { id: string; materials: Array<{ assetId: string }> }
    draft: { id: string; revision: number; rowVersion: number }
  }>()
  const assetId = body.submission.materials[0]!.assetId
  const saved = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${body.draft.id}`,
    headers: { ...ctx.auth, 'if-match': `"${body.draft.rowVersion}"` },
    payload: { state: specWithAsset(assetId) }
  })
  expect(saved.statusCode).toBe(200)
  const draft = saved.json<{ id: string; revision: number; rowVersion: number }>()
  return { project, input: body, draft, assetId }
}

let providerCreateSeq = 0
function nextProviderKey(prefix: string): string {
  providerCreateSeq += 1
  return `${prefix}-${String(providerCreateSeq).padStart(4, '0')}`
}

async function createMockChat(ctx: Awaited<ReturnType<typeof createTestApp>>) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': nextProviderKey('provider-mock-chat') },
    payload: {
      label: 'Mock chat',
      kind: 'chat',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
      }
    }
  })
  return response.json<{ id: string }>()
}

async function enqueueReverse(
  ctx: Awaited<ReturnType<typeof createTestApp>>,
  projectId: string,
  connectionId: string,
  key: string,
  modelId?: string
) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/agent-runs',
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload: {
      definitionId: 'artwork.prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: projectId },
      context: { operation: 'prompt.reverse', mockProtocol: true },
      provider: { connectionId, modelId: modelId ?? 'mock-chat' },
      idempotencyKey: key
    }
  })
}

async function waitForRun(ctx: Awaited<ReturnType<typeof createTestApp>>, runId: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/agent-runs/${runId}`,
      headers: ctx.auth
    })
    const run = response.json<{ status: string; errorCode: string | null }>()
    if (['completed', 'failed', 'cancelled', 'unknown_outcome'].includes(run.status)) return run
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('agent run did not settle')
}

async function resultFromRun(
  ctx: Awaited<ReturnType<typeof createTestApp>>,
  runId: string
): Promise<{ reverseResultId: string }> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/prompt-reverse-results/by-agent-run/${runId}`,
      headers: ctx.auth
    })
    if (response.statusCode === 200) {
      return { reverseResultId: response.json<{ id: string }>().id }
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('reverse result was not materialized')
}

async function createReverseChat(
  ctx: Awaited<ReturnType<typeof createTestApp>>,
  key: string,
  models: Array<{ id: string; supportsVision: boolean }>
) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload: {
      label: 'Reverse Multi',
      kind: 'chat',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
      },
      models: models.map((model) => ({
        id: model.id,
        name: null,
        kind: 'chat',
        adapter: 'mock',
        capabilities: {
          schemaVersion: 'provider-capabilities/1',
          chat: {
            maxImages: model.supportsVision ? 8 : 0,
            maxPromptChars: 20_000,
            supportsVision: model.supportsVision
          }
        }
      }))
    }
  })
  expect(response.statusCode).toBe(201)
  return response.json<{ id: string }>()
}

async function readyResult(ctx: Awaited<ReturnType<typeof createTestApp>>, key: string) {
  const { project, draft, assetId } = await prepareDraft(ctx)
  const connection = await createMockChat(ctx)
  const created = await enqueueReverse(ctx, project.id, connection.id, key)
  expect(created.statusCode).toBe(202)
  const runId = created.json<{ runId: string }>().runId
  expect(await waitForRun(ctx, runId)).toMatchObject({ status: 'completed' })
  const { reverseResultId } = await resultFromRun(ctx, runId)
  return { project, draft, assetId, connection, runId, reverseResultId }
}

describe('prompt reverse', () => {
  it('allows slow reasoning models enough time to return a prompt spec', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      let timeoutMs: number | undefined
      let maxTokens: number | undefined
      const mock = createMockChatProvider()
      vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue({
        kind: 'chat',
        generate: (request, context) => {
          timeoutMs = context.timeoutMs
          maxTokens = request.maxTokens
          return mock.generate(request, context)
        }
      })
      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-timeout-0001')
      await waitForRun(ctx, created.json<{ runId: string }>().runId)

      expect(timeoutMs).toBeGreaterThanOrEqual(180_000)
      expect(maxTokens).toBeGreaterThanOrEqual(12_000)
      expect(created.statusCode).toBe(202)
    } finally {
      await ctx.close()
    }
  })

  it('entrypoints provider authentication failures without downgrading the code', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue({
        kind: 'chat',
        async generate() {
          throw new ProviderError('PROVIDER_AUTH_FAILED', 'bad key')
        }
      })

      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-auth-0001')
      const run = await waitForRun(ctx, created.json<{ runId: string }>().runId)
      expect(run).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_AUTH_FAILED' })
      expect(getErrorDefinition('PROVIDER_AUTH_FAILED').httpStatus).toBe(401)
      expect(run.errorCode).not.toBe('PROVIDER_UNAVAILABLE')
    } finally {
      await ctx.close()
    }
  })

  it('entrypoints provider resolution failures without downgrading the code', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      vi.spyOn(ctx.services.providerConnections, 'resolveModel').mockImplementation(() => {
        throw new AppError('PROVIDER_NOT_CONFIGURED', {})
      })
      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-resolve-0001')

      const run = await waitForRun(ctx, created.json<{ runId: string }>().runId)
      expect(run).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_NOT_CONFIGURED' })
      expect(run.errorCode).not.toBe('PROVIDER_UNAVAILABLE')
    } finally {
      await ctx.close()
    }
  })

  it('returns the same agent run for a replayed idempotency key', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const mock = createMockChatProvider()
      vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue(mock)

      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-retry-0001')
      const replay = await enqueueReverse(ctx, project.id, connection.id, 'reverse-retry-0001')
      const runId = created.json<{ runId: string }>().runId
      expect(replay.json<{ runId: string }>().runId).toBe(runId)
      expect(await waitForRun(ctx, runId)).toMatchObject({ status: 'completed' })
    } finally {
      await ctx.close()
    }
  })

  it('maps an empty model output to a retryable invalid-output failure', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue({
        kind: 'chat',
        async generate() {
          return { text: '', model: 'mock-chat', providerRequestId: null, usage: null }
        }
      })

      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-empty-0001')
      const run = await waitForRun(ctx, created.json<{ runId: string }>().runId)
      expect(run).toMatchObject({ status: 'failed', errorCode: 'AGENT_OUTPUT_SCHEMA_INVALID' })
    } finally {
      await ctx.close()
    }
  })

  it('uses the current draft references rather than the original submission materials', async () => {
    const ctx = await createTestApp()
    try {
      const { project, draft, assetId } = await prepareDraft(ctx)
      const second = (
        await ctx.services.assets.ingestUpload({
          bytes: await png(360, 540),
          declaredMime: 'image/png',
          originalName: 'draft-style.png',
          requestId: 'reverse-draft-refs',
          traceId: 'reverse-draft-refs'
        })
      ).asset
      const state = specWithAsset(assetId) as {
        materialRefs: Array<Record<string, unknown>>
      }
      state.materialRefs = [
        ...state.materialRefs,
        { assetId: second.id, role: 'style_reference', note: '当前草稿参考', weight: 1, locked: false }
      ]
      const saved = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/art-projects/${project.id}/prompt-drafts/${draft.id}`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: { state }
      })
      expect(saved.statusCode).toBe(200)
      const savedDraft = saved.json<{ rowVersion: number }>()
      const connection = await createMockChat(ctx)
      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-draft-refs-0001')
      expect(created.statusCode).toBe(202)
      const runId = created.json<{ runId: string }>().runId
      expect(await waitForRun(ctx, runId)).toMatchObject({ status: 'completed' })
      const { reverseResultId } = await resultFromRun(ctx, runId)
      const applied = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: {
          ...ctx.auth,
          'if-match': `"${savedDraft.rowVersion}"`,
          'idempotency-key': 'reverse-apply-draft-refs'
        },
        payload: {}
      })
      expect(applied.statusCode).toBe(200)
      expect(applied.json()).toMatchObject({
        draft: {
          state: {
            materialRefs: [
              { assetId, role: 'identity_reference' },
              { assetId: second.id, role: 'style_reference', note: '当前草稿参考' }
            ]
          }
        }
      })
    } finally {
      await ctx.close()
    }
  })

  it('runs a mock reverse agent, stores a ready candidate, and applies it with If-Match', async () => {
    const ctx = await createTestApp()
    try {
      const { project, draft } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-key-0001')
      expect(created.statusCode).toBe(202)
      const runId = created.json<{ runId: string }>().runId
      expect(created.headers.location).toBe(`/api/v1/agent-runs/${runId}`)
      expect(await waitForRun(ctx, runId)).toMatchObject({ status: 'completed' })
      const { reverseResultId } = await resultFromRun(ctx, runId)
      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}`,
        headers: ctx.auth
      })
      const result = detail.json<{
        status: string
        contentHash: string
        state: {
          blocks: Array<{ locked: boolean; requirementRefs: string[] }>
          negativeBlocks: Array<{ requirementRefs: string[] }>
        }
      }>()
      const derivedBody = result.state as unknown as { fullPrompt: string }
      expect(result.status).toBe('ready')
      expect(result.contentHash).toMatch(/^[0-9a-f]{64}$/)
      expect(derivedBody.fullPrompt).toMatch(/银白长发的蓝眼少女.*清爽赛璐璐.*避免写实皮肤/s)
      expect(
        result.state.blocks.some((block) => block.locked && block.requirementRefs.includes('req_identity'))
      ).toBe(true)
      expect(result.state.negativeBlocks.some((block) => block.requirementRefs.includes('req_avoid'))).toBe(
        true
      )

      const applied = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: {}
      })
      expect(applied.statusCode).toBe(200)
      const appliedBody = applied.json<{
        result: { status: string }
        draft: { rowVersion: number; revision: number }
      }>()
      expect(appliedBody.result.status).toBe('applied')
      expect(appliedBody.draft.rowVersion).toBe(draft.rowVersion + 1)

      const again = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': `"${appliedBody.draft.rowVersion}"` },
        payload: {}
      })
      expect(again.statusCode).toBe(409)
      expect(again.json()).toMatchObject({ error: { code: 'PROMPT_REVERSE_RESOLVED' } })
    } finally {
      await ctx.close()
    }
  })

  it('merges only the accepted blocks from a reverse result', async () => {
    const ctx = await createTestApp()
    try {
      const { draft, reverseResultId } = await readyResult(ctx, 'reverse-partial-0001')

      const unknown = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: { blockIds: ['missing.block'] }
      })
      expect(unknown.statusCode).toBe(400)
      expect(unknown.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const applied = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: { blockIds: ['style.requested'] }
      })
      expect(applied.statusCode).toBe(200)
      const body = applied.json<{
        result: { status: string }
        draft: {
          state: {
            fullPrompt: string
            blocks: Array<{ id: string; text: string }>
            negativeBlocks: Array<{ id: string }>
          }
        }
      }>()
      expect(body.result.status).toBe('applied')
      const blockIds = body.draft.state.blocks.map((block) => block.id)
      expect(blockIds).toContain('style.requested')
      expect(blockIds).toContain('style.rendering')
      expect(blockIds).toContain('subject.identity')
      expect(body.draft.state.negativeBlocks.map((block) => block.id)).toEqual(['negative.realism'])
      expect(body.draft.state.fullPrompt).toContain('清爽赛璐璐')
      expect(body.draft.state.fullPrompt).toContain('清爽的日系赛璐璐插画')
    } finally {
      await ctx.close()
    }
  })

  it('can accept a negative reverse block without applying the positive candidates', async () => {
    const ctx = await createTestApp()
    try {
      const { draft, reverseResultId } = await readyResult(ctx, 'reverse-partial-0002')
      const applied = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: { blockIds: ['negative.avoid'] }
      })
      expect(applied.statusCode).toBe(200)
      const state = applied.json<{
        draft: {
          state: {
            blocks: Array<{ id: string }>
            negativeBlocks: Array<{ id: string; text: string }>
          }
        }
      }>().draft.state
      expect(state.blocks.map((block) => block.id)).not.toContain('style.requested')
      expect(state.negativeBlocks.map((block) => block.id)).toContain('negative.avoid')
      expect(state.negativeBlocks.map((block) => block.id)).toContain('negative.realism')
      expect(state.negativeBlocks.find((block) => block.id === 'negative.avoid')?.text).toBe('避免写实皮肤')
    } finally {
      await ctx.close()
    }
  })

  it('feeds the pinned brief to reverse and preserves its locked projection', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await seedProject(ctx)
      const input = await postMetadataOnlyInput(ctx, project.id, {
        characterBrief: {
          schemaVersion: 'character-brief/1',
          identity: { fullName: '雾原铃' },
          appearance: { hair: '银灰色短发' },
          personality: { traits: ['谨慎'] }
        },
        requirements: [{ id: 'req_identity', text: '银灰短发', strength: 'must' }],
        materials: []
      })
      expect(input.statusCode).toBe(201)
      const body = input.json<{ submission: { characterBriefVersionId: string } }>()
      const connection = await createMockChat(ctx)
      const created = await enqueueReverse(ctx, project.id, connection.id, 'reverse-key-brief-0001')
      const runId = created.json<{ runId: string }>().runId
      expect(await waitForRun(ctx, runId)).toMatchObject({ status: 'completed' })
      const { reverseResultId: resultId } = await resultFromRun(ctx, runId)
      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/prompt-reverse-results/${resultId}`,
        headers: ctx.auth
      })
      const result = detail.json<{
        state: {
          characterBriefVersionId?: string
          blocks: Array<{ id: string; source: string; locked: boolean; text: string }>
        }
      }>().state
      expect(result.characterBriefVersionId).toBe(body.submission.characterBriefVersionId)
      const hair = result.blocks.find((block) => block.id === 'brief.appearance.hair')
      expect(hair?.locked).toBe(true)
      expect(hair?.text).toContain('银灰色短发')
      expect(JSON.stringify(result.blocks)).not.toContain('谨慎')
      expect(result.blocks.some((block) => block.id === 'subject.identity')).toBe(true)
    } finally {
      await ctx.close()
    }
  })

  it('is idempotent for the same key and payload and returns the same run', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const first = await enqueueReverse(ctx, project.id, connection.id, 'reverse-key-0002')
      const second = await enqueueReverse(ctx, project.id, connection.id, 'reverse-key-0002')
      expect(first.statusCode).toBe(202)
      expect(second.statusCode).toBe(202)
      expect(second.json<{ runId: string }>().runId).toBe(first.json<{ runId: string }>().runId)
    } finally {
      await ctx.close()
    }
  })

  it('rejects apply after the draft changed and allows discard only while ready', async () => {
    const ctx = await createTestApp()
    try {
      const { project, draft, assetId, reverseResultId } = await readyResult(ctx, 'reverse-key-0003')

      const changedInput = specWithAsset(assetId) as { blocks: Array<{ text: string }> }
      changedInput.blocks[1]!.text = '清爽的厚涂插画'
      const changed = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/art-projects/${project.id}/prompt-drafts/${draft.id}`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: { state: changedInput }
      })
      expect(changed.statusCode).toBe(200)
      const changedDraft = changed.json<{ rowVersion: number }>()

      const stale = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: {}
      })
      expect(stale.statusCode).toBe(409)
      expect(stale.json()).toMatchObject({ error: { code: 'PROMPT_REVERSE_STALE' } })

      const discarded = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/discard`,
        headers: { ...ctx.auth, 'if-match': `"${changedDraft.rowVersion}"` },
        payload: {}
      })
      expect(discarded.statusCode).toBe(200)
      expect(discarded.json()).toMatchObject({ status: 'discarded' })

      const list = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/art-projects/${project.id}/prompt-reverse-results?status=discarded`,
        headers: ctx.auth
      })
      const items = list.json<{ items: Array<{ state: unknown; status: string }> }>().items
      expect(items).toHaveLength(1)
      expect(items[0]?.status).toBe('discarded')
      expect(items[0]?.state).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('guards Idempotency-Key, locked drafts, If-Match, and missing results', async () => {
    const ctx = await createTestApp()
    try {
      const { project, draft, assetId } = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)

      const missingKey = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/agent-runs',
        headers: ctx.auth,
        payload: {
          definitionId: 'artwork.prompt.reverse',
          definitionVersion: '1.0.0',
          scope: { kind: 'artProject', id: project.id },
          context: { operation: 'prompt.reverse', mockProtocol: true },
          provider: { connectionId: connection.id, modelId: 'mock-chat' }
        }
      })
      expect(missingKey.statusCode).toBe(400)
      expect(missingKey.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const locked = specWithAsset(assetId) as { lockAll: boolean }
      locked.lockAll = true
      const saved = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/art-projects/${project.id}/prompt-drafts/${draft.id}`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion}"` },
        payload: { state: locked }
      })
      expect(saved.statusCode).toBe(200)
      const lockedResponse = await enqueueReverse(ctx, project.id, connection.id, 'reverse-key-0004')
      expect(lockedResponse.statusCode).toBe(423)
      expect(lockedResponse.json()).toMatchObject({ error: { code: 'PROMPT_BLOCK_LOCKED' } })
      expect(ctx.db.prepare('select count(*) as n from jobs').get()).toEqual({ n: 0 })

      const missing = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/prompt-reverse-results/prv_01J00000000000000000000000',
        headers: ctx.auth
      })
      expect(missing.statusCode).toBe(404)
      expect(missing.json()).toMatchObject({ error: { code: 'RESOURCE_NOT_FOUND' } })
    } finally {
      await ctx.close()
    }
  })

  it('requires a single If-Match header when applying', async () => {
    const ctx = await createTestApp()
    try {
      const { draft, reverseResultId } = await readyResult(ctx, 'reverse-key-0005')

      const missing = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: ctx.auth,
        payload: {}
      })
      expect(missing.statusCode).toBe(428)
      expect(missing.json()).toMatchObject({ error: { code: 'PRECONDITION_REQUIRED' } })

      const repeated = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': ['"1"', '"2"'] } as unknown as Record<string, string>,
        payload: {}
      })
      expect(repeated.statusCode).toBe(400)
      expect(repeated.json()).toMatchObject({
        error: { code: 'REQUEST_INVALID', details: { reason: 'if_match_multiple' } }
      })

      const wrongVersion = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-reverse-results/${reverseResultId}/apply`,
        headers: { ...ctx.auth, 'if-match': `"${draft.rowVersion + 10}"` },
        payload: {}
      })
      expect(wrongVersion.statusCode).toBe(409)
      expect(wrongVersion.json()).toMatchObject({ error: { code: 'ROW_VERSION_CONFLICT' } })
    } finally {
      await ctx.close()
    }
  })

  it('rejects a reverse task when the draft has references and no model supports vision', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const provider = await createReverseChat(ctx, 'provider-reverse-text-0001', [
        { id: 'text-only', supportsVision: false }
      ])
      const rejected = await enqueueReverse(ctx, project.id, provider.id, 'reverse-no-vision-0001')
      expect(rejected.statusCode).toBe(202)
      expect(await waitForRun(ctx, rejected.json<{ runId: string }>().runId)).toMatchObject({
        status: 'failed',
        errorCode: 'PROVIDER_MODEL_NOT_AVAILABLE'
      })
    } finally {
      await ctx.close()
    }
  })

  it('records the requested vision model in the agent run', async () => {
    const ctx = await createTestApp()
    try {
      const { project } = await prepareDraft(ctx)
      const provider = await createReverseChat(ctx, 'provider-reverse-vision-0001', [
        { id: 'text-only', supportsVision: false },
        { id: 'vision-model', supportsVision: true }
      ])
      const created = await enqueueReverse(
        ctx,
        project.id,
        provider.id,
        'reverse-vision-0001',
        'vision-model'
      )
      expect(created.statusCode).toBe(202)
      const runId = created.json<{ runId: string }>().runId
      const run = ctx.db.prepare('select provider_model_id from agent_runs where id = ?').get(runId) as {
        provider_model_id: string
      }
      expect(run.provider_model_id).toBe('vision-model')
    } finally {
      await ctx.close()
    }
  })
})
