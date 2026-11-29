import type Database from 'better-sqlite3'
import { newId, targetRequirementsSchema } from '@agent2live/contracts'
import { createLogger } from '@agent2live/logging'
import type { Clock } from './clock'
import type { EventStore } from '../events/store'
import type { SecretResolver } from './secret-resolver'
import type { JobDefinition } from '../jobs/types'
import { BlobStore } from './blobs'
import { AssetService } from './assets'
import { AuditService } from './audit'
import { IdempotencyService } from './idempotency'
import { ProviderConnectionService } from './provider-connections'
import { ProviderModelsService } from './provider-models'
import { ProviderRegistry } from './provider-registry'
import { ProviderInvocationService } from './provider-invocations'
import { ProviderProbeService } from './provider-probes'
import { CharacterService } from './characters'
import { CharacterBriefService } from './character-briefs'
import { ProjectService } from './projects'
import { ProjectTreeService } from './project-tree'
import { PromptSubmissionRepository } from './prompt-submissions'
import { PromptVersionService } from './prompt-versions'
import { PromptDraftService } from './prompt-drafts'
import { PromptInputService } from './prompt-inputs'
import { PromptReverseService } from './prompt-reverse'
import { PromptSuggestionService } from './prompt-suggestions'
import { PromptSyncService } from './prompt-sync'
import { ArtVersionService } from './art-versions'
import { GenerationService } from './generations'
import { ForkService } from './forks'
import { BackupService } from './backups'
import { createAgentRuntime, createServerBaseVerifier, type AgentRuntimeBundle } from '../agent/adapter'
import { createFileArtifactStore } from '../agent/artifacts'
import { createStdioMcpClientFactory } from '../mcp/client'
import { createToolSourceService } from '../mcp/tool-source'
import { createDiskSkillStore, type DiskSkillStore } from '../skills/store'
import { createMacSandboxManager } from '../sandbox/manager'
import { JobEngine } from '../jobs/engine'
import { createPromptReverseJob, PROMPT_REVERSE_JOB_TYPE } from '../jobs/prompt-reverse'
import { createPromptSuggestionJob, PROMPT_SUGGESTION_JOB_TYPE } from '../jobs/prompt-suggestion'
import { createPromptSyncJob, PROMPT_SYNC_JOB_TYPE } from '../jobs/prompt-sync'
import { createImageGenerationJob, IMAGE_GENERATION_JOB_TYPE } from '../jobs/image-generation'
import { createCharacterBackupJob, BACKUP_JOB_TYPE } from '../jobs/character-backup'
import {
  createPreparationObserveCallback,
  createPreparationToolHandles,
  type InspectCallback
} from '../agent/tools/live2d-preparation'
import { createLayerToolHandles, type ImportPsdCallback } from '../agent/tools/live2d-layers'
import { createLive2DHostDomain } from '../live2d/agent-domain'
import { createLayerDocumentCandidate, layerCandidatePsdFromAsset } from '../live2d/layers/layer-document'
import { Live2DLayerImportService } from '../live2d/layers/layer-imports'
import { PsdAssetService, type PsdParse } from '../live2d/layers/psd-assets'
import { runScriptAudit, toScriptAuditToolResult } from '../live2d/preparation/audit-script'
import { Live2DPreparationService } from '../live2d/preparation/audit-service'
import { PreparationPlannerService } from '../live2d/preparation/planner'
import { ReadyArtService } from '../live2d/preparation/ready-art'
import { createReadyArtGenerateCallback } from '../live2d/preparation/ready-art-provider'
import { AppError } from '../errors'
import { Live2DBuildService } from '../live2d/builds'
import { Live2DDocumentService } from '../live2d/documents'
import { Live2DEditRunService } from '../live2d/edit-runs'
import { Live2DProjectService } from '../live2d/projects'
import { withEvents } from './events-buffer'

export interface ServiceDeps {
  db: Database.Database
  dataDir: string
  events: EventStore
  clock: Clock
  secrets: SecretResolver
  workerId?: string
  maxBackupBytes?: number
  jobHandlers?: ReadonlyMap<string, JobDefinition>
  /** PSD 解析入口；生产使用隔离 worker，测试可注入进程内解析器。 */
  psdParse?: PsdParse
}

