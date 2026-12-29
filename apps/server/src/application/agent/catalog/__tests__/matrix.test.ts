import { expect, it } from 'vitest'
import { z } from 'zod'
import { newId, type ToolSetting } from '@agent2live/contracts'
import {
  createAgentHarness,
  type AgentDefinition,
  type ProviderChatInput,
  type ShellExecutor
} from '@agent2live/agent-runtime'
import { createTestApp } from '../../../../../tests/helpers/app'
import { createPetHostDomain } from '../../../../domains/pet'
import { TOOL_IDS_BY_FEATURE, toolFeatureOf } from '../../../../platform/agent/tool-selection'
import { getAllBaseTools } from '../../../tools/base'
import { createToolSettings } from '../../../tools/tool-settings'
import type { SandboxBackend } from '../../../sandbox/backend'
import { createAgentStore } from '../../store'

const sandbox: SandboxBackend = {
  availability: async () => ({ available: true, backend: 'test', profileVersion: 'test' }),
  run: async () => {
    throw new Error('unexpected script execution')
  }
}
const shell: ShellExecutor = {
  availability: async () => ({ available: true }),
  exec: async () => {
    throw new Error('unexpected command execution')
  }
}

type Assistant = ToolSetting['assistant']
type Feature = ToolSetting['feature']
const expectedFeatures: Record<Assistant, readonly Feature[]> = {
  'pet.direct_chat': ['files', 'web', 'sandbox', 'task', 'memory'],
  'agent.debug.chat': ['files', 'web', 'sandbox', 'task', 'bash'],
  'artwork.prompt.suggestion': ['web'],
  'live2d.layers.optimize': ['sandbox']
}
const scopes = {
  'pet.direct_chat': { kind: 'pet', id: 'pet_matrix' },
  'agent.debug.chat': { kind: 'debug', id: 'debug_matrix' },
  'artwork.prompt.suggestion': { kind: 'artProject', id: 'art_matrix' },
  'live2d.layers.optimize': { kind: 'live2dDocument', id: 'doc_matrix' }
} satisfies Record<Assistant, { kind: string; id: string }>

function featureIds(features: readonly Feature[]) {
  return features.flatMap((feature) => [...TOOL_IDS_BY_FEATURE[feature]]).sort()
}

async function matrixFixture() {
  const fixture = await createTestApp({ sandbox })
  const { db, services, clock } = fixture
  const assistants = Object.keys(expectedFeatures) as Assistant[]
  const catalog = services.agent.listAgentDefinitions()
  // 保留生产目录的 id/version/白名单；隔离业务投影、Skill 文件和最终产物协议，只测试模型请求的工具集合。
  const definitions = assistants.map((id): AgentDefinition => {
    const definition = catalog.find((entry) => entry.id === id)!
    expect(definition).toBeDefined()
    return {
      id,
      version: definition.version,
      kind: 'single',
      systemPrompt: 'tool selection matrix',
      allowedTools: definition.allowedTools,
      outputSchema: z.object({ ok: z.boolean() }),
      proposalSchema: 'matrix/1',
      ambiguityHandling: 'fail_with_questions',
      projection: null,
      limits: {}
    }
  })
  const policy = { denied: false }
  const settings = createToolSettings({
    db,
    files: services.fileGrants,
    web: { available: () => true, boundModelName: () => null },
    sandbox,
    bash: shell,
    permission: () => (policy.denied ? 'deny' : 'ask')
  })
  const handles = [
    ...getAllBaseTools(sandbox, {
      files: services.fileGrants,
      tasks: services.userTasks,
      web: services.webResearch.tools,
      shell
    }),
    ...createPetHostDomain({
      db,
      pets: services.pets,
      memories: services.petMemories,
      getSession: services.agent.harness.getSession
    }).tools
  ]
  const requests: ProviderChatInput[] = []
  const store = createAgentStore({ db, clock })
  const harness = createAgentHarness({
    definitions,
    toolFilter: settings.filter,
    toolGateway: { list: () => handles },
    providerGateways: {
      async chat(input) {
        requests.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    },
    runStore: store,
    eventSink: store,
    eventBus: store,
    clock,
    ids: { next: (kind) => newId(kind) },
    ownerId: 'matrix-test',
    media: {
      async resolve() {
        throw new Error('unexpected media')
      }
    }
  })

  return { fixture, services, assistants, definitions, policy, settings, requests, harness }
}

it('sends only the declared and enabled features to the provider for all four assistants', async () => {
  const { fixture, services, assistants, definitions, policy, settings, requests, harness } =
    await matrixFixture()
  try {
    for (const id of assistants) {
      const scope = scopes[id]
      const { session } = await harness.ensureSession({ entrypoint: id, scope })
      const features: readonly Feature[] = expectedFeatures[id]
      const actual = async (phase: string) => {
        const run = await harness.createRun({
          definitionId: id,
          definitionVersion: definitions.find((item) => item.id === id)!.version,
          sessionId: session.id,
          scope,
          context: {},
          provider: { connectionId: 'conn_mock', modelId: 'mock-model' },
          idempotencyKey: `matrix-${id}-${phase}`
        })
        const settled = await harness.awaitTerminal(run.id, AbortSignal.timeout(5000))
        expect(settled.status).toBe('completed')
        const request = requests.find((entry) => entry.runId === run.id)!
        expect(request).toBeDefined()
        return request.tools
          .map((tool) => tool.name)
          .filter((name) => toolFeatureOf(name) !== undefined)
          .sort()
      }
      expect(await actual('default')).toEqual(
        featureIds(features.filter((feature) => feature === 'task' || feature === 'memory'))
      )
      if (features.includes('files'))
        await services.fileGrants.grant({ definitionId: id, sessionId: session.id, scope }, fixture.dataDir)
      for (const feature of features) settings.update({ assistant: id, feature, enabled: true, version: 0 })
      expect(await actual('on')).toEqual(featureIds(features))
      policy.denied = true
      expect(await actual('denied')).toEqual(featureIds(features.filter((feature) => feature === 'task')))
      policy.denied = false
      for (const feature of features) settings.update({ assistant: id, feature, enabled: false, version: 1 })
      expect(await actual('off')).toEqual([])
    }
  } finally {
    await harness.close()
    await fixture.close()
  }
})
