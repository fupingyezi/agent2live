import { describe, expect, it } from 'vitest'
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
