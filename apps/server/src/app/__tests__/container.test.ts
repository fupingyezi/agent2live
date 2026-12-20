import { afterEach, describe, expect, it, vi } from 'vitest'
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
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('createServices', () => {
  it('wires a secret-backed mcp tool source into the agent runtime', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'services-container-'))
    vi.stubEnv('PSD2LIVE_DIR', join(dir, 'missing-runtime'))
    vi.stubEnv('AGENT2LIVE_FAKE_BINDER', '0')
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
    // 没有自定义配置时仍注册内置来源。运行时缺失只影响它自己的连接状态。
    await expect(services.agent.syncToolSources()).resolves.toMatchObject([
      { serverId: 'psd2live', status: 'unavailable' }
    ])
    expect(await services.extensions.list()).toContainEqual(
      expect.objectContaining({
        id: 'psd2live',
        source: 'builtin',
        enabled: false,
        readOnly: true,
        toolCount: 0
      })
    )
  })
})
