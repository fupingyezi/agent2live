import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema, type PetDto } from '@agent2live/contracts'
import type { RequestIds } from '../../../platform/services/request-ids'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'
import { modelPackageBytes } from '../../../../tests/helpers/live2d-model-fixture'
import { seedLive2DM0 } from '../../../../tests/helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'pet-task-test', traceId: 'pet-task-test' }

async function petFixture(): Promise<{ ctx: TestApp; pet: PetDto }> {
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
    'pet-task-fixture',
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
  init: { method?: 'GET' | 'PATCH'; headers?: Record<string, string>; body?: string } = {}
) {
  return ctx.app.inject({
    method: init.method ?? 'GET',
    url: path,
    headers: { ...ctx.auth, ...(init.headers ?? {}) },
    ...(init.body === undefined ? {} : { payload: init.body })
  })
}

describe('ExternalTaskService', () => {
  it('starts unavailable, deduplicates events, and detects completion transition', async () => {
    const fixture = await petFixture()
    try {
      const { ctx, pet } = fixture
      const initial = ctx.services.externalTasks.list(pet.id)
      expect(initial.available).toBe(false)
      expect(initial.items).toEqual([])
      expect(initial.sources).toEqual([
        expect.objectContaining({ source: 'claude', available: false, reasonCode: 'NO_STABLE_EVENT_SOURCE' }),
        expect.objectContaining({ source: 'codex', available: false, reasonCode: 'NO_STABLE_EVENT_SOURCE' })
      ])

      const now = ctx.clock.now()
      const working = {
        eventId: 'evt_1',
        source: 'claude' as const,
        externalRunId: 'run_1',
        projectLabel: 'agent2live',
        activityLabel: '编辑 src/app/app.ts',
        status: 'working' as const,
        startedAt: now,
        updatedAt: now,
        durationMs: 1000
      }
      expect(ctx.services.externalTasks.ingest(working, IDS)).toEqual({
        accepted: true,
        deduplicated: false,
        completedTransition: false
      })
      expect(ctx.services.externalTasks.ingest(working, IDS)).toEqual({
        accepted: false,
        deduplicated: true,
        completedTransition: false
      })
      expect(ctx.services.externalTasks.list(pet.id).items).toEqual([
        expect.objectContaining({ externalRunId: 'run_1', status: 'working' })
      ])

      const completed = ctx.services.externalTasks.ingest(
        { ...working, eventId: 'evt_2', status: 'completed', updatedAt: now + 1000 },
        IDS
      )
      expect(completed.completedTransition).toBe(true)
      expect(ctx.services.externalTasks.list(pet.id).items).toEqual([])
    } finally {
      await fixture.ctx.close()
    }
  })

  it('keeps monitor switches independent and protected by If-Match', async () => {
    const fixture = await petFixture()
    try {
      const { ctx, pet } = fixture
      const initial = await request(ctx, `/api/v1/pets/${pet.id}/monitor-settings`)
      expect(initial.statusCode).toBe(200)
      expect(initial.json()).toMatchObject({
        statusBarEnabled: false,
        completeAlertEnabled: false,
        rowVersion: 1
      })

      const first = await request(ctx, `/api/v1/pets/${pet.id}/monitor-settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'if-match': '1' },
        body: JSON.stringify({ statusBarEnabled: true })
      })
      expect(first.statusCode).toBe(200)
      expect(first.json()).toMatchObject({
        statusBarEnabled: true,
        completeAlertEnabled: false,
        rowVersion: 2
      })

      const second = await request(ctx, `/api/v1/pets/${pet.id}/monitor-settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'if-match': '2' },
        body: JSON.stringify({ completeAlertEnabled: true })
      })
      expect(second.statusCode).toBe(200)
      expect(second.json()).toMatchObject({
        statusBarEnabled: true,
        completeAlertEnabled: true,
        rowVersion: 3
      })

      const conflict = await request(ctx, `/api/v1/pets/${pet.id}/monitor-settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'if-match': '2' },
        body: JSON.stringify({ statusBarEnabled: false })
      })
      expect(conflict.statusCode).toBe(409)
    } finally {
      await fixture.ctx.close()
    }
  })
})