export interface Services {
  blobs: BlobStore
  assets: AssetService
  audit: AuditService
  idempotency: IdempotencyService
  secrets: SecretResolver
  providerConnections: ProviderConnectionService
  providerModels: ProviderModelsService
  providerRegistry: ProviderRegistry
  providerInvocations: ProviderInvocationService
  providerProbes: ProviderProbeService
  characters: CharacterService
  briefs: CharacterBriefService
  projects: ProjectService
  projectTree: ProjectTreeService
  submissions: PromptSubmissionRepository
  versions: PromptVersionService
  drafts: PromptDraftService
  inputs: PromptInputService
  reverse: PromptReverseService
  suggestions: PromptSuggestionService
  promptSync: PromptSyncService
  artVersions: ArtVersionService
  generations: GenerationService
  forks: ForkService
  backups: BackupService
  skills: DiskSkillStore
  agent: AgentRuntimeBundle
  jobs: JobEngine
  live2dBuilds: Live2DBuildService
  live2dDocuments: Live2DDocumentService
  live2dEditRuns: Live2DEditRunService
  live2dLayerImports: Live2DLayerImportService
  live2dPreparation: Live2DPreparationService
  live2dPreparationPlanner: PreparationPlannerService
  live2dReadyArt: ReadyArtService
  live2dPsdAssets: PsdAssetService
  live2dProjects: Live2DProjectService
  withEvents: typeof withEvents
}

