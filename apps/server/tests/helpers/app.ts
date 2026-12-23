import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SandboxBackend, SkillStore } from '@agent2live/agent-runtime'
import { buildApp } from '../../src/app/app'
import { openDatabase } from '../../src/platform/db/client'
import { migrate } from '../../src/platform/db/migrate'
import { EventStore } from '../../src/platform/events/store'
import { FakeClock } from '../../src/platform/services/clock'
import { createServices, type Services } from '../../src/app/container'
import type { PsdParse } from '../../src/domains/live2d/layers/psd-assets'
import type { BinderAdapter } from '../../src/domains/live2d/rig/binder'
import type { RigPreviewAdapter } from '../../src/domains/live2d/rig/preview-adapter'
import type { SeeThroughRuntimeOptions } from '../../src/app/container'
import { StaticSecretResolver, type SecretResolver } from '../../src/platform/services/secret-resolver'
import { testJobHandlers } from './jobs'

const migrations = fileURLToPath(new URL('../../migrations', import.meta.url))

export interface TestDatabase {
  db: ReturnType<typeof openDatabase>
  dataDir: string
  clock: FakeClock
  eventStore: EventStore
}

export function createTestDatabase(): TestDatabase {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent2live-test-'))
  const db = openDatabase(join(dataDir, 'app.sqlite'))
  migrate(db, migrations)
  const clock = new FakeClock(1_700_000_000_000)
  const eventStore = new EventStore(db, () => clock.now())
  return { db, dataDir, clock, eventStore }
}

export async function createTestApp(
  options: {
    now?: number
    services?: Partial<Services>
    secrets?: SecretResolver
    psdParse?: PsdParse
    seeThrough?: SeeThroughRuntimeOptions
    sandbox?: SandboxBackend
    skillStore?: SkillStore
    binder?: BinderAdapter
    rigPreview?: RigPreviewAdapter
    facialFeatures?: { board?: boolean; workbench?: boolean }
  } = {}
): Promise<
  TestDatabase & {
    clock: FakeClock
    services: Services
    secrets: SecretResolver
    app: ReturnType<typeof buildApp>
    auth: { authorization: string }
    close: () => Promise<void>
  }
> {
  const fixture = createTestDatabase()
  if (options.now !== undefined) fixture.clock.set(options.now)
  const clock = fixture.clock
  const events = fixture.eventStore
  const secrets = options.secrets ?? options.services?.secrets ?? new StaticSecretResolver(new Map())
  const services = {
    ...createServices({
      db: fixture.db,
      dataDir: fixture.dataDir,
      events,
      clock,
      secrets,
      jobHandlers: testJobHandlers(),
      workerId: 'test-worker',
      ...(options.psdParse === undefined ? {} : { psdParse: options.psdParse }),
      ...(options.seeThrough === undefined ? {} : { seeThrough: options.seeThrough }),
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
      ...(options.skillStore === undefined ? {} : { skillStore: options.skillStore }),
      ...(options.binder === undefined ? {} : { binder: options.binder }),
      ...(options.rigPreview === undefined ? {} : { rigPreview: options.rigPreview }),
      ...(options.facialFeatures === undefined ? {} : { facialFeatures: options.facialFeatures })
    }),
    ...options.services
  }
  const app = buildApp({
    token: 'test-token-0123456789',
    dataDir: fixture.dataDir,
    db: fixture.db,
    eventStore: events,
    services
  })
  await app.ready()
  return {
    ...fixture,
    eventStore: events,
    clock,
    services,
    secrets,
    app,
    auth: { authorization: 'Bearer test-token-0123456789' },
    close: async () => {
      await services.jobs.stop()
      await app.close()
      fixture.db.close()
    }
  }
}

export type TestApp = Awaited<ReturnType<typeof createTestApp>>
