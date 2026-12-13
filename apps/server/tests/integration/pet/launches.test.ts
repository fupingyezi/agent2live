import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema } from '@agent2live/contracts'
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
  const pet = ctx.services.pets.createFromBuild(
    { characterId: seed.characterId, buildId: imported.buildId },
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
      expect(committed.headers.etag).toBe('"3"')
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
