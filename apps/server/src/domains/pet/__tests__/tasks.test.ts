import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { characterBriefContentSchema, type HookSignal } from '@agent2live/contracts'
import type { RequestIds } from '../../../platform/services/request-ids'
import { createTestApp, type TestApp } from '../../../../tests/helpers/app'
import { modelPackageBytes } from '../../../../tests/helpers/live2d-model-fixture'
import { seedLive2DM0 } from '../../../../tests/helpers/seed-live2d-m0'
import { ExternalTaskService } from '../tasks'

const IDS: RequestIds = { requestId: 'pet-task-test', traceId: 'pet-task-test' }
const INS = 'ins_claude_test'

async function petFixture(): Promise<{ ctx: TestApp; petId: string }> {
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
  return { ctx, petId: pet.id }
}

type Source = HookSignal['source']

function sourceDto(ctx: TestApp, source: Source) {
  const found = ctx.services.externalTasks.listSources().items.find((item) => item.source === source)
  if (found === undefined) throw new Error(`source ${source} missing`)
  return found
}

function patchSource(
  ctx: TestApp,
  source: Source = 'claude',
  input: {
    enabled?: boolean
    installationId?: string | null
    configState?: 'unsupported' | 'not_installed' | 'pending_trust' | 'installed' | 'error'
    reasonCode?: string | null
  } = {}
) {
  const current = sourceDto(ctx, source)
  const installationId = input.installationId === undefined ? INS : input.installationId
  return ctx.services.externalTasks.patchSource(
    source,
    {
      enabled: input.enabled ?? true,
      installationId,
      configState: input.configState ?? 'installed',
      reasonCode: input.reasonCode ?? null
    },
    current.rowVersion,
    IDS
  )
}

let deliverySeq = 0

function sig(ctx: TestApp, overrides: Partial<HookSignal> = {}): HookSignal {
  deliverySeq += 1
  return {
    version: 2,
    source: 'claude',
    installationId: INS,
    deliveryId: `delivery-${String(deliverySeq).padStart(8, '0')}`,
    sessionKey: 'session-1',
    turnKey: 'turn-1',
    kind: 'submit',
    observedAt: ctx.clock.now(),
    projectLabel: 'agent2live',
    activity: null,
    ...overrides
  }
}

function ingest(ctx: TestApp, signal: HookSignal) {
  return ctx.services.externalTasks.ingestSignal(signal, null, IDS)
}

function eventTypes(ctx: TestApp): string[] {
  return ctx.eventStore.listAfter(0).map((event) => event.type)
}

describe('ExternalTaskService source lifecycle 1', () => {
  it('activates a source only after calibration and a valid signal', async () => {
    const { ctx, petId } = await petFixture()
    try {
      expect(ctx.services.externalTasks.listSources().items).toEqual([
        expect.objectContaining({ source: 'claude', status: 'not_installed', available: false }),
        expect.objectContaining({ source: 'codex', status: 'not_installed', available: false })
      ])
      expect(ctx.services.externalTasks.list(petId)).toMatchObject({ available: false, items: [] })

      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      const patched = patchSource(ctx)
      expect(patched).toMatchObject({
        enabled: true,
        status: 'installed',
        available: false,
        reasonCode: 'AWAITING_SIGNAL',
        rowVersion: 2
      })
      const descriptorPath = join(ctx.dataDir, 'runtime', 'hook-reporter.json')
      const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8')) as {
        schemaVersion: string
        baseUrl: string
        sources: Record<string, { installationId: string; credential: string }>
      }
      expect(descriptor.schemaVersion).toBe('hook-runtime/1')
      expect(descriptor.baseUrl).toBe('http://127.0.0.1:41234')
      expect(descriptor.sources['claude']?.installationId).toBe(INS)
      expect(statSync(descriptorPath).mode & 0o777).toBe(0o600)
      const credential = descriptor.sources['claude']!.credential
      expect(ctx.services.externalTasks.verifyReporterToken(credential)).toEqual({
        source: 'claude',
        installationId: INS
      })
      expect(ctx.services.externalTasks.verifyReporterToken('not-a-token')).toBeNull()

      const result = ingest(ctx, sig(ctx))
      expect(result).toEqual({ accepted: true, deduplicated: false, completedTransition: false })
      expect(sourceDto(ctx, 'claude')).toMatchObject({
        status: 'active',
        available: true,
        reasonCode: null
      })
      const listed = ctx.services.externalTasks.list(petId)
      expect(listed.available).toBe(true)
      expect(listed.items).toEqual([
        expect.objectContaining({
          projectLabel: 'agent2live',
          activityLabel: null,
          status: 'working',
          expiresInMs: 5 * 60 * 1000
        })
      ])
      expect(listed.sources.find((item) => item.source === 'claude')).toMatchObject({
        status: 'active',
        available: true,
        reasonCode: null
      })
      expect(eventTypes(ctx)).toContain('pet.task.source.updated')
      expect(eventTypes(ctx)).toContain('pet.task.updated')
    } finally {
      await ctx.close()
    }
  })
})

