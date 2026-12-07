import { describe, expect, it } from 'vitest'
import type { PromptOperation } from '@agent2live/contracts'
import { createTestApp } from '../../helpers/app'
import { multipartPayload, seedProject, specWithAsset } from '../../helpers/seed-prompt'
import { png } from '../../helpers/files'

type Ctx = Awaited<ReturnType<typeof createTestApp>>

async function prepareDraft(ctx: Ctx) {
  const { project } = await seedProject(ctx)
  const form = new FormData()
  form.append(
    'metadata',
    JSON.stringify({
      characterBrief: {
        schemaVersion: 'character-brief/1',
        identity: { fullName: '雾原铃' },
        appearance: { hair: '银灰色短发' },
        personality: { traits: ['谨慎'] }
      },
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
  expect(input.statusCode).toBe(201)
  const body = input.json<{
    submission: { id: string; materials: Array<{ assetId: string }> }
    draft: { id: string; rowVersion: number }
  }>()
  const assetId = body.submission.materials[0]!.assetId
  const saved = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/art-projects/${project.id}/prompt-drafts/${body.draft.id}`,
    headers: { ...ctx.auth, 'if-match': `"${body.draft.rowVersion}"` },
    payload: { state: specWithAsset(assetId) }
  })
  expect(saved.statusCode).toBe(200)
  return {
    project,
    draft: body.draft,
    assetId,
    saved: saved.json<{ id: string; rowVersion: number }>()
  }
}

let providerCreateSeq = 0
function nextProviderKey(prefix: string): string {
  providerCreateSeq += 1
  return `${prefix}-${String(providerCreateSeq).padStart(4, '0')}`
}

async function createMockChat(ctx: Ctx) {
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

async function enqueueDraftSuggestion(
  ctx: Ctx,
  projectId: string,
  draftId: string,
  connectionId: string,
  key: string
) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/agent-runs',
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload: {
      definitionId: 'artwork.prompt.suggestion',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: projectId },
      context: {
        operation: 'prompt.suggestion',
        base: { kind: 'draft', draftId },
        intent: '增加柔和逆光',
        mockProtocol: true
      },
      provider: { connectionId, modelId: 'mock-chat' },
      idempotencyKey: key
    }
  })
}

async function waitForRun(ctx: Ctx, runId: string) {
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

async function suggestionFromJob(ctx: Ctx, runId: string) {
  const run = await waitForRun(ctx, runId)
  if (run.status !== 'completed') throw new Error(`agent run failed: ${run.errorCode}`)
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/prompt-suggestions/by-agent-run/${runId}`,
      headers: ctx.auth
    })
    if (response.statusCode === 200) {
      return {
        status: 'succeeded',
        result: { suggestionId: response.json<{ id: string }>().id }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('suggestion was not materialized')
}

async function suggestionOperations(ctx: Ctx, suggestionId: string): Promise<PromptOperation[]> {
  const detail = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/prompt-suggestions/${suggestionId}`,
    headers: ctx.auth
  })
  return detail.json<{ operations: PromptOperation[] }>().operations
}

function dependentSuggestionOperations(): PromptOperation[] {
  return [
    {
      op: 'add',
      block: {
        id: 'ai.suggestion.mock.dependent',
        category: 'style',
        label: 'AI 建议',
        text: '增加柔和逆光',
        weight: 1,
        locked: false,
        confidence: 0.5,
        evidence: [],
        source: 'ai-suggestion',
        priority: 10,
        requirementRefs: [],
        materialRefs: []
      }
    },
    {
      op: 'setWeight',
      blockId: 'ai.suggestion.mock.dependent',
      before: 1,
      after: 1.2,
      reason: '提高权重'
    }
  ]
}

function setSuggestionOperations(ctx: Ctx, suggestionId: string, operations: PromptOperation[]): void {
  ctx.db
    .prepare('update prompt_suggestions set operations_json = ? where id = ?')
    .run(JSON.stringify(operations), suggestionId)
}

describe('prompt suggestions', () => {
  it('generates and accepts a draft suggestion into a new draft revision', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-0001'
      )
      expect(created.statusCode).toBe(202)
      const jobId = created.json<{ runId: string }>().runId
      await ctx.services.jobs.tick()
      const job = await suggestionFromJob(ctx, jobId)
      expect(job.status).toBe('succeeded')

      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/prompt-suggestions/${job.result.suggestionId}`,
        headers: ctx.auth
      })
      const suggestion = detail.json<{
        status: string
        operations: unknown[]
        baseDraftRowVersion: number
      }>()
      expect(suggestion.status).toBe('proposed')
      expect(suggestion.operations).toHaveLength(2)

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${job.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: { expectedDraftRowVersion: prepared.saved.rowVersion }
      })
      expect(accepted.statusCode).toBe(200)
      const acceptedBody = accepted.json<{
        suggestion: { status: string; acceptedDraftId: string }
        draft: { rowVersion: number; state: { blocks: Array<{ id: string; locked: boolean; text: string }> } }
      }>()
      expect(acceptedBody.suggestion.status).toBe('accepted')
      expect(acceptedBody.suggestion.acceptedDraftId).toBe(prepared.draft.id)
      expect(acceptedBody.draft.state.blocks.some((block) => block.id.startsWith('ai.suggestion.mock'))).toBe(
        true
      )
      const hair = acceptedBody.draft.state.blocks.find((block) => block.id === 'brief.appearance.hair')
      expect(hair?.locked).toBe(true)
      expect(hair?.text).toContain('银灰色短发')
      expect(JSON.stringify(acceptedBody.draft.state.blocks)).not.toContain('谨慎')
      const styled = acceptedBody.draft.state.blocks.find((block) => block.id === 'style.rendering') as
        | { weight?: number }
        | undefined
      expect(styled?.weight).toBeGreaterThan(1)
    } finally {
      await ctx.close()
    }
  })

  it('refreshes the full prompt when an accepted suggestion rewrites block text', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-full-prompt'
      )
      expect(created.statusCode).toBe(202)
      const jobId = created.json<{ runId: string }>().runId
      await ctx.services.jobs.tick()
      const job = await suggestionFromJob(ctx, jobId)
      expect(job.status).toBe('succeeded')
      setSuggestionOperations(ctx, job.result.suggestionId, [
        {
          op: 'replace',
          blockId: 'background.simple',
          before: '淡蓝色渐变背景',
          after: '纯白背景'
        }
      ])

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${job.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: { expectedDraftRowVersion: prepared.saved.rowVersion }
      })
      expect(accepted.statusCode).toBe(200)
      const body = accepted.json<{ draft: { state: { fullPrompt: string } } }>()
      expect(body.draft.state.fullPrompt).toContain('纯白背景')
      expect(body.draft.state.fullPrompt).not.toContain('淡蓝色渐变背景')
    } finally {
      await ctx.close()
    }
  })

  it('creates a fresh draft when accepting a suggestion based on an immutable version', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const commit = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/art-projects/${prepared.project.id}/prompt-drafts/${prepared.draft.id}/commit`,
        headers: {
          ...ctx.auth,
          'if-match': `"${prepared.saved.rowVersion}"`,
          'idempotency-key': 'commit-suggest-0001'
        },
        payload: {}
      })
      expect(commit.statusCode).toBe(201)
      const version = commit.json<{ version: { id: string } }>().version
      const connection = await createMockChat(ctx)
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/agent-runs',
        headers: { ...ctx.auth, 'idempotency-key': 'suggest-key-0002' },
        payload: {
          definitionId: 'artwork.prompt.suggestion',
          definitionVersion: '1.0.0',
          scope: { kind: 'artProject', id: prepared.project.id },
          context: {
            operation: 'prompt.suggestion',
            base: { kind: 'version', versionId: version.id },
            intent: '让构图更居中',
            mockProtocol: true
          },
          provider: { connectionId: connection.id, modelId: 'mock-chat' },
          idempotencyKey: 'suggest-key-0002'
        }
      })
      expect(created.statusCode).toBe(202)
      await ctx.services.jobs.tick()
      const completed = await suggestionFromJob(ctx, created.json<{ runId: string }>().runId)
      expect(completed.status).toBe('succeeded')

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: { expectedDraftRowVersion: null }
      })
      expect(accepted.statusCode).toBe(200)
      const workspace = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/art-projects/${prepared.project.id}/prompt`,
        headers: ctx.auth
      })
      const activeDraft = workspace.json<{
        activeDraft: { state: { blocks: Array<{ id: string }> } } | null
      }>().activeDraft
      expect(activeDraft?.state.blocks.some((block) => block.id.startsWith('ai.suggestion.mock'))).toBe(true)
    } finally {
      await ctx.close()
    }
  })

  it('marks a suggestion stale when its base draft changed before accept', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-0003'
      )
      const jobId = created.json<{ runId: string }>().runId
      await ctx.services.jobs.tick()
      const completed = await suggestionFromJob(ctx, jobId)
      expect(completed.status).toBe('succeeded')

      // Re-saving identical content would keep the hash and surface ROW_VERSION_CONFLICT instead;
      // editing an unlocked block proves the base hash guard runs before the row-version guard.
      const changedInput = specWithAsset(prepared.assetId) as {
        blocks: Array<{ id: string; text: string }>
      }
      changedInput.blocks.find((block) => block.id === 'style.rendering')!.text = '清爽的厚涂插画，柔和光晕'
      const changed = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/art-projects/${prepared.project.id}/prompt-drafts/${prepared.draft.id}`,
        headers: { ...ctx.auth, 'if-match': `"${prepared.saved.rowVersion}"` },
        payload: { state: changedInput }
      })
      expect(changed.statusCode).toBe(200)

      const accept = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: { expectedDraftRowVersion: prepared.saved.rowVersion }
      })
      expect(accept.statusCode).toBe(409)
      expect(accept.json()).toMatchObject({ error: { code: 'PROMPT_BASE_STALE' } })
      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}`,
        headers: ctx.auth
      })
      expect(detail.json()).toMatchObject({ status: 'stale' })
    } finally {
      await ctx.close()
    }
  })

  it('rejects a proposal once and refuses to accept it afterwards', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-0004'
      )
      const jobId = created.json<{ runId: string }>().runId
      await ctx.services.jobs.tick()
      const completed = await suggestionFromJob(ctx, jobId)
      expect(completed.status).toBe('succeeded')

      const rejected = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/reject`,
        headers: ctx.auth,
        payload: {}
      })
      expect(rejected.statusCode).toBe(200)
      expect(rejected.json()).toMatchObject({ status: 'rejected' })

      const accept = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: { expectedDraftRowVersion: prepared.saved.rowVersion }
      })
      expect(accept.statusCode).toBe(409)
      expect(accept.json()).toMatchObject({ error: { code: 'PROMPT_SUGGESTION_RESOLVED' } })
    } finally {
      await ctx.close()
    }
  })

  it('accepts only the selected suggestion operation', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-partial-0001'
      )
      await ctx.services.jobs.tick()
      const completed = await suggestionFromJob(ctx, created.json<{ runId: string }>().runId)
      expect(completed.status).toBe('succeeded')
      const operations = await suggestionOperations(ctx, completed.result.suggestionId)
      const setWeightIndex = operations.findIndex((operation) => operation.op === 'setWeight')
      expect(setWeightIndex).toBeGreaterThanOrEqual(0)

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: {
          expectedDraftRowVersion: prepared.saved.rowVersion,
          operationIndexes: [setWeightIndex]
        }
      })
      expect(accepted.statusCode).toBe(200)
      const body = accepted.json<{
        draft: { state: { blocks: Array<{ id: string; weight: number }> } }
      }>()
      expect(body.draft.state.blocks.some((block) => block.id.startsWith('ai.suggestion.mock'))).toBe(false)
      const style = body.draft.state.blocks.find((block) => block.id === 'style.rendering')
      expect(style?.weight).toBeGreaterThan(1)
    } finally {
      await ctx.close()
    }
  })

  it('rejects out-of-range suggestion operation indexes', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-partial-0002'
      )
      await ctx.services.jobs.tick()
      const completed = await suggestionFromJob(ctx, created.json<{ runId: string }>().runId)
      expect(completed.status).toBe('succeeded')

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: { expectedDraftRowVersion: prepared.saved.rowVersion, operationIndexes: [99] }
      })
      expect(accepted.statusCode).toBe(400)
    } finally {
      await ctx.close()
    }
  })

  it('applies reversed operation indexes in suggestion order', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-partial-0003'
      )
      await ctx.services.jobs.tick()
      const completed = await suggestionFromJob(ctx, created.json<{ runId: string }>().runId)
      expect(completed.status).toBe('succeeded')
      const operations = dependentSuggestionOperations()
      setSuggestionOperations(ctx, completed.result.suggestionId, operations)
      const addIndex = operations.findIndex((operation) => operation.op === 'add')
      const setWeightIndex = operations.findIndex((operation) => operation.op === 'setWeight')
      expect(addIndex).toBeGreaterThanOrEqual(0)
      expect(setWeightIndex).toBeGreaterThanOrEqual(0)

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: {
          expectedDraftRowVersion: prepared.saved.rowVersion,
          operationIndexes: [setWeightIndex, addIndex]
        }
      })
      expect(accepted.statusCode).toBe(200)
      const body = accepted.json<{
        suggestion: { status: string }
        draft: { state: { blocks: Array<{ id: string; weight: number }> } }
      }>()
      expect(body.suggestion.status).toBe('accepted')
      const added = body.draft.state.blocks.find((block) => block.id === 'ai.suggestion.mock.dependent')
      expect(added?.weight).toBe(1.2)
    } finally {
      await ctx.close()
    }
  })

  it('rejects a selected subset that depends on an unselected operation without going stale', async () => {
    const ctx = await createTestApp()
    try {
      const prepared = await prepareDraft(ctx)
      const connection = await createMockChat(ctx)
      const created = await enqueueDraftSuggestion(
        ctx,
        prepared.project.id,
        prepared.draft.id,
        connection.id,
        'suggest-key-partial-0004'
      )
      await ctx.services.jobs.tick()
      const completed = await suggestionFromJob(ctx, created.json<{ runId: string }>().runId)
      expect(completed.status).toBe('succeeded')
      const operations = dependentSuggestionOperations()
      setSuggestionOperations(ctx, completed.result.suggestionId, operations)
      const setWeightIndex = operations.findIndex((operation) => operation.op === 'setWeight')
      expect(setWeightIndex).toBeGreaterThanOrEqual(0)

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}/accept`,
        headers: ctx.auth,
        payload: {
          expectedDraftRowVersion: prepared.saved.rowVersion,
          operationIndexes: [setWeightIndex]
        }
      })
      expect(accepted.statusCode).toBe(400)
      expect(accepted.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const detail = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/prompt-suggestions/${completed.result.suggestionId}`,
        headers: ctx.auth
      })
      expect(detail.json()).toMatchObject({ status: 'proposed' })

      const workspace = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/art-projects/${prepared.project.id}/prompt`,
        headers: ctx.auth
      })
      const activeDraft = workspace.json<{
        activeDraft: {
          rowVersion: number
          state: { blocks: Array<{ id: string }> }
        } | null
      }>().activeDraft
      expect(activeDraft?.rowVersion).toBe(prepared.saved.rowVersion)
      expect(activeDraft?.state.blocks.some((block) => block.id.startsWith('ai.suggestion.mock'))).toBe(false)
    } finally {
      await ctx.close()
    }
  })
})
