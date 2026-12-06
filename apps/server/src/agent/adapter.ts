import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { newId, sha256Hex, type AgentDefinitionDebugDto } from '@agent2live/contracts'
import {
  LEASE_TTL_MS,
  createAgentHarness,
  createSandboxExecuteTool,
  toolSideEffects,
  type AgentBaseVerifier,
  type AgentDefinition,
  type AgentHarness,
  type AgentToolGateway,
  type ArtifactStore,
  type Clock,
  type IdGenerator,
  type MediaResolver,
  type SandboxBackend,
  type SkillStore,
  type SnapshotProvider,
  type ToolHandle,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import type { AssetService } from '../services/assets'
import type { AuditService } from '../services/audit'
import type { Services } from '../services/container'
import type { PromptDraftService } from '../services/prompt-drafts'
import { registerApprovedMcpTools } from '../mcp/register'
import type { ToolSourceService, ToolSourceSyncResult } from '../mcp/tool-source'
import type { AgentDomainRegistration } from '../live2d/agent-domain'
import { createFileArtifactStore } from './artifacts'
import { createAgentStore } from './store'
import { createServerProviderGateway } from './gateway-provider'
import { artworkAgentDefinitions } from './definitions/artwork'
import { agentDebugChatDefinition } from './definitions/agent-debug-chat'
import { agentSessionCompactionDefinition } from './definitions/session-compaction'
import { createAgentDefinitionDebugMetadata } from './definition-metadata'
import { sweepInterruptedRuns } from './sweep'

/** 业务结果表需要单列引用产生它的 Provider 调用；读取即消费，避免失败运行长期占位。 */
export interface AgentInvocationTracker {
  lastFor(runId: string): string | null
}

export interface AgentRuntimeBundle {
  harness: AgentHarness
  store: ReturnType<typeof createAgentStore>
  invocations: AgentInvocationTracker
  /** 调试台读取的可序列化定义元数据；不暴露 schema 与工具实现。 */
  listAgentDefinitions(): AgentDefinitionDebugDto[]
  /** 沙箱后端由宿主创建并共享：执行工具与能力端点读取同一个探测实例。 */
  sandbox: SandboxBackend
  /** 启动扫描：把不可安全恢复的非终态运行收敛为 unknown_outcome。 */
  sweep(): Promise<void>
  /** 按 TTL 周期重扫过期租约；返回停止函数，调用方在关闭时必须调用。 */
  startLeaseSweep(): () => void
  /** 按工具 id 查声明的副作用；未注册的 id 返回 null，调用方必须按 fail closed 处理。 */
  sideEffectOf(toolId: string): ToolSideEffect | null
  /** 外部 MCP 工具来源；未配置来源时为空。 */
  toolSource: ToolSourceService | null
  /** 重新同步持久化来源并注册已批准工具；调用方负责决定等待策略。 */
  syncToolSources(): Promise<ToolSourceSyncResult[]>
  /** 后台执行来源同步与注册；错误只记录不含敏感值的错误码，不阻塞服务就绪。 */
  startToolSourceSync(): void
  /** 等待后台来源同步在截止时间内结束；超时后放弃等待，避免关闭被不可达来源拖住。 */
  waitForToolSourceSync(timeoutMs?: number): Promise<void>
}

/** 资产内容按 id 解析为模型可消费的图片分片，hash 与存储层的 sha256 一致以便重放校验。 */
export function createServerMediaResolver(input: { assets: AssetService }): MediaResolver {
  return {
    async resolve(assetId) {
      const { asset, bytes } = input.assets.openContent(assetId)
      return {
        assetId,
        mimeType: asset.mediaType,
        data: bytes,
        hash: sha256Hex(bytes),
        ...(asset.width === null ? {} : { width: asset.width }),
        ...(asset.height === null ? {} : { height: asset.height })
      }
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

// Harness 按运行注入这些工具；领域工具若复用同名 id，分派会被宿主实现遮蔽，因此在组装期拒绝。
const HARNESS_INJECTED_TOOL_IDS = [
  'artifact.read',
  'agent.tool_result.read',
  'skill.read_reference',
  'agent.ask_user',
  'orchestration.dispatch'
] as const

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
 * 沙箱产物与运行证据共用该存储；宿主可注入实例以便与沙箱管理器共享同一后端。
 */
export function createAgentRuntime(input: {
  db: Database.Database
  dataDir: string
  services: Pick<Services, 'providerRegistry' | 'providerConnections' | 'providerInvocations' | 'assets'>
  clock: Clock
  sandbox: SandboxBackend
  ids?: IdGenerator
  artifacts?: ArtifactStore
  baseVerifier?: AgentBaseVerifier
  /** Skill 版本来源；缺省时绑定 Skill 的 run 在加载阶段按 SKILL_INVALID 审计。 */
  skillStore?: SkillStore
  /** 外部 MCP 工具来源；缺省时运行期没有外部工具。 */
  toolSource?: ToolSourceService
  /** 注册阶段跳过事件的目标；缺省时只通过同步/注册结果暴露。 */
  audit?: Pick<AuditService, 'append'>
  /** worker 标识；缺省按进程 pid 与随机后缀生成，测试可注入固定值。 */
  ownerId?: string
  /** 按 scope 种类注册的领域扩展：定义、工具、快照解析与基底重验追加到同一运行时。 */
  domains?: readonly AgentDomainRegistration[]
}): AgentRuntimeBundle {
  const domains = input.domains ?? []
  const domainByScopeKind = new Map<string, AgentDomainRegistration>()
  for (const domain of domains) {
    if (domainByScopeKind.has(domain.scopeKind)) {
      throw new Error(`duplicate agent scope kind: ${domain.scopeKind}`)
    }
    domainByScopeKind.set(domain.scopeKind, domain)
  }
  const store = createAgentStore({ db: input.db, clock: input.clock })
  const ownerId = input.ownerId ?? `${process.pid}:${randomUUID()}`
  const artifacts = input.artifacts ?? createFileArtifactStore({ dataDir: input.dataDir, clock: input.clock })
  const definitions: AgentDefinition[] = [
    ...artworkAgentDefinitions,
    agentDebugChatDefinition,
    agentSessionCompactionDefinition
  ]
  const definitionKeys = new Set(definitions.map((definition) => `${definition.id}@${definition.version}`))
  for (const domain of domains) {
    for (const definition of domain.definitions) {
      const key = `${definition.id}@${definition.version}`
      if (definitionKeys.has(key)) throw new Error(`duplicate agent definition: ${key}`)
      definitionKeys.add(key)
      definitions.push(definition)
    }
  }
  const ids = input.ids ?? { next: (kind) => newId(kind) }
  const invocationIds = new Map<string, string>()
  const toolSource = input.toolSource ?? null
  // 运行期只有宿主注册的执行工具；启动同步会替换外部工具集合，句柄始终从同一列表派生。
  const sandboxTool = createSandboxExecuteTool(input.sandbox)
  const hostToolHandles: ToolHandle[] = [sandboxTool]
  const toolIds = new Set<string>([sandboxTool.id, ...HARNESS_INJECTED_TOOL_IDS])
  for (const domain of domains) {
    for (const tool of domain.tools) {
      if (toolIds.has(tool.id)) throw new Error(`duplicate agent tool id: ${tool.id}`)
      toolIds.add(tool.id)
      hostToolHandles.push(tool)
    }
  }
  const externalToolHandles: ToolHandle[] = []
  const listToolHandles = (): readonly ToolHandle[] => [...hostToolHandles, ...externalToolHandles]
  let initialToolSourceReady: Promise<void> | null = null
  // 中断扫描可能先于后台来源同步完成；每次按当前列表解析，注册后的调用即可按外部副作用分类。
  const sideEffectOf = (toolId: string): ToolSideEffect | null => toolSideEffects(listToolHandles())(toolId)
  // 外部错误可能携带连接参数；日志只保留稳定错误码，不写出原始 message。
  const failureCode = (error: unknown): string => {
    if (typeof error === 'object' && error !== null) {
      const code = (error as { code?: unknown }).code
      if (typeof code === 'string') return code.slice(0, 64)
    }
    return error instanceof Error ? error.name : 'UNKNOWN'
  }
  /**
   * 同步持久化来源并重建外部工具集合。同步失败仍按数据库中的已批准记录注册，
   * 让上次进程留下的批准在来源暂时不可用时保持可解析；下一次同步再收敛状态。
   */
  async function runToolSourceSync(): Promise<ToolSourceSyncResult[]> {
    if (!toolSource) return []
    let results: ToolSourceSyncResult[]
    try {
      results = await toolSource.syncStored()
    } catch (error) {
      console.error('mcp tool source sync failed', { code: failureCode(error) })
      results = []
    }
    externalToolHandles.length = 0
    await registerApprovedMcpTools({
      toolSource,
      registry: {
        register: (handle) => {
          externalToolHandles.push(handle)
        }
      },
      clock: input.clock,
      artifacts,
      ...(input.audit === undefined ? {} : { audit: input.audit })
    })
    return results
  }

  let pendingSync: Promise<ToolSourceSyncResult[]> | null = null
  function syncToolSources(): Promise<ToolSourceSyncResult[]> {
    if (pendingSync) return pendingSync
    const current = runToolSourceSync()
    pendingSync = current
    const clear = (): void => {
      if (pendingSync === current) pendingSync = null
    }
    current.then(clear, clear)
    return current
  }

  /** 首次动态来源装载信号；只由实际引用 MCP 工具的 run 等待。 */
  function ensureToolSourcesReady(): Promise<void> {
    if (!toolSource) return Promise.resolve()
    initialToolSourceReady ??= syncToolSources()
      .then(() => undefined)
      .catch((error: unknown) => {
        // 初次注册失败不能永久污染 ready；下次引用 MCP 的 run 可重试同步。
        initialToolSourceReady = null
        throw error
      })
    return initialToolSourceReady
  }
  const toolGateway: AgentToolGateway = {
    list: listToolHandles,
    ready: ensureToolSourcesReady
  }

  const TOOL_SOURCE_SYNC_SHUTDOWN_TIMEOUT_MS = 1_000
  let backgroundSync: Promise<void> | null = null
  function startToolSourceSync(): void {
    if (backgroundSync) return
    const running = ensureToolSourcesReady().catch((error: unknown) => {
      console.error('mcp tool source background sync failed', { code: failureCode(error) })
    })
    backgroundSync = running
    void running.finally(() => {
      if (backgroundSync === running) backgroundSync = null
    })
  }

  /**
   * 关闭前给后台同步一个短暂窗口：发现与注册都会写 SQLite，未结束就关闭数据库
   * 会让写入以未处理拒绝收场。MCP 发现没有取消通道，超时后只能放弃等待。
   */
  async function waitForToolSourceSync(timeoutMs = TOOL_SOURCE_SYNC_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    const pending = backgroundSync
    if (pending === null) return
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(0, timeoutMs))
      pending.then(finish, finish)
    })
  }

  // 领域能力按 scope.kind 分派；未注册的种类保持内联快照与宿主注入的基底验证器。
  const fallbackSnapshots = createServerSnapshotProvider()
  const snapshots: SnapshotProvider = {
    resolve(scope, context) {
      const domain = domainByScopeKind.get(scope.kind)
      return domain === undefined
        ? fallbackSnapshots.resolve(scope, context)
        : domain.resolveSnapshot(scope.id, context)
    }
  }
  const fallbackBaseVerifier = input.baseVerifier
  const baseVerifier: AgentBaseVerifier = {
    async verify(scope, recorded) {
      const domain = domainByScopeKind.get(scope.kind)
      if (domain) return domain.verifyBase(scope.id, recorded)
      return fallbackBaseVerifier ? fallbackBaseVerifier.verify(scope, recorded) : []
    }
  }
  const usesBaseVerifier = domains.length > 0 || fallbackBaseVerifier !== undefined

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
    snapshots,
    artifacts,
    clock: input.clock,
    ids,
    toolGateway,
    ownerId,
    ...(usesBaseVerifier ? { baseVerifier } : {}),
    ...(input.skillStore === undefined ? {} : { skillStore: input.skillStore })
  })
  return {
    harness,
    store,
    sandbox: input.sandbox,
    sideEffectOf,
    toolSource,
    syncToolSources,
    startToolSourceSync,
    waitForToolSourceSync,
    async sweep() {
      // 启动扫描发生在任何循环之前：本进程 owner 的未过期租约只能是上次进程的残留。
      await sweepInterruptedRuns({
        store,
        sideEffectOf,
        clock: input.clock,
        ids,
        ownerId,
        ownLeasePolicy: 'residual'
      })
    },
    startLeaseSweep() {
      let sweeping = false
      // 周期扫描补齐“崩溃后在 TTL 内重启”的窗口：启动扫不动的活租约到期后由下一 tick 收敛。
      const timer = setInterval(() => {
        if (sweeping) return
        sweeping = true
        // 周期扫描与活跃循环并存：本进程 owner 的未过期租约按存活处理，只收敛已过期的。
        void sweepInterruptedRuns({
          store,
          sideEffectOf,
          clock: input.clock,
          ids,
          ownerId,
          ownLeasePolicy: 'live'
        })
          .catch((error: unknown) => {
            console.error('agent lease sweep failed', error)
          })
          .finally(() => {
            sweeping = false
          })
      }, LEASE_TTL_MS)
      // 扫描只是兜底维护，不应单独阻止 sidecar 退出。
      timer.unref()
      return () => {
        // 只停止后续 tick；已在执行的一次扫描会跑完，写入错误由上面的 catch 上报。
        clearInterval(timer)
      }
    },
    invocations: {
      lastFor: (runId) => {
        const invocationId = invocationIds.get(runId) ?? null
        invocationIds.delete(runId)
        return invocationId
      }
    },
    listAgentDefinitions: () => createAgentDefinitionDebugMetadata(definitions, sideEffectOf)
  }
}