describe('ExternalTaskService source lifecycle 2', () => {
  it('revokes credentials and active projections on uninstall and isolates installations', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      const descriptorPath = join(ctx.dataDir, 'runtime', 'hook-reporter.json')
      const token = (
        JSON.parse(readFileSync(descriptorPath, 'utf8')) as {
          sources: Record<string, { credential: string }>
        }
      ).sources['claude']!.credential
      ingest(ctx, sig(ctx))
      expect(ctx.services.externalTasks.list(petId).items).toHaveLength(1)

      const disabled = patchSource(ctx, 'claude', {
        enabled: false,
        installationId: null,
        configState: 'not_installed'
      })
      expect(disabled).toMatchObject({ status: 'not_installed', available: false })
      expect(ctx.services.externalTasks.verifyReporterToken(token)).toBeNull()
      expect(existsSync(descriptorPath)).toBe(false)
      expect(ctx.services.externalTasks.list(petId)).toMatchObject({ available: false, items: [] })
      const closed = ctx.db
        .prepare('select status, closed_at from external_tasks order by first_seen_at')
        .all() as Array<{ status: string; closed_at: number | null }>
      expect(closed).toEqual([{ status: 'unknown', closed_at: ctx.clock.now() }])
      expect(() => ingest(ctx, sig(ctx))).toThrow()

      const reinstalled = patchSource(ctx, 'claude', { installationId: 'ins_claude_next' })
      expect(reinstalled).toMatchObject({
        status: 'installed',
        available: false,
        installationId: 'ins_claude_next',
        reasonCode: 'AWAITING_SIGNAL'
      })
      const nextToken = (
        JSON.parse(readFileSync(descriptorPath, 'utf8')) as {
          sources: Record<string, { credential: string }>
        }
      ).sources['claude']!.credential
      expect(nextToken).not.toBe(token)
      expect(ctx.services.externalTasks.verifyReporterToken(token)).toBeNull()
      expect(ctx.services.externalTasks.verifyReporterToken(nextToken)).toEqual({
        source: 'claude',
        installationId: 'ins_claude_next'
      })
      expect(ctx.services.externalTasks.list(petId).items).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})

describe('ExternalTaskService source lifecycle 3', () => {
  it('keeps sources independent when another source is disabled', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx, 'claude')
      patchSource(ctx, 'codex', { installationId: 'ins_codex_test' })
      ingest(ctx, sig(ctx, { source: 'claude' }))
      ingest(
        ctx,
        sig(ctx, {
          source: 'codex',
          installationId: 'ins_codex_test',
          sessionKey: 'thread-1',
          turnKey: 'turn-c'
        })
      )
      expect(ctx.services.externalTasks.list(petId).items).toHaveLength(2)
      patchSource(ctx, 'claude', { enabled: false, installationId: null, configState: 'not_installed' })
      const listed = ctx.services.externalTasks.list(petId)
      expect(listed.available).toBe(true)
      expect(listed.items).toHaveLength(1)
      expect(listed.items[0]?.source).toBe('codex')
    } finally {
      await ctx.close()
    }
  })
})

