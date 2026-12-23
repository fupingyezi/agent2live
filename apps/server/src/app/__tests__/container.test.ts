import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDatabase } from '../../platform/db/client'
import { migrate } from '../../platform/db/migrate'
import { EventStore } from '../../platform/events/store'
import { systemClock } from '../../platform/services/clock'
import { createServices, warnLive2DDocumentConversion } from '../container'
import { StaticSecretResolver } from '../../platform/services/secret-resolver'

const migrations = fileURLToPath(new URL('../../../migrations', import.meta.url))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('warnLive2DDocumentConversion', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const report = (
    patch: Partial<Parameters<typeof warnLive2DDocumentConversion>[0]>
  ): Parameters<typeof warnLive2DDocumentConversion>[0] => ({
    mode: 'apply',
    rigDocuments: 0,
    selectionMasks: 0,
    clearedSelections: 0,
    editRunContexts: 0,
    runContexts: 0,
    skipped: [],
    ...patch
  })

  it('logs when a legacy selection was cleared without skipped rows', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    warnLive2DDocumentConversion(report({ clearedSelections: 1 }))
    expect(warn).toHaveBeenCalledWith(
      'live2d document conversion completed',
      expect.objectContaining({ clearedSelections: 1 })
    )
  })

  it('stays quiet when nothing was cleared or skipped', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    warnLive2DDocumentConversion(report({}))
    expect(warn).not.toHaveBeenCalled()
  })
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
      { serverId: 'psd2live', status: 'unavailable' },
      { serverId: 'a2l-utilities', status: 'healthy', discovered: 3 }
    ])
    const definitions = services.agent.listAgentDefinitions()
    const tools = (id: string) => definitions.find((definition) => definition.id === id)?.allowedTools
    const local = [
      'clock.now',
      'calc.eval',
      'system.get_context',
      'mcp.a2l-utilities.convert_unit@1',
      'mcp.a2l-utilities.hex_to_rgb@1',
      'mcp.a2l-utilities.fit_image@1'
    ]
    expect(tools('pet.direct_chat')).toEqual(
      expect.arrayContaining([
        ...local,
        'memory.search',
        'task.create',
        'files.read',
        'web.search',
        'sandbox.execute_script'
      ])
    )
    expect(tools('agent.debug.chat')).toEqual(expect.arrayContaining([...local, 'agent.ask_user']))
    expect(tools('live2d.layers.optimize')).toContain('calc.eval')
    expect(await services.extensions.list()).toContainEqual(
      expect.objectContaining({
        id: 'a2l-utilities',
        source: 'builtin',
        status: 'ready',
        enabled: true,
        readOnly: true,
        toolCount: 3
      })
    )
    expect(tools('pet.memory_extract')).toEqual([])
    expect(tools('live2d.rig.optimize')).toEqual(
      expect.arrayContaining(['calc.eval', 'mcp.a2l-utilities.fit_image@1'])
    )
    for (const id of local) expect(services.agent.sideEffectOf(id)).toBe('read')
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
