import { afterEach, describe, expect, it } from 'vitest'
import { newId } from '@agent2live/contracts'
import { live2dBoardPromptHash } from '../../../src/domains/live2d/preparation/board-prompt'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp()
  cleanups.push(() => ctx.close())
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function visionConnection(ctx: TestApp): { connectionId: string; modelId: string } {
  const connection = ctx.services.providerConnections.create(
    {
      label: 'Vision chat',
      kind: 'chat',
      adapter: 'mock',
      enabled: true,
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 4, maxPromptChars: 20_000, supportsVision: true }
      }
    },
    { requestId: newId('request'), traceId: newId('trace') }
  )
  return { connectionId: connection.id, modelId: 'mock-chat' }
}

describe('Live2D character board preparation routes', () => {
  it('starts a prompt proposal with idempotency and returns 202', async () => {
    const { ctx, seed } = await fixture()
    const model = visionConnection(ctx)
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${seed.documentIds.preparation}/preparation/prompt-proposals`,
      headers: { ...ctx.auth, 'idempotency-key': 'prompt-route-1' },
      payload: { feedback: '全身正面', model }
    })

    expect(response.statusCode).toBe(202)
    expect(response.json()).toEqual({
      agentRunId: expect.any(String),
      sessionId: expect.any(String)
    })
  })

  it('starts a prompt proposal without feedback', async () => {
    const { ctx, seed } = await fixture()
    visionConnection(ctx)
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${seed.documentIds.preparation}/preparation/prompt-proposals`,
      headers: { ...ctx.auth, 'idempotency-key': 'prompt-route-empty' },
      payload: { feedback: '' }
    })

    expect(response.statusCode).toBe(202)
    const started = response.json()
    expect(started).toEqual({
      agentRunId: expect.any(String),
      sessionId: expect.any(String)
    })
    const session = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/agent-sessions/${started.sessionId}`,
      headers: ctx.auth
    })
    expect(session.statusCode).toBe(200)
    expect(session.json()).toMatchObject({
      entrypoint: 'live2d.prepare',
      scope: { kind: 'live2dDocument', id: seed.documentIds.preparation },
      title: '角色板提示词'
    })
  })

  it('reuses the chat session for follow-up prompt feedback', async () => {
    const { ctx, seed } = await fixture()
    visionConnection(ctx)
    const first = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${seed.documentIds.preparation}/preparation/prompt-proposals`,
      headers: { ...ctx.auth, 'idempotency-key': 'prompt-route-session-1' },
      payload: { feedback: '全身正面' }
    })
    const firstBody = first.json()
    const second = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${seed.documentIds.preparation}/preparation/prompt-proposals`,
      headers: { ...ctx.auth, 'idempotency-key': 'prompt-route-session-2' },
      payload: { feedback: '头发再长一点', sessionId: firstBody.sessionId }
    })

    expect(second.statusCode).toBe(202)
    expect(second.json()).toEqual({
      agentRunId: expect.any(String),
      sessionId: firstBody.sessionId
    })
    const session = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/agent-sessions/${firstBody.sessionId}`,
      headers: ctx.auth
    })
    expect(session.json()).toMatchObject({ entrypoint: 'live2d.prepare', title: '全身正面' })
  })

  it('replaces the full board prompt with If-Match', async () => {
    const { ctx, seed } = await fixture()
    const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    const response = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/live2d-documents/${document.id}/preparation/board-prompt`,
      headers: { ...ctx.auth, 'if-match': String(document.rowVersion) },
      payload: { prompt: '手工替换后的完整提示词' }
    })

    expect(response.statusCode).toBe(200)
    expect(response.headers.etag).toBeDefined()
    expect(response.json()).toMatchObject({
      state: { boardPrompt: '手工替换后的完整提示词' }
    })
  })

  it('starts one board generation from the current prompt hash', async () => {
    const { ctx, seed } = await fixture()
    const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    const promptHash = live2dBoardPromptHash('当前完整提示词')
    ctx.services.live2dDocuments.patch(
      document.id,
      {
        state: {
          ...document.state,
          boardPrompt: '当前完整提示词',
          boardPromptHash: promptHash
        }
      },
      document.rowVersion,
      { requestId: newId('request'), traceId: newId('trace') }
    )
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${document.id}/preparation/board-generations`,
      headers: { ...ctx.auth, 'idempotency-key': 'board-route-1' },
      payload: { boardPromptHash: promptHash }
    })

    expect(response.statusCode).toBe(202)
    expect(response.json()).toEqual({ agentRunId: expect.any(String) })
  })

  it('uploads a local source artwork under the preparation document', async () => {
    const { ctx, seed } = await fixture()
    const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    const boundary = 'preparation-source-boundary'
    const file = await png(256, 384, { r: 40, g: 80, b: 120 })
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="source.png"\r\nContent-Type: image/png\r\n\r\n`
      ),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ])
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${document.id}/preparation/source-uploads`,
      headers: {
        ...ctx.auth,
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'if-match': String(document.rowVersion),
        'idempotency-key': 'source-route-1'
      },
      payload
    })

    expect(response.statusCode).toBe(200)
    const body = response.json() as { assetId: string; document: { state: Record<string, unknown> } }
    expect(body.assetId).toMatch(/^ast_/)
    expect(body.document.state.source).toMatchObject({
      kind: 'uploaded_asset',
      assetId: body.assetId
    })
  })
})