describe('ExternalTaskService signal state machine 1', () => {
  it('deduplicates retried deliveries and independent native tool events', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      expect(ingest(ctx, sig(ctx)).accepted).toBe(true)
      const tool = sig(ctx, { kind: 'toolStart', toolUseKey: 'call_a', activity: 'read' })
      expect(ingest(ctx, tool).accepted).toBe(true)
      expect(ingest(ctx, tool)).toEqual({
        accepted: false,
        deduplicated: true,
        completedTransition: false
      })
      expect(ingest(ctx, { ...tool, deliveryId: 'delivery-retry-0001' })).toEqual({
        accepted: false,
        deduplicated: true,
        completedTransition: false
      })
      expect(
        ingest(ctx, sig(ctx, { kind: 'toolStart', toolUseKey: 'call_b', activity: 'edit' })).accepted
      ).toBe(true)
      expect(ctx.services.externalTasks.list(petId).items[0]?.activityLabel).toBe('编辑文件')
    } finally {
      await ctx.close()
    }
  })

  it('tracks multiple turns and alerts at most once on a normal completion', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      ingest(ctx, sig(ctx, { turnKey: 'turn-1' }))
      const run1 = ctx.services.externalTasks.list(petId).items[0]!.externalRunId
      ctx.clock.advance(1000)
      ingest(ctx, sig(ctx, { turnKey: 'turn-1', kind: 'toolStart', toolUseKey: 't1', activity: 'edit' }))
      expect(ctx.services.externalTasks.list(petId).items[0]).toMatchObject({
        activityLabel: '编辑文件',
        status: 'working'
      })
      ctx.clock.advance(4000)
      const stop = sig(ctx, { turnKey: 'turn-1', kind: 'stop' })
      expect(ingest(ctx, stop)).toEqual({
        accepted: true,
        deduplicated: false,
        completedTransition: true
      })
      expect(ctx.services.externalTasks.list(petId).items).toEqual([])
      expect(eventTypes(ctx).filter((type) => type === 'pet.task.completed')).toHaveLength(1)
      expect(ingest(ctx, { ...stop, deliveryId: 'delivery-stop-again' })).toEqual({
        accepted: false,
        deduplicated: true,
        completedTransition: false
      })
      expect(
        ingest(ctx, sig(ctx, { turnKey: 'turn-1', kind: 'stop', nativeEventKey: 'native-stop' }))
          .completedTransition
      ).toBe(false)
      expect(eventTypes(ctx).filter((type) => type === 'pet.task.completed')).toHaveLength(1)

      ctx.clock.advance(2000)
      ingest(ctx, sig(ctx, { turnKey: 'turn-2' }))
      const run2 = ctx.services.externalTasks.list(petId).items[0]!
      expect(run2.externalRunId).not.toBe(run1)
      expect(run2.durationMs).toBe(0)
      expect(
        ingest(ctx, sig(ctx, { turnKey: 'turn-1', kind: 'toolStart', toolUseKey: 'late' })).accepted
      ).toBe(false)
      ingest(ctx, sig(ctx, { turnKey: 'turn-3', sessionKey: 'session-2' }))
      expect(ctx.services.externalTasks.list(petId).items).toHaveLength(2)
    } finally {
      await ctx.close()
    }
  })
})

