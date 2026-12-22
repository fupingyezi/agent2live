import { describe, expect, it, vi } from 'vitest'
import { characterBriefContentSchema } from '@agent2live/contracts'
import type { RequestIds } from '../../../platform/services/request-ids'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'
import { modelPackageBytes } from '../../../../tests/helpers/live2d-model-fixture'
import { seedLive2DM0 } from '../../../../tests/helpers/seed-live2d-m0'
import type { PetDto } from '@agent2live/contracts'

const IDS: RequestIds = { requestId: 'pet-memory-test', traceId: 'pet-memory-test' }

interface Fixture {
  ctx: TestApp
  pet: PetDto
}

async function petFixture(): Promise<Fixture> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  ctx.services.briefs.create(
    seed.characterId,
    {
      content: characterBriefContentSchema.parse({
        schemaVersion: 'character-brief/1',
        identity: { fullName: '紫苑' },
        personality: { speechStyle: '冷静、简短' }
      }),
      sourceKind: 'user'
    },
    IDS
  )
  ctx.db
    .prepare(`update live2d_project_versions set stage = 'rig' where id = ?`)
    .run(seed.live2dProjectVersionId)
  const imported = await ctx.services.live2dModelImports.importZip(
    seed.live2dProjectVersionId,
    modelPackageBytes(),
    'pet-memory-fixture',
    IDS
  )
  const build = ctx.services.live2dBuilds.get(imported.buildId)
  ctx.services.live2dBuilds.markHandoffReady(seed.live2dProjectVersionId, build.id, build.rowVersion, IDS)
  const pet = ctx.services.pets.createFromModel(
    { characterId: seed.characterId, modelId: seed.live2dProjectVersionId, name: '紫苑' },
    IDS
  )
  return { ctx, pet }
}

function request(
  ctx: TestApp,
  path: string,
  init: { method?: 'GET' | 'PATCH' | 'DELETE'; headers?: Record<string, string>; body?: string } = {}
) {
  return ctx.app.inject({
    method: init.method ?? 'GET',
    url: path,
    headers: { ...ctx.auth, ...(init.headers ?? {}) },
    ...(init.body === undefined ? {} : { payload: init.body })
  })
}