export function createServices(deps: ServiceDeps): Services {
  const { db, clock, events, secrets } = deps
  const blobs = new BlobStore(deps.dataDir)
  const audit = new AuditService(db, clock)
  const idempotency = new IdempotencyService(db, clock)
  const assets = new AssetService({ db, blobs, events, audit, clock })
  const providerConnections = new ProviderConnectionService({ db, events, audit, clock })
  const providerModels = new ProviderModelsService({
    connections: providerConnections,
    secrets
  })
  const providerRegistry = new ProviderRegistry(providerConnections, secrets)
  const providerInvocations = new ProviderInvocationService(db, clock)
  const providerProbes = new ProviderProbeService({
    connections: providerConnections,
    registry: providerRegistry,
    clock
  })
  const characters = new CharacterService({ db, clock, events, audit })
  const briefs = new CharacterBriefService({ db, clock, events, audit })
  const projects = new ProjectService({ db, clock, events, audit })
  const projectTree = new ProjectTreeService({ db, projects })
  const submissions = new PromptSubmissionRepository(db)
  const versions = new PromptVersionService(db)
  const drafts = new PromptDraftService({
    db,
    clock,
    events,
    audit,
    projects,
    versions,
    submissions,
    briefs
  })
  const inputs = new PromptInputService({
    db,
    assets,
    briefs,
    drafts,
    projects,
    clock,
    events,
    audit,
    submissions
  })
  const artifacts = createFileArtifactStore({ dataDir: deps.dataDir, clock })
  const ids = { next: (kind: Parameters<typeof newId>[0]) => newId(kind) }
  // 沙箱管理器与运行时共享同一 artifact 存储：证据 artifact 与运行快照落在同一内容寻址空间。
  const sandbox = createMacSandboxManager({
    dataDir: deps.dataDir,
    db,
    clock,
    assets,
    ids,
    artifacts
  })
  const skills = createDiskSkillStore({ dataDir: deps.dataDir, db, clock, ids })
  // 外部工具来源与运行时共用同一数据库和 secret 解析器：持久化配置只保存引用，
  // 连接前才解析成子进程环境，工具调用统一经来源服务的批准与 hash 校验。
  const toolSourceLog = createLogger({ level: process.env.LOG_LEVEL ?? 'info' })
  const toolSource = createToolSourceService({
    db,
    clock,
    ids,
    clients: createStdioMcpClientFactory(),
    secrets,
    logger: {
      warn(event, fields) {
        toolSourceLog.warn(fields, event)
      }
    }
  })
  // 文档服务只依赖库、时钟、审计和事件，先于运行时构造，让 Live2D 领域注册只读快照解析。
  const live2dProjects = new Live2DProjectService({ db, clock, audit, events })
  const live2dDocuments = new Live2DDocumentService({ db, clock, audit, events })
  // PSD 资产登记与解析是导入与 See-through 的共用入口；解析失败只影响本次导入。
  const live2dPsdAssets = new PsdAssetService({
    db,
    blobs,
    assets,
    clock,
    ...(deps.psdParse === undefined ? {} : { parse: deps.psdParse })
  })
  // 工具允许的主体资产包含来源 ArtVersion 的 artwork；版本行由外键保证存在，缺失按作用域无效处理。
  const live2dSourceArtwork = db.prepare(
    `select av.artwork_asset_id as artworkAssetId
     from live2d_project_versions lpv
     join art_versions av on av.id = lpv.source_art_version_id
     where lpv.id = ?`
  )
  const sourceArtworkAssetId = (projectVersionId: string): string => {
    const row = live2dSourceArtwork.get(projectVersionId) as { artworkAssetId: string } | undefined
    if (!row) throw new Error(`live2d project version ${projectVersionId} has no source artwork`)
    return row.artworkAssetId
  }
  // 检查回调只负责装配冻结文档的目标与主体字节；文档、版本和资产一致性已由工具作用域校验。
  const inspectPreparation: InspectCallback = async (input) => {
    const preparation = live2dDocuments
      .listVersionDocuments(input.projectVersionId)
      .find((document) => document.kind === 'preparation')
    const target = targetRequirementsSchema.safeParse(preparation?.state.target)
    if (!target.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'preparation target missing' })
    }
    const { bytes } = assets.openContent(input.subjectAssetId)
    return toScriptAuditToolResult(await runScriptAudit({ assetBytes: bytes, target: target.data }))
  }
  // 视觉裁剪只读取已上传主体并落有界局部图资产，不经过任何模型调用。
  const observePreparation = createPreparationObserveCallback({ assets })
  // 图像生成在运行内解析启用的图像连接，并以来源立绘作为身份参考入库。
  const generatePreparation = createReadyArtGenerateCallback({
    documents: live2dDocuments,
    assets,
    connections: providerConnections,
    registry: providerRegistry,
    sourceArtworkAssetId
  })
  const live2dPreparationTools = createPreparationToolHandles({
    documents: live2dDocuments,
    sourceArtworkAssetId,
    inspect: inspectPreparation,
    observe: observePreparation,
    generate: generatePreparation
  })
  // PSD 导入只消费已登记的解析元数据与预览引用，重新解析或重新落预览都不在运行回调内发生。
  const importPsd: ImportPsdCallback = (input) => {
    const asset = live2dPsdAssets.get(input.psdAssetId)
    return createLayerDocumentCandidate({
      parsedPsd: layerCandidatePsdFromAsset(asset),
      sourceKind: 'psd_import',
      sourceAssetId: asset.id
    })
  }
  const live2dLayerTools = createLayerToolHandles({
    documents: live2dDocuments,
    psdAssets: live2dPsdAssets,
    importPsd
  })
  const live2dDomain = createLive2DHostDomain({
    documents: live2dDocuments,
    tools: [...live2dPreparationTools, ...live2dLayerTools]
  })
  const agent = createAgentRuntime({
    db,
    dataDir: deps.dataDir,
    services: { providerRegistry, providerConnections, providerInvocations, assets },
    clock,
    sandbox,
    artifacts,
    ids,
    skillStore: skills,
    baseVerifier: createServerBaseVerifier({ drafts }),
    toolSource,
    audit,
    domains: [live2dDomain]
  })
  const reverse = new PromptReverseService({
    db,
    clock,
    drafts,
    submissions,
    briefs,
    connections: providerConnections,
    audit,
    events,
    agent
  })
  const suggestions = new PromptSuggestionService({
    db,
    clock,
    projects,
    versions,
    drafts,
    submissions,
    briefs,
    connections: providerConnections,
    registry: providerRegistry,
    invocations: providerInvocations,
    audit,
    events
  })
  const promptSync = new PromptSyncService({
    db,
    clock,
    projects,
    drafts,
    submissions,
    briefs,
    connections: providerConnections,
    registry: providerRegistry,
    invocations: providerInvocations,
    audit
  })
  const artVersions = new ArtVersionService({
    db,
    clock,
    projects,
    promptVersions: versions,
    assets,
    audit,
    events
  })
  const generations = new GenerationService({
    db,
    clock,
    projects,
    versions,
    artVersions,
    assets,
    connections: providerConnections,
    registry: providerRegistry,
    invocations: providerInvocations,
    audit,
    events
  })
  const forks = new ForkService({
    db,
    clock,
    projects,
    promptVersions: versions,
    artVersions,
    assets,
    audit,
    events
  })
  // 候选接受复用文档服务的编辑链；Agent 运行只经 harness 读取，不持有第二套运行表访问。
  const live2dEditRuns = new Live2DEditRunService({
    db,
    clock,
    audit,
    events,
    documents: live2dDocuments,
    agentRuns: agent.harness
  })
  // PSD 导入运行同样经共享 Harness 执行；候选收尾与崩溃对账在宿主侧完成。
  const live2dLayerImports = new Live2DLayerImportService({
    db,
    clock,
    documents: live2dDocuments,
    projects: live2dProjects,
    editRuns: live2dEditRuns,
    psdAssets: live2dPsdAssets,
    agent: agent.harness
  })
  void live2dLayerImports.reconcile().catch((error: unknown) => {
    console.error('live2d layer import reconcile failed', error)
  })
  // 审计服务只把运行创建交给共享 Harness，收尾与启动对账都在宿主侧完成。
  const live2dPreparation = new Live2DPreparationService({
    db,
    clock,
    audit,
    events,
    documents: live2dDocuments,
    projects: live2dProjects,
    assets,
    connections: providerConnections,
    agent: agent.harness,
    runScriptAudit
  })
  // 上次进程可能在运行已结束后退出；对账在就绪前异步推进，失败不阻断服务启动。
  void live2dPreparation.reconcile().catch((error: unknown) => {
    console.error('live2d preparation reconcile failed', error)
  })
  // 规划与生成都只经共享 Harness 创建运行；服务本身不接触 Provider 调用循环。
  const live2dPreparationPlanner = new PreparationPlannerService({
    db,
    clock,
    audit,
    events,
    documents: live2dDocuments,
    editRuns: live2dEditRuns,
    projects: live2dProjects,
    connections: providerConnections,
    agent: agent.harness
  })
  const live2dReadyArt = new ReadyArtService({
    db,
    clock,
    documents: live2dDocuments,
    projects: live2dProjects,
    editRuns: live2dEditRuns,
    assets,
    connections: providerConnections,
    agent: agent.harness,
    preparation: live2dPreparation
  })
  // 已完成但候选未落库的生成运行在启动后补齐；失败只记录，不阻断服务启动。
  void live2dReadyArt.reconcile().catch((error: unknown) => {
    console.error('live2d ready-art reconcile failed', error)
  })
  const live2dBuilds = new Live2DBuildService({ db, clock, audit, events })
  const backups = new BackupService({
    db,
    dataDir: deps.dataDir,
    blobs,
    clock,
    audit,
    events,
    ...(deps.maxBackupBytes === undefined ? {} : { maxBytes: deps.maxBackupBytes })
  })

  const handlers = new Map<string, JobDefinition>(deps.jobHandlers ?? [])
  handlers.set(PROMPT_REVERSE_JOB_TYPE, createPromptReverseJob(reverse))
  handlers.set(PROMPT_SUGGESTION_JOB_TYPE, createPromptSuggestionJob(suggestions))
  handlers.set(PROMPT_SYNC_JOB_TYPE, createPromptSyncJob(promptSync))
  handlers.set(IMAGE_GENERATION_JOB_TYPE, createImageGenerationJob(generations))
  handlers.set(BACKUP_JOB_TYPE, createCharacterBackupJob(backups))
  const jobs = new JobEngine({
    db,
    clock,
    events,
    workerId: deps.workerId ?? 'sidecar',
    handlers
  })

  return {
    blobs,
    assets,
    audit,
    idempotency,
    secrets,
    providerConnections,
    providerModels,
    providerRegistry,
    providerInvocations,
    providerProbes,
    characters,
    briefs,
    projects,
    projectTree,
    submissions,
    versions,
    drafts,
    inputs,
    reverse,
    suggestions,
    promptSync,
    artVersions,
    generations,
    forks,
    backups,
    skills,
    agent,
    jobs,
    live2dBuilds,
    live2dDocuments,
    live2dEditRuns,
    live2dLayerImports,
    live2dPreparation,
    live2dPreparationPlanner,
    live2dReadyArt,
    live2dPsdAssets,
    live2dProjects,
    withEvents
  }
}