describe('ExternalTaskService signal state machine 2', () => {
  it('prevents a late tool start from overwriting the matching tool end', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      ingest(ctx, sig(ctx))
      ingest(ctx, sig(ctx, { kind: 'toolEnd', toolUseKey: 'call_a', activity: 'edit' }))
      expect(ctx.services.externalTasks.list(petId).items[0]?.activityLabel).toBe('编辑文件')
      expect(
        ingest(ctx, sig(ctx, { kind: 'toolStart', toolUseKey: 'call_a', activity: 'read' })).accepted
      ).toBe(false)
      expect(ctx.services.externalTasks.list(petId).items[0]?.activityLabel).toBe('编辑文件')
      expect(
        ingest(ctx, sig(ctx, { kind: 'toolStart', toolUseKey: 'call_b', activity: 'search' })).accepted
      ).toBe(true)
      expect(ctx.services.externalTasks.list(petId).items[0]?.activityLabel).toBe('搜索')
    } finally {
      await ctx.close()
    }
  })

  it('maps waiting, interrupt, failure and session end without completion alerts', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      ingest(ctx, sig(ctx))
      const wait = sig(ctx, { kind: 'wait' })
      expect(ingest(ctx, wait)).toEqual({
        accepted: true,
        deduplicated: false,
        completedTransition: false
      })
      expect(ctx.services.externalTasks.list(petId).items[0]?.status).toBe('waiting')
      expect(ingest(ctx, sig(ctx, { kind: 'wait' }))).toEqual({
        accepted: false,
        deduplicated: true,
        completedTransition: false
      })
      expect(ingest(ctx, sig(ctx, { kind: 'toolStart', toolUseKey: 'w1', activity: 'run' })).accepted).toBe(
        true
      )
      expect(ctx.services.externalTasks.list(petId).items[0]?.status).toBe('working')

      expect(ingest(ctx, sig(ctx, { kind: 'interrupt' })).completedTransition).toBe(false)
      expect(ctx.services.externalTasks.list(petId).items).toEqual([])
      const cancelled = ctx.db
        .prepare('select status, completed_at, closed_at from external_tasks where turn_key = ?')
        .get('turn-1') as { status: string; completed_at: number | null; closed_at: number | null }
      expect(cancelled).toMatchObject({ status: 'cancelled', completed_at: null })

      ingest(ctx, sig(ctx, { turnKey: 'turn-2' }))
      expect(ingest(ctx, sig(ctx, { turnKey: 'turn-2', kind: 'failure' })).completedTransition).toBe(false)
      expect(ctx.services.externalTasks.list(petId).items).toEqual([])
      expect(eventTypes(ctx).filter((type) => type === 'pet.task.completed')).toHaveLength(0)

      ingest(ctx, sig(ctx, { turnKey: 'turn-3' }))
      const sessionEnd = ingest(ctx, sig(ctx, { turnKey: 'turn-3', kind: 'sessionEnd' }))
      expect(sessionEnd).toEqual({ accepted: true, deduplicated: false, completedTransition: false })
      expect(ctx.services.externalTasks.list(petId).items).toEqual([])
      const ended = ctx.db
        .prepare('select status, closed_at from external_tasks where turn_key = ?')
        .get('turn-3') as { status: string; closed_at: number | null }
      expect(ended).toMatchObject({ status: 'unknown' })
      expect(ended.closed_at).not.toBeNull()
    } finally {
      await ctx.close()
    }
  })
})

describe('ExternalTaskService signal state machine 3', () => {
  it('expires silent turns, rejects late stops and recovers on reliable new activity', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      ingest(ctx, sig(ctx, { turnKey: 'turn-1' }))
      ctx.clock.advance(5 * 60 * 1000 + 1)
      expect(ctx.services.externalTasks.list(petId).items).toEqual([])
      expect(sourceDto(ctx, 'claude').status).toBe('active')
      const lateStop = ingest(ctx, sig(ctx, { turnKey: 'turn-1', kind: 'stop' }))
      expect(lateStop).toEqual({
        accepted: true,
        deduplicated: false,
        completedTransition: false
      })
      expect(eventTypes(ctx).filter((type) => type === 'pet.task.completed')).toHaveLength(0)

      ingest(ctx, sig(ctx, { turnKey: 'turn-2' }))
      ctx.clock.advance(5 * 60 * 1000 + 1)
      expect(ingest(ctx, sig(ctx, { turnKey: 'turn-2', kind: 'wait' })).accepted).toBe(false)
      expect(
        ingest(
          ctx,
          sig(ctx, { turnKey: 'turn-2', kind: 'toolEnd', toolUseKey: 'late-tool', activity: 'read' })
        ).accepted
      ).toBe(true)
      expect(ctx.services.externalTasks.list(petId).items).toHaveLength(1)
      expect(ingest(ctx, sig(ctx, { turnKey: 'turn-2', kind: 'stop' })).completedTransition).toBe(true)
    } finally {
      await ctx.close()
    }
  })

  it('rejects stale or far-future observations without touching the projection', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      ingest(ctx, sig(ctx))
      const now = ctx.clock.now()
      expect(
        ingest(
          ctx,
          sig(ctx, {
            kind: 'toolStart',
            toolUseKey: 'old',
            observedAt: now - 6 * 60 * 1000,
            activity: 'edit'
          })
        ).accepted
      ).toBe(false)
      expect(
        ingest(
          ctx,
          sig(ctx, {
            kind: 'toolStart',
            toolUseKey: 'future',
            observedAt: now + 2 * 60 * 1000,
            activity: 'edit'
          })
        ).accepted
      ).toBe(false)
      expect(ctx.services.externalTasks.list(petId).items[0]?.activityLabel).toBeNull()
    } finally {
      await ctx.close()
    }
  })
})

