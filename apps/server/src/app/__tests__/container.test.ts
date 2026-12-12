import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDatabase } from '../../platform/db/client'
import { migrate } from '../../platform/db/migrate'
import { EventStore } from '../../platform/events/store'
import { systemClock } from '../../platform/services/clock'
import { createServices } from '../container'
import { StaticSecretResolver } from '../../platform/services/secret-resolver'

const migrations = fileURLToPath(new URL('../../../migrations', import.meta.url))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('createServices', () => {
  it('wires a secret-backed mcp tool source into the agent runtime', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'services-container-'))
    const db = openDatabase(join(dir, 'app.sqlite'))
    migrate(db, migrations)
    const services = createServices({
      db,
      dataDir: dir,
      events: new EventStore(db),
      clock: systemClock,
      secrets: new StaticSecretResolver(new Map())
    })
    cleanups.push(async () => {
      await services.agent.harness.close()
      await services.agent.toolSource?.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })

    expect(services.agent.toolSource).not.toBeNull()
    // 零来源是合法配置：同步结果为空，运行期没有外部工具。
    await expect(services.agent.syncToolSources()).resolves.toEqual([])
  })
})
