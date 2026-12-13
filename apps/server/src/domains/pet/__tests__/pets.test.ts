import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema } from '@agent2live/contracts'
import type { RequestIds } from '../../../platform/services/request-ids'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'
import { modelPackageBytes } from '../../../../tests/helpers/live2d-model-fixture'
import { seedLive2DM0, type Live2DM0Seed } from '../../../../tests/helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'pet-service-test', traceId: 'pet-service-test' }

interface HandoffFixture {
  ctx: TestApp
  seed: Live2DM0Seed
  buildId: string
  artifactId: string
}

async function handoffFixture(): Promise<HandoffFixture> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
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
    'pet-service-model-import',
    IDS
  )
  const build = ctx.services.live2dBuilds.get(imported.buildId)
  ctx.services.live2dBuilds.markHandoffReady(seed.live2dProjectVersionId, build.id, build.rowVersion, IDS)
  return { ctx, seed, buildId: imported.buildId, artifactId: imported.artifactId }
}

function countRows(ctx: TestApp, table: string, where: string, value: string): number {
  const row = ctx.db.prepare(`select count(*) as count from ${table} ${where}`).get(value) as {
    count: number
  }
  return row.count
}

describe('PetService', () => {
  it('creates one persona, binding, and memory space per pet artifact', async () => {
    const fixture = await handoffFixture()
    try {
      const { ctx, seed, buildId } = fixture
      const pet = ctx.services.pets.createFromBuild(
        { characterId: seed.characterId, buildId, name: '紫苑' },
        IDS
      )

      expect(pet.name).toBe('紫苑')
      expect(pet.activeModelId).toMatch(/^mdl_/)
      expect(countRows(ctx, 'persona_versions', 'where pet_id = ?', pet.id)).toBe(1)
      expect(countRows(ctx, 'runtime_bindings', 'where pet_id = ?', pet.id)).toBe(1)
      expect(countRows(ctx, 'memory_spaces', 'where pet_id = ?', pet.id)).toBe(1)

      const artifact = ctx.db
        .prepare('select handed_off_at, handoff_target from model_artifacts where id = ?')
        .get(pet.activeModelId) as { handed_off_at: number | null; handoff_target: string | null }
      expect(artifact).toEqual({ handed_off_at: ctx.clock.now(), handoff_target: 'pet' })
      const version = ctx.db
        .prepare('select stage from live2d_project_versions where id = ?')
        .get(seed.live2dProjectVersionId) as { stage: string }
      expect(version.stage).toBe('handed_off')
    } finally {
      await fixture.ctx.close()
    }
  })

  it('lists only handoff-ready builds as eligible models', async () => {
    const fixture = await handoffFixture()
    try {
      const eligible = fixture.ctx.services.pets.listEligibleModels().items
      expect(eligible).toEqual([
        expect.objectContaining({
          buildId: fixture.buildId,
          artifactId: fixture.artifactId,
          characterId: fixture.seed.characterId,
          characterName: 'Live2D 测试角色',
          sourceKind: 'external_import',
          available: true
        })
      ])
      expect(eligible[0]?.previewAssetId).toMatch(/^ast_/)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('creates a default character and brief for an imported model', async () => {
    const ctx = await createTestApp()
    try {
      const imported = await ctx.services.petModelImports.importZip(
        modelPackageBytes(),
        'pet-import-create',
        IDS
      )
      const pet = ctx.services.pets.createFromImport({ importId: imported.importId }, IDS)
      const character = ctx.services.characters.get(pet.characterId)
      const briefs = ctx.services.briefs.list(pet.characterId)
      expect(character.title).toBe('Haru')
      expect(briefs.activeVersionId).toMatch(/^cbv_/)
      expect(briefs.items[0]?.content.identity.fullName).toBe('Haru')
      expect(pet.avatarAssetId).toBeNull()
    } finally {
      await ctx.close()
    }
  })
})
