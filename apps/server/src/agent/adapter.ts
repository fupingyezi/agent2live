import type Database from 'better-sqlite3'
import { newId, sha256Hex } from '@agent2live/contracts'
import {
  createAgentHarness,
  type AgentDefinition,
  type AgentHarness,
  type Clock,
  type IdGenerator,
  type MediaResolver
} from '@agent2live/agent-runtime'
import type { AssetService } from '../services/assets'
import type { Services } from '../services/container'
import { createAgentStore } from './store'
import { createServerProviderGateway } from './gateway-provider'

export interface AgentRuntimeBundle {
  harness: AgentHarness
  store: ReturnType<typeof createAgentStore>
}

/** 资产内容按 id 解析为模型可消费的图片分片，hash 与存储层的 sha256 一致以便重放校验。 */
export function createServerMediaResolver(input: { assets: AssetService }): MediaResolver {
  return {
    async resolve(assetId) {
      const { asset, bytes } = input.assets.openContent(assetId)
      return { assetId, mimeType: asset.mediaType, data: bytes, hash: sha256Hex(bytes) }
    }
  }
}

/**
 * 组装 Agent 运行时：SQLite 存储同时承担运行表、持久事件与实时事件总线，
 * Provider 能力经宿主网关接入。阶段定义由领域模块注册到 definitions 后即可创建运行。
 */
export function createAgentRuntime(input: {
  db: Database.Database
  services: Pick<Services, 'providerRegistry' | 'providerConnections' | 'providerInvocations' | 'assets'>
  clock: Clock
  ids?: IdGenerator
}): AgentRuntimeBundle {
  const store = createAgentStore({ db: input.db, clock: input.clock })
  const definitions: AgentDefinition[] = []
  const ids = input.ids ?? { next: (kind) => newId(kind) }
  const harness = createAgentHarness({
    definitions,
    providerGateways: createServerProviderGateway({
      registry: input.services.providerRegistry,
      connections: input.services.providerConnections,
      invocations: input.services.providerInvocations,
      clock: input.clock
    }),
    runStore: store,
    eventSink: store,
    eventBus: store,
    media: createServerMediaResolver({ assets: input.services.assets }),
    clock: input.clock,
    ids,
    toolGateway: { list: () => [] }
  })
  return { harness, store }
}