describe('ExternalTaskService signal state machine 4', () => {
  it('does not alert when a stop arrives after a sidecar restart with no activity in the new run', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      ingest(ctx, sig(ctx, { turnKey: 'turn-1' }))
      const restarted = new ExternalTaskService({
        db: ctx.db,
        dataDir: ctx.dataDir,
        clock: ctx.clock,
        events: ctx.eventStore,
        audit: ctx.services.audit,
        pets: ctx.services.pets
      })
      restarted.setBaseUrl('http://127.0.0.1:41234')
      restarted.patchSource(
        'claude',
        { enabled: true, installationId: INS, configState: 'installed', reasonCode: null },
        sourceDto(ctx, 'claude').rowVersion,
        IDS
      )
      const stop = restarted.ingestSignal(sig(ctx, { turnKey: 'turn-1', kind: 'stop' }), null, IDS)
      expect(stop.completedTransition).toBe(false)
      expect(eventTypes(ctx).filter((type) => type === 'pet.task.completed')).toHaveLength(0)

      ctx.clock.advance(1000)
      restarted.ingestSignal(sig(ctx, { turnKey: 'turn-2' }), null, IDS)
      const result = restarted.ingestSignal(sig(ctx, { turnKey: 'turn-2', kind: 'stop' }), null, IDS)
      expect(result.completedTransition).toBe(true)
      expect(restarted.list(petId).items).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('never alerts for turns without a native turn identifier', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      const submit = sig(ctx)
      delete submit.turnKey
      expect(ingest(ctx, submit).accepted).toBe(true)
      const stop = sig(ctx, { kind: 'stop' })
      delete stop.turnKey
      expect(ingest(ctx, stop)).toEqual({
        accepted: true,
        deduplicated: false,
        completedTransition: false
      })
      expect(eventTypes(ctx).filter((type) => type === 'pet.task.completed')).toHaveLength(0)
      expect(ctx.services.externalTasks.list(petId).items).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})

describe('ExternalTaskService signal state machine 5', () => {
  it('cleans up closed turns and dedup records past the retention window', async () => {
    const { ctx, petId } = await petFixture()
    try {
      ctx.services.externalTasks.setBaseUrl('http://127.0.0.1:41234')
      patchSource(ctx)
      ingest(ctx, sig(ctx, { turnKey: 'turn-1' }))
      ingest(ctx, sig(ctx, { turnKey: 'turn-1', kind: 'stop' }))
      ctx.clock.advance(8 * 24 * 60 * 60 * 1000)
      const listed = ctx.services.externalTasks.list(petId)
      expect(listed.items).toEqual([])
      const events = ctx.db.prepare('select count(*) as count from external_task_events').get() as {
        count: number
      }
      const tasks = ctx.db.prepare('select count(*) as count from external_tasks').get() as {
        count: number
      }
      expect(events.count).toBe(0)
      expect(tasks.count).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('keeps monitor switches independent and protected by If-Match', async () => {
    const { ctx, petId } = await petFixture()
    try {
      const initial = ctx.services.externalTasks.monitorSettings(petId)
      expect(initial).toMatchObject({ statusBarEnabled: false, completeAlertEnabled: false, rowVersion: 1 })
      const first = ctx.services.externalTasks.patchMonitorSettings(petId, { statusBarEnabled: true }, 1, IDS)
      expect(first).toMatchObject({ statusBarEnabled: true, completeAlertEnabled: false, rowVersion: 2 })
      const second = ctx.services.externalTasks.patchMonitorSettings(
        petId,
        { completeAlertEnabled: true },
        2,
        IDS
      )
      expect(second).toMatchObject({ statusBarEnabled: true, completeAlertEnabled: true, rowVersion: 3 })
      expect(() =>
        ctx.services.externalTasks.patchMonitorSettings(petId, { statusBarEnabled: false }, 2, IDS)
      ).toThrow()
    } finally {
      await ctx.close()
    }
  })
})
