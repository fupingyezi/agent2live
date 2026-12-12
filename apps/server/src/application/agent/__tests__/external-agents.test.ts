import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../../../tests/helpers/app'
import { FakeClock } from '../../../platform/services/clock'
import {
  createExternalAgentService,
  type ExternalAgentProbe,
  type ExternalAgentProbeResult
} from '../external-agents'

let fixture: TestDatabase | null = null

afterEach(() => {
  fixture?.db.close()
  fixture = null
})

function setup(probes: Partial<Record<'claude' | 'codex', ExternalAgentProbe>> = {}) {
  fixture = createTestDatabase()
  const service = createExternalAgentService({
    db: fixture.db,
    clock: new FakeClock(1_700_000_000_000),
    probes,
    builtinAgents: [
      {
        id: 'pet.builtin@1.0.0',
        source: 'builtin',
        name: '桌宠智能体',
        description: '系统内置桌宠 Agent',
        model: 'default-chat',
        readOnly: true
      }
    ]
  })
  return { ...fixture, service }
}

describe('external agent service', () => {
  it('lists built-in and local-process agents without workbench internals', async () => {
    const { service } = setup()
    const agents = await service.listAgents()
    expect(agents).toEqual([
      expect.objectContaining({ id: 'pet.builtin@1.0.0', source: 'builtin', readOnly: true }),
      expect.objectContaining({ app: 'claude', source: 'external' }),
      expect.objectContaining({ app: 'codex', source: 'external' })
    ])
    expect(JSON.stringify(agents)).not.toContain('live2d.rig.optimize')
  })

  it('projects detected, monitor-only, connected, incompatible, and unavailable states', async () => {
    const cases = [
      {
        result: {
          installed: true,
          running: true,
          version: '1.0.0',
          protocolCompatible: true,
          controlChannels: ['monitor', 'query'] as const
        },
        expected: { processStatus: 'running', connectionStatus: 'connected' }
      },
      {
        result: {
          installed: true,
          running: true,
          version: '1.0.0',
          protocolCompatible: true,
          controlChannels: ['monitor'] as const
        },
        expected: { processStatus: 'running', connectionStatus: 'monitor_only' }
      },
      {
        result: {
          installed: true,
          running: true,
          version: '1.0.0',
          protocolCompatible: false,
          controlChannels: [] as const
        },
        expected: { processStatus: 'running', connectionStatus: 'incompatible' }
      },
      {
        result: {
          installed: false,
          running: false,
          version: null,
          protocolCompatible: false,
          controlChannels: [] as const
        },
        expected: {
          detectionStatus: 'not_detected',
          processStatus: 'stopped',
          connectionStatus: 'disconnected'
        }
      }
    ]
    for (const item of cases) {
      const { service } = setup({
        claude: { app: 'claude', detect: async () => item.result }
      })
      const detected = await service.detect('xag_01J00000000000000000000000')
      expect(detected).toMatchObject(item.expected)
      fixture?.db.close()
      fixture = null
    }
  })

  it('updates local workspace and permission settings without storing credentials', async () => {
    const { service } = setup()
    const updated = await service.update(
      'xag_01J00000000000000000000000',
      {
        name: '我的 Claude',
        allowedWorkspaces: ['/workspace/project'],
        permissionOverrides: { files: 'ask', network: 'deny' },
        monitorEnabled: true,
        queryForwardEnabled: false,
        summaryEnabled: true
      },
      1
    )
    expect(updated).toMatchObject({
      name: '我的 Claude',
      allowedWorkspaces: ['/workspace/project'],
      permissionOverrides: { files: 'ask', network: 'deny' }
    })
    await expect(
      service.update('xag_01J00000000000000000000000', { apiKey: 'secret' } as never, 2)
    ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
  })

  it('rejects enabling or forwarding without a live supported channel', async () => {
    const { service } = setup({
      claude: {
        app: 'claude',
        detect: async () => ({
          installed: true,
          running: true,
          version: '1.0.0',
          protocolCompatible: true,
          controlChannels: ['monitor']
        })
      }
    })
    await service.detect('xag_01J00000000000000000000000')
    const current = await service.get('xag_01J00000000000000000000000')
    await expect(
      service.update('xag_01J00000000000000000000000', { queryForwardEnabled: true }, current.rowVersion)
    ).rejects.toMatchObject({ code: 'EXTERNAL_AGENT_NOT_CONNECTED' })
  })

  it('clears dependent switches when process capabilities disappear', async () => {
    let result: ExternalAgentProbeResult = {
      installed: true,
      running: true,
      version: '1.0.0',
      protocolCompatible: true,
      controlChannels: ['monitor', 'query']
    }
    const { service } = setup({
      claude: {
        app: 'claude',
        detect: async () => result
      }
    })
    const connected = await service.detect('xag_01J00000000000000000000000')
    await service.update(
      'xag_01J00000000000000000000000',
      {
        monitorEnabled: true,
        queryForwardEnabled: true,
        enabled: true
      },
      connected.rowVersion
    )

    result = {
      installed: true,
      running: false,
      version: '1.0.0',
      protocolCompatible: false,
      controlChannels: []
    }
    const stopped = await service.detect('xag_01J00000000000000000000000')
    expect(stopped).toMatchObject({
      processStatus: 'stopped',
      connectionStatus: 'disconnected',
      monitorEnabled: false,
      queryForwardEnabled: false,
      enabled: false
    })
  })
})
