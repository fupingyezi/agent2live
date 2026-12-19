import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema, newId } from '@agent2live/contracts'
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

async function deliverNextBuild(
  fixture: LaunchFixture,
  key = 'pet-launch-model-import-2'
): Promise<{ artifactId: string; artifactHash: string }> {
  fixture.ctx.clock.advance(50)
  const imported = await fixture.ctx.services.live2dModelImports.importZip(
    fixture.seed.live2dProjectVersionId,
    modelPackageBytes(),
    key,
    IDS
  )
  const build = fixture.ctx.services.live2dBuilds.get(imported.buildId)
  fixture.ctx.services.live2dBuilds.markHandoffReady(
    fixture.seed.live2dProjectVersionId,
    build.id,
    build.rowVersion,
    IDS
  )
  const artifact = fixture.ctx.db
    .prepare('select content_digest from model_artifacts where id = ?')
    .get(imported.artifactId) as { content_digest: string }
  return { artifactId: imported.artifactId, artifactHash: artifact.content_digest }
}

function countRows(ctx: TestApp, table: 'pet_launches' | 'event_log', petId?: string): number {
  const row =
    table === 'pet_launches'
      ? (ctx.db.prepare('select count(*) as count from pet_launches where pet_id = ?').get(petId) as {
          count: number
        })
      : (ctx.db.prepare('select count(*) as count from event_log').get() as { count: number })
  return row.count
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

describe('PetLaunchService', () => {
  it('does not disable the current pet until the replacement commits', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const current = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId, name: '紫苑' },
        IDS
      )
      const next = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId, name: '白芷' },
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
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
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

describe('PetLaunchService pet runtime', () => {
  it('returns a disabled pet runtime without creating a launch', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      const runtime = await launches.petRuntime(pet.id)

      expect(runtime).toMatchObject({
        petId: pet.id,
        artifactId: pet.activeModelId,
        artifactHash,
        personaName: '紫苑',
        personaSummary: '平静、简短',
        window: pet.window,
        modelError: null
      })
      expect(ctx.services.pets.get(pet.id).enabled).toBe(false)
      expect(countRows(ctx, 'pet_launches', pet.id)).toBe(0)
      expect(countEvents(ctx, 'pet.launch.started', pet.id)).toBe(0)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('rejects a pet without a runtime binding', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, launches } = fixture
      const petId = insertUnboundPet(ctx, seed.characterId)

      await expect(launches.petRuntime(petId)).rejects.toThrow('PET_MODEL_NOT_READY')
      await expect(launches.petRuntime('pet_missing')).rejects.toThrow('RESOURCE_NOT_FOUND')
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
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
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
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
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
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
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
      const firstPet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId, name: '紫苑' },
        IDS
      )
      const secondPet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId, name: '白芷' },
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
      const first = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      const second = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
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
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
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

describe('PetLaunchService deactivation', () => {
  it('clears the enabled pet and records the transition', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      const started = launches.start(pet.id, IDS)
      launches.commit(started.launchId, { artifactHash, idleReady: true }, IDS)
      const enabled = ctx.services.pets.get(pet.id)

      const deactivated = launches.deactivate(pet.id, enabled.rowVersion, IDS)

      expect(deactivated.enabled).toBe(false)
      expect(deactivated.rowVersion).toBe(enabled.rowVersion + 1)
      expect(ctx.services.pets.get(pet.id).enabled).toBe(false)
      expect(countEvents(ctx, 'pet.deactivated', pet.id)).toBe(1)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('rejects inactive pets and stale row versions without changing state', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, buildId, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      expect(() => launches.deactivate(pet.id, pet.rowVersion, IDS)).toThrow('PET_LAUNCH_CONFLICT')

      const started = launches.start(pet.id, IDS)
      launches.commit(started.launchId, { artifactHash, idleReady: true }, IDS)
      const enabled = ctx.services.pets.get(pet.id)
      expect(() => launches.deactivate(pet.id, enabled.rowVersion - 1, IDS)).toThrow('ROW_VERSION_CONFLICT')
      expect(ctx.services.pets.get(pet.id).enabled).toBe(true)
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService model update', () => {
  it('reports update availability and applies directly for a disabled pet', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      expect((await launches.petRuntime(pet.id)).updateAvailable).toBe(false)
      const next = await deliverNextBuild(fixture)
      expect(await launches.petRuntime(pet.id)).toMatchObject({
        artifactId: pet.activeModelId,
        updateAvailable: true
      })

      const result = launches.startUpdate(pet.id, IDS)
      expect(result.kind).toBe('applied')
      if (result.kind !== 'applied') throw new Error('expected applied update')
      expect(result.pet.activeModelId).toBe(next.artifactId)
      expect(result.pet.enabled).toBe(false)
      expect((await launches.petRuntime(pet.id)).updateAvailable).toBe(false)
      expect(countEvents(ctx, 'pet.model.updated', pet.id)).toBe(1)
      const binding = ctx.db
        .prepare('select model_artifact_id from runtime_bindings where pet_id = ?')
        .get(pet.id) as { model_artifact_id: string }
      expect(binding.model_artifact_id).toBe(next.artifactId)
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService model update launch', () => {
  it('requires the running pet to load the new artifact before switching', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      const initial = launches.start(pet.id, IDS)
      launches.commit(initial.launchId, { artifactHash, idleReady: true }, IDS)
      const enabled = ctx.services.pets.get(pet.id)
      const persona = ctx.db
        .prepare('select persona_version_id from runtime_bindings where pet_id = ?')
        .get(pet.id) as { persona_version_id: string }
      const space = ctx.db
        .prepare('select memory_space_id from runtime_bindings where pet_id = ?')
        .get(pet.id) as { memory_space_id: string }

      const next = await deliverNextBuild(fixture)
      const result = launches.startUpdate(pet.id, IDS)
      expect(result.kind).toBe('launch')
      if (result.kind !== 'launch') throw new Error('expected launch update')
      expect(await launches.get(result.launchId)).toMatchObject({
        petId: pet.id,
        artifactId: next.artifactId,
        artifactHash: next.artifactHash,
        updateAvailable: false
      })
      expect(ctx.services.pets.get(pet.id)).toMatchObject({
        activeModelId: pet.activeModelId,
        enabled: true
      })
      expect(() =>
        launches.commit(result.launchId, { artifactHash: '0'.repeat(64), idleReady: true }, IDS)
      ).toThrow('PET_LAUNCH_CONFLICT')

      const updated = launches.commit(
        result.launchId,
        { artifactHash: next.artifactHash, idleReady: true },
        IDS
      )
      expect(updated).toMatchObject({
        activeModelId: next.artifactId,
        enabled: true,
        lastStartedAt: enabled.lastStartedAt
      })
      expect((await launches.petRuntime(pet.id)).updateAvailable).toBe(false)
      expect(countEvents(ctx, 'pet.model.updated', pet.id)).toBe(1)
      expect(
        ctx.db
          .prepare('select persona_version_id, memory_space_id from runtime_bindings where pet_id = ?')
          .get(pet.id)
      ).toEqual({
        persona_version_id: persona.persona_version_id,
        memory_space_id: space.memory_space_id
      })
      expect(
        launches.commit(result.launchId, { artifactHash: next.artifactHash, idleReady: true }, IDS)
      ).toEqual(updated)
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService model update failure', () => {
  it('keeps the active artifact when an update fails', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, artifactHash, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      const initial = launches.start(pet.id, IDS)
      launches.commit(initial.launchId, { artifactHash, idleReady: true }, IDS)
      await deliverNextBuild(fixture)
      const result = launches.startUpdate(pet.id, IDS)
      if (result.kind !== 'launch') throw new Error('expected launch update')

      const failed = launches.fail(result.launchId, 'LIVE2D_IDLE_NOT_STARTED', IDS)
      expect(failed.status).toBe('failed')
      expect(ctx.services.pets.get(pet.id)).toMatchObject({
        activeModelId: pet.activeModelId,
        enabled: true
      })
      expect((await launches.petRuntime(pet.id)).updateAvailable).toBe(true)
      expect(countEvents(ctx, 'pet.model.updated', pet.id)).toBe(0)
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('PetLaunchService model update validation', () => {
  it('rejects an update while another launch is pending', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      launches.start(pet.id, IDS)
      await deliverNextBuild(fixture)
      expect(() => launches.startUpdate(pet.id, IDS)).toThrow('PET_LAUNCH_CONFLICT')
      expect(ctx.services.pets.get(pet.id).activeModelId).toBe(pet.activeModelId)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('rejects an update when the model has no newer completed build', async () => {
    const fixture = await launchFixture()
    try {
      const { ctx, seed, launches } = fixture
      const pet = ctx.services.pets.createFromModel(
        { characterId: seed.characterId, modelId: seed.live2dProjectVersionId },
        IDS
      )
      expect(() => launches.startUpdate(pet.id, IDS)).toThrow('REQUEST_INVALID')
    } finally {
      await fixture.ctx.close()
    }
  })
})