describe('PetMemoryService', () => {
  it('deduplicates candidates, patches with If-Match, and tombstones on delete', async () => {
    const fixture = await petFixture()
    try {
      const { ctx, pet } = fixture
      const input = {
        kind: 'preference' as const,
        content: 'user likes deepseek',
        sourceKind: 'chat' as const,
        sourceRef: 'msg_01',
        importance: 3
      }
      const first = ctx.services.petMemories.createCandidate(pet.id, input, IDS)
      const duplicate = ctx.services.petMemories.createCandidate(pet.id, input, IDS)
      expect(duplicate.id).toBe(first.id)
      expect(duplicate.status).toBe('pending')

      const active = ctx.services.petMemories.patch(
        first.id,
        { status: 'active', importance: 4 },
        first.rowVersion,
        IDS
      )
      expect(active.rowVersion).toBe(first.rowVersion + 1)
      expect(active.status).toBe('active')

      const spaceId = ctx.services.petMemories.ensureSpace(pet.id)
      expect(ctx.services.petMemories.search(spaceId, 'deepseek', { fixed: 2, total: 4 })).toEqual([
        expect.objectContaining({ itemId: first.id, content: input.content })
      ])

      const deleted = ctx.services.petMemories.remove(first.id, active.rowVersion, IDS)
      expect(deleted.status).toBe('deleted')
      expect(deleted.tombstonedAt).not.toBeNull()
      expect(ctx.services.petMemories.list(pet.id, { limit: 50 }).items).toEqual([])
      expect(ctx.services.petMemories.list(pet.id, { status: 'deleted', limit: 50 }).items).toHaveLength(1)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('serves memory routes through Fastify with If-Match protection', async () => {
    const fixture = await petFixture()
    try {
      const { ctx, pet } = fixture
      const memory = ctx.services.petMemories.createCandidate(
        pet.id,
        {
          kind: 'fact',
          content: 'stable fact',
          sourceKind: 'user',
          importance: 3
        },
        IDS
      )
      const listResponse = await request(ctx, `/api/v1/pets/${pet.id}/memories?limit=20`)
      expect(listResponse.statusCode).toBe(200)
      const listBody = listResponse.json() as { items: Array<{ id: string }> }
      expect(listBody.items.map((item) => item.id)).toContain(memory.id)

      const patchResponse = await request(ctx, `/api/v1/pet-memories/${memory.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'if-match': String(memory.rowVersion) },
        body: JSON.stringify({ status: 'active' })
      })
      expect(patchResponse.statusCode).toBe(200)

      const conflict = await request(ctx, `/api/v1/pet-memories/${memory.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'if-match': String(memory.rowVersion) },
        body: JSON.stringify({ importance: 5 })
      })
      expect(conflict.statusCode).toBe(409)

      const deleteResponse = await request(ctx, `/api/v1/pet-memories/${memory.id}`, {
        method: 'DELETE',
        headers: { 'if-match': String(memory.rowVersion + 1) }
      })
      expect(deleteResponse.statusCode).toBe(204)
    } finally {
      await fixture.ctx.close()
    }
  })
})

const preference = {
  kind: 'preference',
  content: '用户偏好低饱和色',
  sourceKind: 'chat',
  sourceRef: 'msg_palette',
  importance: 4
} as const

describe('pet memory isolation and reviewed updates', () => {
  it('separates identical turns from different pets and rejects foreign targets', async () => {
    const { ctx, pet } = await petFixture()
    try {
      const memories = ctx.services.petMemories
      const { model_id: modelId } = ctx.db.prepare('select model_id from pets where id = ?').get(pet.id) as {
        model_id: string
      }
      const other = ctx.services.pets.createFromModel(
        { characterId: pet.characterId, modelId, name: '桃子' },
        IDS
      )
      const first = memories.createCandidate(pet.id, preference, IDS)
      const second = memories.createCandidate(other.id, preference, IDS)
      expect(first.spaceId).not.toBe(second.spaceId)
      memories.patch(first.id, { status: 'active' }, first.rowVersion, IDS)
      expect(memories.getActive(second.spaceId, first.id)).toBeNull()
      expect(() =>
        memories.createCandidate(other.id, { ...preference, content: '暖色系', supersedesId: first.id }, IDS)
      ).toThrow('RESOURCE_NOT_FOUND')
    } finally {
      await ctx.close()
    }
  })

  it('keeps pending, expired, deleted and wrong-kind rows out of recall', async () => {
    const { ctx, pet } = await petFixture()
    try {
      const memories = ctx.services.petMemories
      const draft = memories.createCandidate(pet.id, preference, IDS)
      const recall = () => memories.search(draft.spaceId, preference.content, { fixed: 2, total: 6 })
      expect(recall()).toEqual([])
      const active = memories.patch(draft.id, { status: 'active' }, draft.rowVersion, IDS)
      expect(memories.search(draft.spaceId, '低饱和', { fixed: 0, total: 6 }, ['preference'])).toMatchObject([
        { itemId: active.id }
      ])
      expect(memories.search(draft.spaceId, preference.content, { fixed: 0, total: 6 }, ['fact'])).toEqual([])
      ctx.db.prepare('update memory_items set expires_at = ? where id = ?').run(ctx.clock.now(), active.id)
      expect(recall()).toEqual([])
      expect(memories.getActive(active.spaceId, active.id)).toBeNull()
      ctx.db.prepare('update memory_items set expires_at = null where id = ?').run(active.id)
      memories.remove(active.id, active.rowVersion, IDS)
      expect(recall()).toEqual([])
      expect(memories.getActive(active.spaceId, active.id)).toBeNull()
    } finally {
      await ctx.close()
    }
  })
})

describe('memory revisions', () => {
  it('preserves rejected originals and commits only one competing correction, even across pages', async () => {
    const { ctx, pet } = await petFixture()
    try {
      const memories = ctx.services.petMemories
      const draft = memories.createCandidate(pet.id, preference, IDS)
      const old = memories.patch(draft.id, { status: 'active' }, draft.rowVersion, IDS)
      const propose = (content: string) =>
        memories.createCandidate(pet.id, { ...preference, content, supersedesId: old.id }, IDS)
      const rejected = propose('冷色系')
      memories.remove(rejected.id, rejected.rowVersion, IDS)
      expect(memories.getActive(old.spaceId, old.id)).toMatchObject({ content: preference.content })
      const a = propose('暖色系')
      const b = propose('柔和色系')
      expect(memories.list(pet.id, { status: 'pending', limit: 1 }).items[0]).toMatchObject({
        supersedesId: old.id,
        previousContent: old.content
      })
      expect(memories.createCandidate(pet.id, { ...preference, content: a.content }, IDS).id).toBe(a.id)
      memories.patch(a.id, { status: 'active' }, a.rowVersion, IDS)
      const conflict = await request(ctx, `/api/v1/pet-memories/${b.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'if-match': String(b.rowVersion) },
        body: JSON.stringify({ status: 'active' })
      })
      expect(conflict.statusCode).toBe(409)
      expect(memories.list(pet.id, { status: 'active', limit: 10 }).items).toMatchObject([{ id: a.id }])
      expect(memories.list(pet.id, { status: 'superseded', limit: 10 }).items).toMatchObject([
        { id: old.id, rowVersion: old.rowVersion + 1 }
      ])
      expect(memories.list(pet.id, { status: 'pending', limit: 10 }).items).toMatchObject([
        { id: b.id, previousContent: null }
      ])
    } finally {
      await ctx.close()
    }
  })

  it('rejects corrections after the original was edited and drops stale terms from the index', async () => {
    const { ctx, pet } = await petFixture()
    try {
      const memories = ctx.services.petMemories
      const draft = memories.createCandidate(pet.id, preference, IDS)
      const old = memories.patch(draft.id, { status: 'active' }, draft.rowVersion, IDS)
      const proposal = memories.createCandidate(
        pet.id,
        { ...preference, content: '暖色系', supersedesId: old.id },
        IDS
      )
      memories.patch(old.id, { content: '蓝色' }, old.rowVersion, IDS)
      expect(memories.search(draft.spaceId, preference.content, { fixed: 0, total: 6 })).toEqual([])
      expect(() => memories.patch(proposal.id, { status: 'active' }, proposal.rowVersion, IDS)).toThrow(
        'ROW_VERSION_CONFLICT'
      )
    } finally {
      await ctx.close()
    }
  })
})

async function mockProvider(ctx: TestApp) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': 'pet-memory-provider' },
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
}

it('runs all three tools in direct chat, deduplicates extraction and forgets deleted memories in a fresh session', async () => {
  const { ctx, pet } = await petFixture()
  try {
    const { petLaunches, petMemories, agent, providerRegistry, petChat } = ctx.services
    const { launchId } = petLaunches.start(pet.id, IDS)
    const { artifactHash } = await petLaunches.get(launchId)
    petLaunches.commit(launchId, { artifactHash, idleReady: true }, IDS)
    const draft = petMemories.createCandidate(pet.id, preference, IDS)
    const old = petMemories.patch(draft.id, { status: 'active' }, draft.rowVersion, IDS)
    const provider = await mockProvider(ctx)
    const calls = [
      ['memory.search', { query: '低饱和', kinds: ['preference'] }],
      ['memory.get', { memoryId: old.id }],
      ['memory.propose_update', { content: '暖色系', supersedesId: old.id }]
    ] as const
    const turns: import('@agent2live/providers').ChatRequest[] = []
    vi.spyOn(providerRegistry, 'chat').mockResolvedValue({
      kind: 'chat',
      async generate(input) {
        turns.push(input)
        const base = { model: 'mock-chat', providerRequestId: null, usage: null }
        return turns.length === 1
          ? {
              ...base,
              text: '',
              toolCalls: calls.map(([name, args], i) => ({
                id: 'call_' + i,
                name,
                argumentsJson: JSON.stringify(args)
              }))
            }
          : { ...base, text: JSON.stringify({ kind: 'message', text: '请确认。' }) }
      }
    })
    const model = { connectionId: provider.json<{ id: string }>().id, modelId: 'mock-chat' }
    const chat = await petChat.start(pet.id, { message: '换成暖色系', provider: model }, IDS)
    const run = await agent.harness.awaitTerminal(chat.runId)
    expect(run.status, run.errorCode ?? undefined).toBe('completed')
    const results = turns[1]?.messages
      .filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(m.content as string))
    expect(results).toMatchObject([
      { ok: true, output: { items: [{ memoryId: old.id, content: old.content }] } },
      { ok: true, output: { memoryId: old.id, content: old.content } },
      { ok: true, output: { status: 'pending' } }
    ])
    const session = await agent.harness.getSession(chat.sessionId)
    const sourceRef = session!.messages.find(
      (m) => m.runId === chat.runId && m.role === 'user' && m.source === 'input'
    )!.id
    const candidate = petMemories.createCandidate(
      pet.id,
      { ...preference, content: '暖色系', sourceRef },
      IDS
    )
    expect(candidate).toMatchObject({ supersedesId: old.id, status: 'pending' })
    expect(petMemories.list(pet.id, { limit: 10, status: 'pending' }).items).toHaveLength(1)
    petMemories.remove(old.id, old.rowVersion, IDS)
    const fresh = await agent.harness.createSession(
      { entrypoint: 'pet.chat', scope: { kind: 'pet', id: pet.id } },
      'memory-fresh'
    )
    const next = await petChat.start(
      pet.id,
      { sessionId: fresh.session.id, message: '我喜欢什么颜色', provider: model },
      { ...IDS, requestId: 'fresh-turn' }
    )
    const nextRun = await agent.harness.awaitTerminal(next.runId)
    expect(nextRun.context).toMatchObject({ retrievedMemories: [] })
    expect(JSON.stringify(turns.at(-1)?.messages)).not.toContain(old.content)
  } finally {
    await ctx.close()
  }
})
