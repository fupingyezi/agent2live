import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema } from '@agent2live/contracts'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { modelPackageBytes } from '../../helpers/live2d-model-fixture'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'pet-api-test', traceId: 'pet-api-test' }

async function readyFixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed; buildId: string }> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  const buildId = await seedReadyBuild(ctx, seed)
  return { ctx, seed, buildId }
}

async function seedReadyBuild(ctx: TestApp, seed: Live2DM0Seed): Promise<string> {
  ctx.services.briefs.create(
    seed.characterId,
    {
      content: {
        ...characterBriefContentSchema.parse({
          schemaVersion: 'character-brief/1',
          identity: { fullName: '紫苑' },
          personality: { speechStyle: '冷静、简短' }
        })
      },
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
    'pet-api-model-import',
    IDS
  )
  const build = ctx.services.live2dBuilds.get(imported.buildId)
  ctx.services.live2dBuilds.markHandoffReady(seed.live2dProjectVersionId, build.id, build.rowVersion, IDS)
  return imported.buildId
}

async function request(
  ctx: TestApp,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  options: { payload?: object; headers?: Record<string, string> } = {}
) {
  return await ctx.app.inject({
    method,
    url,
    headers: { ...ctx.auth, ...options.headers },
    ...(options.payload === undefined ? {} : { payload: options.payload })
  })
}

describe('pet API lifecycle', () => {
  it('creates, lists, and returns eligible models', async () => {
    const { ctx, seed, buildId } = await readyFixture()
    try {
      const created = await request(ctx, 'POST', '/api/v1/pets', {
        headers: { 'idempotency-key': 'pet-api-create-live2d' },
        payload: { source: 'live2d', characterId: seed.characterId, buildId, name: '紫苑' }
      })
      expect(created.statusCode).toBe(201)
      expect(created.headers.etag).toBe('"2"')
      expect(created.headers.location).toMatch(/^\/api\/v1\/pets\/pet_/)
      const pet = created.json<{ id: string; rowVersion: number; name: string }>()
      const listed = await request(ctx, 'GET', '/api/v1/pets')
      expect(listed.json()).toMatchObject({ items: [{ id: pet.id, name: '紫苑' }] })
      const eligible = await request(ctx, 'GET', '/api/v1/pet-models/eligible')
      expect(eligible.json()).toMatchObject({
        items: [{ buildId, characterId: seed.characterId, available: true }]
      })

      const replay = await request(ctx, 'POST', '/api/v1/pets', {
        headers: { 'idempotency-key': 'pet-api-create-live2d' },
        payload: { source: 'live2d', characterId: seed.characterId, buildId, name: '紫苑' }
      })
      expect(replay.statusCode).toBe(201)
      expect(replay.json()).toEqual(pet)
      expect(ctx.db.prepare('select count(*) as count from pets').get() as { count: number }).toEqual({
        count: 1
      })
    } finally {
      await ctx.close()
    }
  })

  it('updates and deletes a pet with ETag CAS', async () => {
    const { ctx, seed, buildId } = await readyFixture()
    try {
      const pet = (
        await request(ctx, 'POST', '/api/v1/pets', {
          headers: { 'idempotency-key': 'pet-api-update-delete' },
          payload: { source: 'live2d', characterId: seed.characterId, buildId }
        })
      ).json<{ id: string; rowVersion: number }>()
      const patched = await request(ctx, 'PATCH', `/api/v1/pets/${pet.id}`, {
        headers: { 'if-match': `"${pet.rowVersion}"` },
        payload: {
          name: '紫苑·改',
          window: { x: 20, y: 30, displayId: 1, scale: 0.8, clickThrough: true }
        }
      })
      expect(patched.statusCode).toBe(200)
      expect(patched.json()).toMatchObject({
        name: '紫苑·改',
        rowVersion: pet.rowVersion + 1,
        window: { scale: 0.8, clickThrough: true }
      })
      const removed = await request(ctx, 'DELETE', `/api/v1/pets/${pet.id}`, {
        headers: { 'if-match': `"${pet.rowVersion + 1}"` }
      })
      expect(removed.statusCode).toBe(204)
      const missing = await request(ctx, 'GET', `/api/v1/pets/${pet.id}`)
      expect(missing.statusCode).toBe(404)
    } finally {
      await ctx.close()
    }
  })
})

describe('pet API validation', () => {
  it('rejects a model build that is not handoff ready', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      ctx.services.briefs.create(
        seed.characterId,
        {
          content: characterBriefContentSchema.parse({
            schemaVersion: 'character-brief/1',
            identity: { fullName: '未就绪' }
          }),
          sourceKind: 'user'
        },
        IDS
      )
      const imported = await ctx.services.live2dModelImports.importZip(
        seed.live2dProjectVersionId,
        modelPackageBytes(),
        'pet-api-not-ready',
        IDS
      )
      const response = await request(ctx, 'POST', '/api/v1/pets', {
        headers: { 'idempotency-key': 'pet-api-not-ready' },
        payload: {
          source: 'live2d',
          characterId: seed.characterId,
          buildId: imported.buildId
        }
      })
      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({ error: { code: 'PET_MODEL_NOT_READY' } })
    } finally {
      await ctx.close()
    }
  })
})

describe('pet API idempotency', () => {
  it('replays imported pet creation without duplicating owned records', async () => {
    const ctx = await createTestApp()
    try {
      const imported = await ctx.services.petModelImports.importZip(
        modelPackageBytes(),
        'pet-api-import-idempotent',
        IDS
      )
      const payload = { source: 'import', importId: imported.importId, name: '白芷' }
      const first = await request(ctx, 'POST', '/api/v1/pets', {
        headers: { 'idempotency-key': 'pet-api-import-create' },
        payload
      })
      const second = await request(ctx, 'POST', '/api/v1/pets', {
        headers: { 'idempotency-key': 'pet-api-import-create' },
        payload
      })

      expect(first.statusCode).toBe(201)
      expect(second.statusCode).toBe(201)
      expect(second.json()).toEqual(first.json())
      expect(ctx.db.prepare('select count(*) as count from pets').get()).toEqual({ count: 1 })
      expect(ctx.db.prepare('select count(*) as count from persona_versions').get()).toEqual({
        count: 1
      })
      expect(ctx.db.prepare('select count(*) as count from runtime_bindings').get()).toEqual({
        count: 1
      })
      expect(ctx.db.prepare('select count(*) as count from memory_spaces').get()).toEqual({
        count: 1
      })
    } finally {
      await ctx.close()
    }
  })
})
