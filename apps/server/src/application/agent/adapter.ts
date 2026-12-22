import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import {
  newId,
  sha256Hex,
  type AgentDefinitionDebugDto,
  type PermissionCapability,
  type PermissionDecision
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  HARNESS_BUILTIN_TOOL_IDS,
  LEASE_TTL_MS,
  createAgentHarness,
  createSandboxTools,
  toolSideEffects,
  type AgentBaseVerifier,
  type AgentDefinition,
  type AgentHarness,
  type AgentRunRecord,
  type AgentToolGateway,
  type ArtifactStore,
  type HarnessDeps,
  type Clock,
  type IdGenerator,
  type MediaResolver,
  type SandboxBackend,
  type SkillStore,
  type SnapshotProvider,
  type ToolErrorNormalizer,
  type ToolHandle,
  type ToolHook,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import { ProviderError } from '@agent2live/providers'
import type { AgentDomainRegistration, AgentInvocationTracker } from '../../platform/agent/contracts'
import { PET_BASIC_TOOLS } from '../tools/basic-tools'
import { AppError } from '../../platform/errors'
import type { AssetService } from '../../platform/services/assets'
import type { AuditService } from '../../platform/services/audit'
import type { PromptDraftService } from '../../domains/prompt'
import { registerApprovedMcpTools } from '../mcp/register'
import type { ToolSourceService, ToolSourceSyncResult } from '../mcp/tool-server'
import { createFileArtifactStore } from './artifacts'
import { createAgentStore } from './store'
import { createServerProviderGateway, type AgentRuntimeServices } from './gateway-provider'
import { createAgentDefinitionDebugMetadata } from './definition-metadata'
import { assertValidAgentCatalog, collectAgentDefinitions } from './catalog'
import { sweepInterruptedRuns } from './sweep'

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

/** 从 run 所属领域的冻结上下文解析用户输入正文；未注册或没有用户输入时返回 null。 */
function extractDomainUserMessage(
  domainByScopeKind: ReadonlyMap<string, AgentDomainRegistration>,
  run: AgentRunRecord
): string | null {
  const domain = domainByScopeKind.get(run.scope.kind)
  const context = run.context
  if (
    domain?.extractUserMessage === undefined ||
    typeof context !== 'object' ||
    context === null ||
    Array.isArray(context)
  ) {
    return null
  }
  return domain.extractUserMessage(context as Record<string, unknown>)
}

/** 按 scope 种类分派基底重验；未注册的种类回落到宿主注入的验证器。 */
function createDomainBaseVerifier(
  domainByScopeKind: ReadonlyMap<string, AgentDomainRegistration>,
  fallback: AgentBaseVerifier | undefined
): AgentBaseVerifier {
  return {
    async verify(scope, recorded) {
      const domain = domainByScopeKind.get(scope.kind)
      if (domain) return domain.verifyBase(scope.id, recorded)
      return fallback ? fallback.verify(scope, recorded) : []
    }
  }
}

function createPipelineHostResolver(
  domainByScopeKind: ReadonlyMap<string, AgentDomainRegistration>
): NonNullable<HarnessDeps['pipelineHost']> {
  return async ({ run, snapshot }) => {
    const domain = domainByScopeKind.get(run.scope.kind)
    return domain?.pipelineHost ? await domain.pipelineHost({ runId: run.id, snapshot }) : {}
  }
}

interface DebugLogger {
  debug(obj: Record<string, unknown>, msg: string): void
}

/** 宿主工具钩子只记录执行事实，不读取输入/输出正文。 */
function createHostToolHooks(logger: DebugLogger | undefined): ToolHook[] {
  if (!logger) return []
  return [
    {
      async postExecute(call, context) {
        logger.debug(
          {
            toolId: call.toolId,
            runId: context.runId,
            callId: context.callId,
            ok: call.outcome.ok
          },
          'agent tool executed'
        )
      }
    }
  ]
}

/** 宿主业务错误与 Provider 错误在这里归一化为运行时错误，保留稳定错误码与结构化 details。 */
export const normalizeAgentToolError: ToolErrorNormalizer = (error) => {
  if (error instanceof AppError) return new AgentRuntimeError(error.code, error.details)
  if (error instanceof ProviderError) {
    return new AgentRuntimeError(error.code, {
      detail: error.message,
      ...(error.providerStatus === null ? {} : { providerStatus: error.providerStatus }),
      ...(error.providerCode === null ? {} : { providerCode: error.providerCode }),
      ...(error.providerMessage === null ? {} : { providerMessage: error.providerMessage })
    })
  }
  return null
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
const HARNESS_INJECTED_TOOL_IDS = HARNESS_BUILTIN_TOOL_IDS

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
function indexAgentDomains(
  domains: readonly AgentDomainRegistration[]
): Map<string, AgentDomainRegistration> {
  const byKind = new Map<string, AgentDomainRegistration>()
  for (const domain of domains) {
    if (byKind.has(domain.scopeKind)) {
      throw new Error(`duplicate agent scope kind: ${domain.scopeKind}`)
    }
    byKind.set(domain.scopeKind, domain)
  }
  return byKind
}

// 外部错误可能携带连接参数，日志只保留稳定错误码。
const failureCode = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code.slice(0, 64)
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

function replaceMcpHandles(current: ToolHandle[], next: ToolHandle[], serverIds?: readonly string[]) {
  const retained = serverIds ? current.filter((handle) => !serverIds.includes(handle.id.split('.')[1]!)) : []
  current.splice(0, current.length, ...retained, ...next)
}

function createToolGateway(
  list: AgentToolGateway['list'],
  source: ToolSourceService | null,
  sync: (ids: readonly string[]) => Promise<ToolSourceSyncResult[]>,
  ensureReady: () => Promise<void>
): AgentToolGateway {
  return {
    list,
    async ready(serverIds) {
      // 内置来源按需发现，不等待其他引擎编译或用户导入的外部服务连接。
      if (!serverIds?.length || !serverIds.every((id) => source?.isBuiltin?.(id))) return ensureReady()
      const handles = list()
      const missing = serverIds.filter((id) => !handles.some((handle) => handle.id.startsWith(`mcp.${id}.`)))
      if (missing.length) await sync(missing)
    }
  }
}

export function createAgentRuntime(input: {
  db: Database.Database
  dataDir: string
  services: AgentRuntimeServices
  clock: Clock
  sandbox: SandboxBackend
  ids?: IdGenerator
  artifacts?: ArtifactStore
  baseVerifier?: AgentBaseVerifier
  /** 宿主按能力读取权限策略；缺省时不启用 capability 判定。 */
  permissionResolver?: (capability: PermissionCapability) => PermissionDecision
  /** Skill 版本来源；缺省时绑定 Skill 的 run 在加载阶段按 SKILL_INVALID 审计。 */
  skillStore?: SkillStore
  /** 外部 MCP 工具来源；缺省时运行期没有外部工具。 */
  toolSource?: ToolSourceService
  /** 注册阶段跳过事件的目标；缺省时只通过同步/注册结果暴露。 */
  audit?: Pick<AuditService, 'append'>
  /** worker 标识；缺省按进程 pid 与随机后缀生成，测试可注入固定值。 */
  ownerId?: string
  logger?: DebugLogger
  /** 宿主完成守卫：在最终输出交付前执行，缺失时沿用现有定义与 pipeline 校验。 */
  completionGuard?: HarnessDeps['completionGuard']
  /** 按 scope 种类注册的领域扩展：定义、工具、快照解析与基底重验追加到同一运行时。 */
  domains?: readonly AgentDomainRegistration[]
  /**
   * 宿主动态扩展工具；传入函数时每次编译工具集都会重新读取当前版本。
   * 只暴露当前版本，历史版本由 run-scoped registry 恢复。
   */
  toolFilter?: HarnessDeps['toolFilter']
  approvalPreviews?: Map<string, string>
  extraTools?: readonly ToolHandle[] | (() => readonly ToolHandle[])
}): AgentRuntimeBundle {
  const domains = input.domains ?? []
  const domainByScopeKind = indexAgentDomains(domains)
  const store = createAgentStore({ db: input.db, clock: input.clock })
  const ownerId = input.ownerId ?? `${process.pid}:${randomUUID()}`
  const artifacts = input.artifacts ?? createFileArtifactStore({ dataDir: input.dataDir, clock: input.clock })
  const definitions: AgentDefinition[] = collectAgentDefinitions(domains)
  const ids = input.ids ?? { next: (kind) => newId(kind) }
  const invocationIds = new Map<string, string>()
  const toolSource = input.toolSource ?? null
  // 运行期只有宿主注册的执行工具；启动同步会替换外部工具集合，句柄始终从同一列表派生。
  const { hostToolHandles, toolIds } = hostTools(input.sandbox, domains)
  const extraToolsSource = input.extraTools
  const readExtraTools =
    typeof extraToolsSource === 'function'
      ? extraToolsSource
      : (): readonly ToolHandle[] => extraToolsSource ?? []
  const listHostToolHandles = (): readonly ToolHandle[] => {
    const current: ToolHandle[] = [...hostToolHandles]
    const ids = new Set(toolIds)
    for (const tool of readExtraTools()) {
      if (ids.has(tool.id)) throw new Error(`duplicate agent tool id: ${tool.id}`)
      ids.add(tool.id)
      current.push(tool)
    }
    return current
  }
  // 目录自洽在这里校验：重名、id 与版本格式、子定义闭环、派发与 Skill 工具的前提。
  // 工具绑定需要全量域集合，由组合根在装齐所有域之后另行校验。
  assertValidAgentCatalog({ definitions })
  const externalToolHandles: ToolHandle[] = []
  const listToolHandles = (): readonly ToolHandle[] => [...listHostToolHandles(), ...externalToolHandles]
  let initialToolSourceReady: Promise<void> | null = null
  // 中断扫描可能先于后台来源同步完成；每次按当前列表解析，注册后的调用即可按外部副作用分类。
  const sideEffectOf = (toolId: string): ToolSideEffect | null => toolSideEffects(listToolHandles())(toolId)
  /**
   * 同步持久化来源并重建外部工具集合。同步失败仍按数据库中的已批准记录注册，
   * 让上次进程留下的批准在来源暂时不可用时保持可解析；下一次同步再收敛状态。
   */
  async function runToolSourceSync(serverIds?: readonly string[]): Promise<ToolSourceSyncResult[]> {
    if (!toolSource) return []
    let results: ToolSourceSyncResult[]
    try {
      results = await toolSource.syncStored(serverIds)
    } catch (error) {
      console.error('mcp tool source sync failed', { code: failureCode(error) })
      results = []
    }
    const nextHandles: ToolHandle[] = []
    await registerApprovedMcpTools({
      ...(serverIds ? { serverIds } : {}),
      toolSource,
      registry: { register: (handle) => nextHandles.push(handle) },
      clock: input.clock,
      artifacts,
      ...(input.audit === undefined ? {} : { audit: input.audit })
    })
    replaceMcpHandles(externalToolHandles, nextHandles, serverIds)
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
      .then((results) => {
        // 内置服务可能正在编译或启动。下一轮按需重试，避免首次失败一直隐藏工具。
        if (
          results.some((result) => result.status === 'unavailable' && toolSource.isBuiltin?.(result.serverId))
        )
          initialToolSourceReady = null
      })
      .catch((error: unknown) => {
        // 初次注册失败不能永久污染 ready；下次引用 MCP 的 run 可重试同步。
        initialToolSourceReady = null
        throw error
      })
    return initialToolSourceReady
  }
  const toolGateway = createToolGateway(
    listToolHandles,
    toolSource,
    runToolSourceSync,
    ensureToolSourcesReady
  )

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
    },
    freezeChildContext(input) {
      const domain = domainByScopeKind.get(input.scope.kind)
      return domain?.freezeChildContext === undefined
        ? input.childContext
        : domain.freezeChildContext(input.parentContext, input.childContext)
    }
  }
  const fallbackBaseVerifier = input.baseVerifier
  const baseVerifier = createDomainBaseVerifier(domainByScopeKind, fallbackBaseVerifier)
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
    ...(input.toolFilter ? { toolFilter: input.toolFilter } : {}),
    ...(input.approvalPreviews ? { approvalPreviews: input.approvalPreviews } : {}),
    ownerId,
    toolHooks: createHostToolHooks(input.logger),
    toolErrorNormalizer: normalizeAgentToolError,
    pipelineHost: createPipelineHostResolver(domainByScopeKind),
    sessionUserMessageResolver: (run: AgentRunRecord) => extractDomainUserMessage(domainByScopeKind, run),
    ...(input.permissionResolver === undefined ? {} : { permissionResolver: input.permissionResolver }),
    ...(input.completionGuard === undefined ? {} : { completionGuard: input.completionGuard }),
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
        startupLeaseInterpretation: 'treatAsStale'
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
          startupLeaseInterpretation: 'treatAsActive'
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
    listAgentDefinitions: () =>
      createAgentDefinitionDebugMetadata(definitions, sideEffectOf, externalToolHandles)
  }
}

function hostTools(sandbox: SandboxBackend, domains: readonly AgentDomainRegistration[]) {
  const sandboxTools = createSandboxTools(sandbox)
  const hostToolHandles: ToolHandle[] = [...sandboxTools, ...PET_BASIC_TOOLS.map(({ handle }) => handle)]
  const toolIds = new Set<string>([...hostToolHandles.map((tool) => tool.id), ...HARNESS_INJECTED_TOOL_IDS])
  for (const domain of domains) {
    for (const tool of domain.tools) {
      if (toolIds.has(tool.id)) throw new Error(`duplicate agent tool id: ${tool.id}`)
      toolIds.add(tool.id)
      hostToolHandles.push(tool)
    }
  }
  return { hostToolHandles, toolIds }
}
