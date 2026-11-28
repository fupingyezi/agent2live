import type Database from 'better-sqlite3'
import { newId, sha256Hex } from '@agent2live/contracts'
import {
  createAgentHarness,
  toolSideEffects,
  type AgentBaseVerifier,
  type AgentDefinition,
  type AgentHarness,
  type AgentToolGateway,
  type Clock,
  type IdGenerator,
  type MediaResolver,
  type SnapshotProvider,
  type ToolHandle,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import type { AssetService } from '../services/assets'
import type { Services } from '../services/container'
import type { PromptDraftService } from '../services/prompt-drafts'
import { createFileArtifactStore } from './artifacts'
import { createAgentStore } from './store'
import { createServerProviderGateway } from './gateway-provider'
import { promptReverseAgentDefinition } from './definitions/prompt-reverse'
import { sweepInterruptedRuns } from './sweep'

/** 业务结果表需要单列引用产生它的 Provider 调用；读取即消费，避免失败运行长期占位。 */
export interface AgentInvocationTracker {
  lastFor(runId: string): string | null
}

export interface AgentRuntimeBundle {
  harness: AgentHarness
  store: ReturnType<typeof createAgentStore>
  invocations: AgentInvocationTracker
  /** 启动扫描：把不可安全恢复的非终态运行收敛为 unknown_outcome。 */
  sweep(): Promise<void>
  /** 按工具 id 查声明的副作用；未注册的 id 返回 null，调用方必须按 fail closed 处理。 */
  sideEffectOf(toolId: string): ToolSideEffect | null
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
 * 恢复运行时用记录的 base hash 重验输入快照：键是草稿 id，值为内容 hash；
 * 草稿缺失或 hash 变化都算基底变更，其他 scope 暂无可验证的业务基底。
 */
export function createServerBaseVerifier(input: {
  drafts: Pick<PromptDraftService, 'getRow'>
}): AgentBaseVerifier {
  return {
    async verify(scope, recorded) {
      if (scope.kind !== 'artProject') return []
      const changed: string[] = []
      for (const [draftId, hash] of Object.entries(recorded)) {
        try {
          if (input.drafts.getRow(scope.id, draftId).content_hash !== hash) changed.push(draftId)
        } catch {
          changed.push(draftId)
        }
      }
      return changed
    }
  }
}

/** 阶段快照解析尚无业务实现：请求上下文本身即快照，基底 hash 留空。 */
export function createServerSnapshotProvider(): SnapshotProvider {
  return {
    async resolve(_scope, context) {
      return { snapshot: context, baseHashes: {} }
    }
  }
}

/**
 * 组装 Agent 运行时：SQLite 存储同时承担运行表、持久事件与实时事件总线，
 * Provider 能力经宿主网关接入。阶段定义由领域模块注册到 definitions 后即可创建运行。
 * 快照写入数据目录下内容寻址的 artifact 存储，run 行只保留输入与引用。
 */
export function createAgentRuntime(input: {
  db: Database.Database
  dataDir: string
  services: Pick<Services, 'providerRegistry' | 'providerConnections' | 'providerInvocations' | 'assets'>
  clock: Clock
  ids?: IdGenerator
  baseVerifier?: AgentBaseVerifier
}): AgentRuntimeBundle {
  const store = createAgentStore({ db: input.db, clock: input.clock })
  const artifacts = createFileArtifactStore({ dataDir: input.dataDir, clock: input.clock })
  const definitions: AgentDefinition[] = [promptReverseAgentDefinition]
  const ids = input.ids ?? { next: (kind) => newId(kind) }
  const invocationIds = new Map<string, string>()
  // 尚无宿主注册的执行工具：空列表让重启扫描对任何调用的副作用解析都返回 null。
  const toolHandles: readonly ToolHandle[] = []
  const toolGateway: AgentToolGateway = { list: () => toolHandles }
  const sideEffectOf = toolSideEffects(toolHandles)
  const harness = createAgentHarness({
    definitions,
    providerGateways: createServerProviderGateway({
      registry: input.services.providerRegistry,
      connections: input.services.providerConnections,
      invocations: input.services.providerInvocations,
      clock: input.clock,
      onInvocation: ({ runId, invocationId }) => {
        invocationIds.set(runId, invocationId)
      }
    }),
    runStore: store,
    eventSink: store,
    eventBus: store,
    media: createServerMediaResolver({ assets: input.services.assets }),
    snapshots: createServerSnapshotProvider(),
    artifacts,
    clock: input.clock,
    ids,
    toolGateway,
    ...(input.baseVerifier === undefined ? {} : { baseVerifier: input.baseVerifier })
  })
  return {
    harness,
    store,
    sideEffectOf,
    async sweep() {
      await sweepInterruptedRuns({ store, sideEffectOf, clock: input.clock, ids })
    },
    invocations: {
      lastFor: (runId) => {
        const invocationId = invocationIds.get(runId) ?? null
        invocationIds.delete(runId)
        return invocationId
      }
    }
  }
}
