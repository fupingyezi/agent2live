import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema, newId } from '@agent2live/contracts'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { modelPackageBytes } from '../../helpers/live2d-model-fixture'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'pet-launch-api', traceId: 'pet-launch-api' }

async function preparePet(ctx: TestApp): Promise<{
  seed: Live2DM0Seed
  petId: string
}> {
  const seed = await seedLive2DM0(ctx)
  ctx.services.briefs.create(
    seed.characterId,
    {
      content: characterBriefContentSchema.parse({
        schemaVersion: 'character-brief/1',
        identity: { fullName: '紫苑' }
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
    'pet-launch-api-import',
    IDS
  )
  const build = ctx.services.live2dBuilds.get(imported.buildId)
  ctx.services.live2dBuilds.markHandoffReady(seed.live2dProjectVersionId, build.id, build.rowVersion, IDS)
  const pet = ctx.services.pets.createFromModel(
    { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
    IDS
  )
  return { seed, petId: pet.id }
}

async function request(ctx: TestApp, method: 'GET' | 'POST', url: string, payload?: object) {
  return await ctx.app.inject({
    method,
    url,
    headers: ctx.auth,
    ...(payload === undefined ? {} : { payload })
  })
}

function eventCount(ctx: TestApp): number {
  return (ctx.db.prepare('select count(*) as count from event_log').get() as { count: number }).count
}

function launchCount(ctx: TestApp, petId: string): number {
  return (
    ctx.db.prepare('select count(*) as count from pet_launches where pet_id = ?').get(petId) as {
      count: number
    }
  ).count
}

async function enablePet(ctx: TestApp, petId: string): Promise<number> {
  const started = await request(ctx, 'POST', `/api/v1/pets/${petId}/launches`)
  const launch = started.json<{ launchId: string }>()
  const runtime = await request(ctx, 'GET', `/api/v1/pet-launches/${launch.launchId}`)
  const { artifactHash } = runtime.json<{ artifactHash: string }>()
  const committed = await request(ctx, 'POST', `/api/v1/pet-launches/${launch.launchId}/commit`, {
    artifactHash,
    idleReady: true
  })
  return committed.json<{ rowVersion: number }>().rowVersion
}

function insertUnboundPet(ctx: TestApp, characterId: string): string {
  const petId = newId('pet')
  const now = ctx.clock.now()
  ctx.db
    .prepare(
      `insert into pets
       (id, name, character_id, active_model_id, avatar_asset_id, window_config_json,
        enabled, last_started_at, created_at, updated_at, row_version)
       values (?, '未绑定', ?, null, null,
         '{"x":0,"y":0,"displayId":-1,"scale":1,"clickThrough":false}',
         0, null, ?, ?, 1)`
    )
    .run(petId, characterId, now, now)
  return petId
}

describe('pet runtime API', () => {
  it('returns disabled pet runtime without creating launch state or events', async () => {
    const ctx = await createTestApp()
    try {
      const { seed, petId } = await preparePet(ctx)
      const before = eventCount(ctx)
      const runtime = await request(ctx, 'GET', `/api/v1/pets/${petId}/runtime`)

      expect(runtime.statusCode).toBe(200)
      expect(runtime.json()).toMatchObject({ petId, modelError: null })
      expect(ctx.services.pets.get(petId).enabled).toBe(false)
      expect(launchCount(ctx, petId)).toBe(0)
      expect(eventCount(ctx)).toBe(before)

      const unboundId = insertUnboundPet(ctx, seed.characterId)
      const missingBinding = await request(ctx, 'GET', `/api/v1/pets/${unboundId}/runtime`)
      expect(missingBinding.statusCode).toBe(409)
      expect(missingBinding.json()).toMatchObject({
        error: { code: 'PET_MODEL_NOT_READY' }
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('pet launch API', () => {
  it('starts, returns runtime, commits, and exposes the enabled pet', async () => {
    const ctx = await createTestApp()
    try {
      const { petId } = await preparePet(ctx)
      const started = await request(ctx, 'POST', `/api/v1/pets/${petId}/launches`)
      expect(started.statusCode).toBe(201)
      const launch = started.json<{ launchId: string; expiresAt: string }>()
      expect(launch.expiresAt).toBe(new Date(ctx.clock.now() + 30_000).toISOString())

      const runtime = await request(ctx, 'GET', `/api/v1/pet-launches/${launch.launchId}`)
      expect(runtime.statusCode).toBe(200)
      const runtimeBody = runtime.json<{ artifactHash: string }>()
      expect(runtimeBody).toMatchObject({
        petId,
        modelError: null
      })

      const committed = await request(ctx, 'POST', `/api/v1/pet-launches/${launch.launchId}/commit`, {
        artifactHash: runtimeBody.artifactHash,
        idleReady: true
      })
      expect(committed.statusCode).toBe(200)
      expect(committed.headers.etag).toBe('"2"')
      expect(committed.json()).toMatchObject({ id: petId, enabled: true })

      const activeRuntime = await request(ctx, 'GET', '/api/v1/pets/active/runtime')
      expect(activeRuntime.statusCode).toBe(200)
      expect(activeRuntime.json()).toMatchObject({
        petId,
        artifactHash: runtimeBody.artifactHash,
        modelError: null
      })
    } finally {
      await ctx.close()
    }
  })

  it('serializes a launch conflict as application/problem+json', async () => {
    const ctx = await createTestApp()
    try {
      const { petId } = await preparePet(ctx)
      const launch = (await request(ctx, 'POST', `/api/v1/pets/${petId}/launches`)).json<{
        launchId: string
      }>()
      const conflict = await request(ctx, 'POST', `/api/v1/pet-launches/${launch.launchId}/commit`, {
        artifactHash: '0'.repeat(64),
        idleReady: true
      })
      expect(conflict.statusCode).toBe(409)
      expect(conflict.headers['content-type']).toContain('application/problem+json')
      expect(conflict.json()).toMatchObject({
        error: { code: 'PET_LAUNCH_CONFLICT' }
      })
    } finally {
      await ctx.close()
    }
  })

  it('records a failed launch without enabling the pet', async () => {
    const ctx = await createTestApp()
    try {
      const { petId } = await preparePet(ctx)
      const launch = (await request(ctx, 'POST', `/api/v1/pets/${petId}/launches`)).json<{
        launchId: string
      }>()
      const failed = await request(ctx, 'POST', `/api/v1/pet-launches/${launch.launchId}/fail`, {
        errorCode: 'LIVE2D_CORE_MISSING'
      })
      expect(failed.statusCode).toBe(200)
      expect(failed.json()).toMatchObject({
        status: 'failed',
        errorCode: 'LIVE2D_CORE_MISSING'
      })
      expect(ctx.services.pets.get(petId).enabled).toBe(false)
    } finally {
      await ctx.close()
    }
  })
})

describe('pet deactivation API', () => {
  it('deactivates the enabled pet with a matching If-Match', async () => {
    const ctx = await createTestApp()
    try {
      const { petId } = await preparePet(ctx)
      const rowVersion = await enablePet(ctx, petId)

      const deactivated = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/pets/${petId}/deactivate`,
        headers: { ...ctx.auth, 'if-match': `"${rowVersion}"` }
      })

      expect(deactivated.statusCode).toBe(200)
      expect(deactivated.headers.etag).toBe(`"${rowVersion + 1}"`)
      expect(deactivated.json()).toMatchObject({ id: petId, enabled: false })
      expect(ctx.services.pets.get(petId).enabled).toBe(false)

      const activeRuntime = await request(ctx, 'GET', '/api/v1/pets/active/runtime')
      expect(activeRuntime.statusCode).toBe(409)
      expect(activeRuntime.json()).toMatchObject({ error: { code: 'PET_MODEL_NOT_READY' } })
    } finally {
      await ctx.close()
    }
  })

  it('rejects deactivation with a stale If-Match', async () => {
    const ctx = await createTestApp()
    try {
      const { petId } = await preparePet(ctx)
      const rowVersion = await enablePet(ctx, petId)

      const conflict = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/pets/${petId}/deactivate`,
        headers: { ...ctx.auth, 'if-match': `"${rowVersion - 1}"` }
      })

      expect(conflict.statusCode).toBe(409)
      expect(conflict.json()).toMatchObject({ error: { code: 'ROW_VERSION_CONFLICT' } })
      expect(ctx.services.pets.get(petId).enabled).toBe(true)
    } finally {
      await ctx.close()
    }
  })
})
