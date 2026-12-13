import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema } from '@agent2live/contracts'
import type { RequestIds } from '../../../platform/services/request-ids'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'
import { modelPackageBytes } from '../../../../tests/helpers/live2d-model-fixture'
import { seedLive2DM0, type Live2DM0Seed } from '../../../../tests/helpers/seed-live2d-m0'
import { PetLaunchService } from '../launches'

const IDS: RequestIds = { requestId: 'pet-launch-test', traceId: 'pet-launch-test' }

interface LaunchFixture {
  ctx: TestApp
  seed: Live2DM0Seed
  artifactHash: string
  buildId: string
  launches: PetLaunchService
}

async function launchFixture(): Promise<LaunchFixture> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  ctx.services.briefs.create(
    seed.characterId,
    {
      content: characterBriefContentSchema.parse({
        schemaVersion: 'character-brief/1',
        identity: { fullName: '紫苑' },
        personality: { speechStyle: '平静、简短' }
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
    'pet-launch-model-import',
    IDS
  )
  const build = ctx.services.live2dBuilds.get(imported.buildId)
  ctx.services.live2dBuilds.markHandoffReady(seed.live2dProjectVersionId, build.id, build.rowVersion, IDS)
  const artifact = ctx.db
    .prepare('select content_digest from model_artifacts where id = ?')
    .get(imported.artifactId) as { content_digest: string }
  const launches = new PetLaunchService({
    db: ctx.db,
    clock: ctx.clock,
    events: ctx.eventStore,
    audit: ctx.services.audit,
    pets: ctx.services.pets,
    previews: ctx.services.live2dModelPreviews
  })
  return {
    ctx,
    seed,
    artifactHash: artifact.content_digest,
    buildId: imported.buildId,
    launches
  }
}

function countEvents(ctx: TestApp, type: string, petId: string): number {
  const row = ctx.db
    .prepare(
      `select count(*) as count from event_log
       where type = ? and scope_kind = 'pet' and scope_id = ?`
    )
    .get(type, petId) as { count: number }
  return row.count
}

describe('PetLaunchService', () => {
  it('does not disable the current pet until the replacement commits', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const current = ctx.services.pets.createFromBuild(
        { characterId: seed.characterId, buildId, name: '紫苑' },
        IDS
      )
      const next = ctx.services.pets.createFromBuild(
        { characterId: seed.characterId, buildId, name: '白芷' },
        IDS
      )
      const initial = launches.start(current.id, IDS)
      launches.commit(initial.launchId, { artifactHash, idleReady: true }, IDS)
      expect(ctx.services.pets.get(current.id).enabled).toBe(true)

      const launch = launches.start(next.id, IDS)
      expect(ctx.services.pets.get(current.id).enabled).toBe(true)
      expect(ctx.services.pets.get(next.id).enabled).toBe(false)

      launches.commit(launch.launchId, { artifactHash, idleReady: true }, IDS)
      expect(ctx.services.pets.get(current.id).enabled).toBe(false)
      expect(ctx.services.pets.get(next.id).enabled).toBe(true)
      expect(ctx.services.pets.get(next.id).lastStartedAt).toBe(ctx.clock.now())
      expect(countEvents(ctx, 'pet.launched', next.id)).toBe(1)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('returns runtime details for a pending launch', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromBuild({ characterId: seed.characterId, buildId }, IDS)
      const started = launches.start(pet.id, IDS)
      const runtime = await launches.get(started.launchId)
      expect(runtime).toMatchObject({
        petId: pet.id,
        artifactId: pet.activeModelId,
        artifactHash: fixture.artifactHash,
        window: pet.window,
        modelError: null
      })
      expect(runtime.modelUrl).toMatch(/^agent2live-model:\/\//)
      expect(runtime.motionMap).toEqual({})
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService proof and expiry', () => {
  it('rejects mismatched artifact proof without enabling the pet', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromBuild({ characterId: seed.characterId, buildId }, IDS)
      const started = launches.start(pet.id, IDS)
      expect(() =>
        launches.commit(started.launchId, { artifactHash: '0'.repeat(64), idleReady: true }, IDS)
      ).toThrow('PET_LAUNCH_CONFLICT')
      expect(ctx.services.pets.get(pet.id).enabled).toBe(false)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('expires a pending launch and requires a new request', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromBuild({ characterId: seed.characterId, buildId }, IDS)
      const started = launches.start(pet.id, IDS)
      ctx.clock.advance(30_001)
      expect(() => launches.commit(started.launchId, { artifactHash, idleReady: true }, IDS)).toThrow(
        'PET_LAUNCH_EXPIRED'
      )
      expect(ctx.services.pets.get(pet.id).enabled).toBe(false)
      expect(
        (
          ctx.db.prepare('select status from pet_launches where id = ?').get(started.launchId) as {
            status: string
          }
        ).status
      ).toBe('expired')
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService idempotency and concurrency', () => {
  it('commits once and treats a repeated commit as idempotent', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromBuild({ characterId: seed.characterId, buildId }, IDS)
      const started = launches.start(pet.id, IDS)
      const first = launches.commit(started.launchId, { artifactHash, idleReady: true }, IDS)
      const second = launches.commit(started.launchId, { artifactHash, idleReady: true }, IDS)
      expect(second).toEqual(first)
      expect(countEvents(ctx, 'pet.launched', pet.id)).toBe(1)
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService committed launch replay', () => {
  it('returns the original commit result after another pet becomes active', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const firstPet = ctx.services.pets.createFromBuild(
        { characterId: seed.characterId, buildId, name: '紫苑' },
        IDS
      )
      const secondPet = ctx.services.pets.createFromBuild(
        { characterId: seed.characterId, buildId, name: '白芷' },
        IDS
      )
      const firstLaunch = launches.start(firstPet.id, IDS)
      const firstResult = launches.commit(firstLaunch.launchId, { artifactHash, idleReady: true }, IDS)

      const secondLaunch = launches.start(secondPet.id, IDS)
      launches.commit(secondLaunch.launchId, { artifactHash, idleReady: true }, IDS)

      const repeated = launches.commit(firstLaunch.launchId, { artifactHash, idleReady: true }, IDS)
      expect(repeated).toEqual(firstResult)
      expect(repeated.enabled).toBe(true)
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService concurrency and failures', () => {
  it('rejects the second concurrent replacement and leaves one enabled pet', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const first = ctx.services.pets.createFromBuild({ characterId: seed.characterId, buildId }, IDS)
      const second = ctx.services.pets.createFromBuild({ characterId: seed.characterId, buildId }, IDS)
      const firstLaunch = launches.start(first.id, IDS)
      const secondLaunch = launches.start(second.id, IDS)
      const results = await Promise.allSettled([
        Promise.resolve().then(() =>
          launches.commit(firstLaunch.launchId, { artifactHash, idleReady: true }, IDS)
        ),
        Promise.resolve().then(() =>
          launches.commit(secondLaunch.launchId, { artifactHash, idleReady: true }, IDS)
        )
      ])
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(
        (
          ctx.db.prepare('select count(*) as count from pets where enabled = 1').get() as {
            count: number
          }
        ).count
      ).toBe(1)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('records failure without changing enabled state and is idempotent', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromBuild({ characterId: seed.characterId, buildId }, IDS)
      const started = launches.start(pet.id, IDS)
      const first = launches.fail(started.launchId, 'LIVE2D_CORE_MISSING', IDS)
      const second = launches.fail(started.launchId, 'LIVE2D_CORE_MISSING', IDS)
      expect(second).toEqual(first)
      expect(ctx.services.pets.get(pet.id).enabled).toBe(false)
      expect(countEvents(ctx, 'pet.launch.failed', pet.id)).toBe(1)
    } finally {
      await fixture.ctx.close()
    }
  })
})
