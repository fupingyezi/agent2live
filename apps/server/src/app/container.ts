import { join } from 'node:path'
import type Database from 'better-sqlite3'
import {
  LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES,
  LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
  hashCanonical,
  isId,
  live2dLayerDecompositionSchema,
  live2dLayerDocumentStateSchema,
  newId,
  targetRequirementsSchema
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  HARNESS_BUILTIN_TOOL_IDS,
  SANDBOX_APPEND_SCRIPT_TOOL_ID,
  SANDBOX_EXECUTE_TOOL_ID,
  SKILL_TOOL_IDS,
  type SandboxBackend,
  type SkillStore
} from '@agent2live/agent-runtime'
import { createLogger } from '@agent2live/logging'
import type { Clock } from '../platform/services/clock'
import type { EventStore } from '../platform/events/store'
import type { SecretResolver } from '../platform/services/secret-resolver'
import type { JobDefinition } from '../platform/jobs/types'
import { BlobStore } from '../platform/services/blobs'
import { AssetService } from '../platform/services/assets'
import { AuditService } from '../platform/services/audit'
import { IdempotencyService } from '../platform/services/idempotency'
import { ProviderConnectionService } from '../domains/provider'
import { ProviderModelsService } from '../domains/provider'
import { ProviderRegistry } from '../domains/provider'
import { ProviderInvocationService } from '../domains/provider'
import { ProviderProbeService } from '../domains/provider'
import { CharacterService } from '../domains/character'
import { CharacterBriefService } from '../domains/character'
import { ProjectService } from '../domains/character'
import { ProjectTreeService } from '../domains/character'
import {
  PromptDraftService,
  PromptInputService,
  PromptSubmissionRepository,
  PromptSuggestionService,
  PromptSyncService,
  PromptVersionService
} from '../domains/prompt'
import { BackupService } from '../domains/character'
import {
  ArtVersionService,
  ArtworkAgentService,
  ForkService,
  GenerationService,
  PromptReverseService,
  createArtworkHostDomain,
  createArtworkImageGenerationTool
} from '../domains/artwork'
import {
  createAgentRuntime,
  createServerBaseVerifier,
  type AgentRuntimeBundle
} from '../application/agent/adapter'
import { assertValidAgentCatalog, collectAgentDefinitions } from '../application/agent/catalog'
import { createFileArtifactStore } from '../application/agent/artifacts'
import { PET_BUILTIN_AGENTS } from '../application/agent/builtins'
import { createExternalAgentService, type ExternalAgentService } from '../application/agent/external-agents'
import { PET_BASIC_TOOL_IDS } from '../application/tools/basic-tools'
import { utilitiesSource } from '../application/tools/utilities'
import { createMcpClientFactory } from '../application/mcp/client'
import {
  createToolSourceService,
  type BuiltinMcpSource,
  type ToolSourceIds
} from '../application/mcp/tool-server'
import { createDiskSkillStore, type DiskSkillStore } from '../application/skills/store'
import { createSkillInstaller, type SkillInstaller } from '../application/skills/installer'
import { FileGrantService } from '../platform/services/file-grants'
import { createFileTools } from '../application/tools/files'
import { createWebResearch } from '../application/tools/web'
import { createToolSettings } from '../application/tools/tool-settings'
import { UserTaskService, USER_TASK_JOB_TYPE } from '../application/tools/user-tasks'
import { createUserTaskTools } from '../application/tools/user-task-tools'
import { createMacSandboxManager } from '../application/sandbox/manager'
import { createExtensionManagementService, type ExtensionManagementService } from '../application/extensions'
import { createCustomToolService, type CustomToolService } from '../application/extensions/custom-tools'
import { createMcpImportService, type McpImportService } from '../application/extensions/mcp-imports'
import {
  createAboutService,
  createPermissionPolicyService,
  type AboutService,
  type PermissionPolicyService
} from '../application/system-management'
import { JobEngine } from '../platform/jobs/engine'
import { createCharacterBackupJob, BACKUP_JOB_TYPE } from '../domains/character'
import {
  BoardGenerationService,
  BoardPromptService,
  createBoardGenerateCallback,
  createFakeBinder,
  createFakeRigPreview,
  confirmationForState,
  createLayerAgentToolHandles,
  createLayerAssetGenerateCallback,
  createLayerDocumentCandidate,
  createLayerImportToolHandles,
  createLayerProposalValidator,
  createLive2DBuildJob,
  createLive2DHostDomain,
  createPreparationBoardToolHandles,
  createPreparationObserveCallback,
  createPreparationToolHandles,
  createLocalPsd2LiveBinder,
  createPsd2LiveRuntime,
  createReadyArtGenerateCallback,
  createRigAgentToolHandles,
  createSeeThroughProvider,
  ExternalModelImportService,
  layerCandidatePsdFromAsset,
  FacialExpressionResultService,
  FacialPartsService,
  LayerAgentAdapter,
  LayerAgentService,
  LayerStateAdapter,
  LayerPreviewService,
  Live2DBuildJobService,
  Live2DBuildService,
  Live2DDocumentService,
  Live2DEditRunService,
  Live2DLayerImportService,
  Live2DPreparationService,
  LIVE2D_MODEL_BUILD_JOB_TYPE,
  Live2DProjectService,
  ModelBundleStore,
  ModelImportSessionService,
  ModelPreviewService,
  preparationLayerArtAssetId,
  PreparationPlannerService,
  Psd2LiveWorkerManager,
  PsdAssetService,
  ReadyArtService,
  resolveFakeBinderConfig,
  resolveSeeThroughParameters,
  resolveSeeThroughProviderConfig,
  RigAgentAdapter,
  RigAgentService,
  runScriptAudit,
  seeThroughConfiguredModes,
  seeThroughProviderConfigFromEnv,
  SeeThroughService,
  toScriptAuditToolResult,
  type BinderAdapter,
  type DecomposeCallback,
  type ImportPsdCallback,
  type InspectCallback,
  type PsdParse,
  type RigPreviewAdapter,
  type SeeThroughProviderConfig,
  type SeeThroughProviderFactory,
  type SeeThroughRemoteProviderMode
} from '../domains/live2d'
import {
  createPetHostDomain,
  createPetMemoryExtractJob,
  ExternalTaskService,
  type ExternalTaskServiceDeps,
  PetChatService,
  PetLaunchService,
  PetMemoryExtractService,
  PetMemoryService,
  PET_MEMORY_EXTRACT_JOB_TYPE,
  PetModelImportService,
  PetService
} from '../domains/pet'
import { AppError } from '../platform/errors'
import { withEvents } from '../platform/services/events-buffer'

type CatalogIssue = { code: string; definitionId: string; detail: string }

/** 目录 warning 是非致命项：编排边界弱化但不阻止启动，逐条记录便于事后追查。 */
function warnAgentCatalogIssues(
  log: { warn(fields: Record<string, string>, msg: string): void },
  issues: readonly CatalogIssue[]
): void {
  for (const entry of issues) {
    log.warn(
      { code: entry.code, definitionId: entry.definitionId, detail: entry.detail },
      'agent catalog warning'
    )
  }
}

/** 单机钥匙串只在真正调用远程服务前解析，避免把凭据值写入运行上下文。 */
async function resolveSeeThroughToken(
  secrets: SecretResolver,
  mode: SeeThroughRemoteProviderMode,
  tokenRef: string | undefined
): Promise<string | undefined> {
  if (tokenRef === undefined) return undefined
  try {
    return await secrets.resolve(tokenRef)
  } catch {
    throw new AppError('LIVE2D_DECOMPOSE_UNAVAILABLE', {
      provider: mode,
      reason: 'credential_unavailable'
    })
  }
}

export interface SeeThroughRuntimeOptions {
  /** 测试注入的提供方工厂；缺省按环境变量构造远程适配器。 */
  factory?: SeeThroughProviderFactory
  config?: SeeThroughProviderConfig
  /** 可执行的远程模式；缺省从配置推导，注入工厂且无配置时视为全部可用。 */
  modes?: SeeThroughRemoteProviderMode[]
}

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
  /** 伪 Binder 只用于确定性集成链；默认不读环境，保持生产装配不变。 */
  fakeBinder?: boolean
  /** See-through 运行时可替换提供方与远程配置；token 只来自部署环境。 */
  seeThrough?: SeeThroughRuntimeOptions
  /** 沙箱后端；测试可注入脚本化实现，生产使用平台隔离管理器。 */
  sandbox?: SandboxBackend
  /** Skill 来源；测试可注入内存清单，生产读取数据目录下已安装的版本。 */
  skillStore?: SkillStore
  /** Binder 适配器；测试注入假实现，生产按 PSD2Live 配置启动本地 worker。 */
  binder?: BinderAdapter
  /** 绑定预览适配器；测试注入假实现，生产使用隔离 PSD2Live 工程。 */
  rigPreview?: RigPreviewAdapter
  /** 来源观测状态变化通知；Electron 内运行时用于提醒主进程刷新状态。 */
  notifyHookSourceChanged?: ((source: 'claude' | 'codex') => void) | undefined
  /** 脸部表情新流程开关：独立控制角色板与图层工作台入口；缺省读取环境变量。 */
  facialFeatures?: { board?: boolean; workbench?: boolean } | undefined
}

export interface Services {
  fileGrants: FileGrantService
  webResearch: ReturnType<typeof createWebResearch>
  userTasks: UserTaskService
  toolSettings: ReturnType<typeof createToolSettings>
  blobs: BlobStore
  assets: AssetService
  audit: AuditService
  idempotency: IdempotencyService
  secrets: SecretResolver
  extensions: ExtensionManagementService
  customTools: CustomToolService
  mcpImports: McpImportService
  permissions: PermissionPolicyService
  about: AboutService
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
  skillInstaller: SkillInstaller
  agent: AgentRuntimeBundle
  artworkAgent: ArtworkAgentService
  externalAgents: ExternalAgentService
  jobs: JobEngine
  live2dBuildJobs: Live2DBuildJobService
  live2dBuilds: Live2DBuildService
  live2dModelImports: ExternalModelImportService
  petModelImports: PetModelImportService
  petLaunches: PetLaunchService
  petChat: PetChatService
  petMemories: PetMemoryService
  externalTasks: ExternalTaskService
  pets: PetService
  live2dModelPreviews: ModelPreviewService
  live2dDocuments: Live2DDocumentService
  live2dEditRuns: Live2DEditRunService
  live2dLayerImports: Live2DLayerImportService
  live2dLayerAgent: LayerAgentService
  live2dFacialResults: FacialExpressionResultService
  live2dFacialParts: FacialPartsService
  live2dRigAgent: RigAgentService
  live2dRigPreview: RigPreviewAdapter
  /** 绑定与预览共享的 PSD2Live 进程管理器；关闭时由宿主编排统一回收。 */
  live2dWorkers: Psd2LiveWorkerManager
  live2dPreparation: Live2DPreparationService
  live2dPreparationPlanner: PreparationPlannerService
  live2dReadyArt: ReadyArtService
  live2dBoardPrompt: BoardPromptService
  live2dBoardGeneration: BoardGenerationService
  live2dPsdAssets: PsdAssetService
  live2dProjects: Live2DProjectService
  live2dSeeThrough: SeeThroughService
  withEvents: typeof withEvents
}

const PSD_FAILURE_CODES: ReadonlySet<string> = new Set([
  'LIVE2D_PSD_INVALID',
  'LIVE2D_PSD_LIMIT_EXCEEDED',
  'LIVE2D_PSD_PARSE_FAILED'
])

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 工具边界只保留稳定错误码：把领域错误转成运行时错误，运行终态才能按同一码对账。 */
function asAgentRuntimeError(error: unknown): unknown {
  if (error instanceof AppError) return new AgentRuntimeError(error.code, error.details)
  return error
}

function createLive2DDomain(
  documents: Live2DDocumentService,
  tools: NonNullable<Parameters<typeof createLive2DHostDomain>[0]['tools']>
): ReturnType<typeof createLive2DHostDomain> {
  return createLive2DHostDomain({ documents, tools })
}

function isPsdRejection(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && PSD_FAILURE_CODES.has(code)
}

function validateDomains(
  agentDomains: Parameters<typeof collectAgentDefinitions>[0],
  moreTools: readonly { id: string }[]
) {
  return assertValidAgentCatalog({
    definitions: collectAgentDefinitions(agentDomains),
    toolIds: [
      SANDBOX_APPEND_SCRIPT_TOOL_ID,
      SANDBOX_EXECUTE_TOOL_ID,
      ...HARNESS_BUILTIN_TOOL_IDS,
      ...PET_BASIC_TOOL_IDS,
      ...moreTools.map((tool) => tool.id),
      ...agentDomains.flatMap((domain) => domain.tools.map((tool) => tool.id))
    ],
    skillToolIds: SKILL_TOOL_IDS
  })
}

function createAssistantServices(
  deps: ServiceDeps,
  toolSource: ReturnType<typeof createMcpServices>['toolSource'],
  sandbox: SandboxBackend,
  fileGrants: FileGrantService,
  permissions: PermissionPolicyService,
  idempotency: IdempotencyService
) {
  const { db, clock } = deps
  const webResearch = createWebResearch({ db, toolSource })
  const userTasks = new UserTaskService({ db, clock, idempotency })
  const toolSettings = createToolSettings({
    db,
    files: fileGrants,
    web: webResearch,
    sandbox,
    permission: (key) => permissions.decisionOf(key)
  })
  const moreTools = [...createFileTools(fileGrants), ...webResearch.tools, ...createUserTaskTools(userTasks)]
  return { webResearch, userTasks, toolSettings, moreTools }
}

function createExternalTasks(deps: ExternalTaskServiceDeps): ExternalTaskService {
  return new ExternalTaskService(deps)
}

export function createServices(deps: ServiceDeps): Services {
  const { db, clock, events, secrets } = deps
  const facialFeatures = {
    board: deps.facialFeatures?.board ?? process.env.AGENT2LIVE_LIVE2D_FACIAL_BOARD === '1',
    workbench: deps.facialFeatures?.workbench ?? process.env.AGENT2LIVE_LIVE2D_FACIAL_WORKBENCH === '1'
  }
  // 伪 Binder 与伪预览共享同一开关：两者都在构建/绑定执行时读取黄金模型与本地图片。
  const fakeBinderConfig = resolveFakeBinderConfig(
    deps.fakeBinder === true ? { ...process.env, AGENT2LIVE_FAKE_BINDER: '1' } : process.env
  )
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
  const fileGrants = new FileGrantService()
  const sandbox: SandboxBackend =
    deps.sandbox ??
    createMacSandboxManager({
      fileGrants,
      allowFiles: (id): boolean => toolSettings.enabled(id, 'files'),
      dataDir: deps.dataDir,
      db,
      clock,
      assets,
      ids,
      artifacts
    })
  const skills = createDiskSkillStore({ dataDir: deps.dataDir, db, clock, ids })
  const skillInstaller = createSkillInstaller({ dataDir: deps.dataDir, db, clock })
  const customTools = createCustomToolService({ db, clock, ids, secrets })
  const permissions = createPermissionPolicyService({ db, clock })
  const about = createAboutService({ dataDir: deps.dataDir })
  // 运行期 Skill 来源可与审批账本解耦：测试注入只覆盖加载路径，管理端点仍读数据目录。
  const agentSkillStore = deps.skillStore ?? skills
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
  const generateBoard = createBoardGenerateCallback({
    documents: live2dDocuments,
    assets,
    connections: providerConnections,
    registry: providerRegistry,
    sourceArtworkAssetId,
    facialBoardEnabled: facialFeatures.board
  })
  const live2dBoardTools = createPreparationBoardToolHandles({
    documents: live2dDocuments,
    generate: generateBoard
  })
  // 导入是确定的本地转换：工具执行时直接写图层文档（一条可撤销的手工编辑），不产出候选。
  // 写前按当前基底做 CAS，文档在运行期间被改写时整个运行失败而不是覆盖他人编辑。
  const importPsd: ImportPsdCallback = (input) => {
    const asset = live2dPsdAssets.get(input.psdAssetId)
    const state = createLayerDocumentCandidate({
      parsedPsd: layerCandidatePsdFromAsset(asset),
      sourceKind: 'psd_import',
      sourceAssetId: asset.id
    })
    if (!live2dLayerDocumentStateSchema.safeParse(state).success) {
      throw new Error('imported layer document does not match the layer document schema')
    }
    const document = live2dDocuments.get(input.documentId)
    if (document.kind !== 'layers') {
      throw new Error('layers.import_psd requires a layers document')
    }
    const updated = live2dDocuments.applyEdit(
      document.id,
      { state, source: 'manual', editRunId: null },
      document.rowVersion,
      { requestId: newId('request'), traceId: newId('trace') }
    )
    return state
  }
  const seeThroughConfig = deps.seeThrough?.config ?? seeThroughProviderConfigFromEnv(process.env)
  const seeThroughProviderFactory: SeeThroughProviderFactory =
    deps.seeThrough?.factory ?? ((mode, config) => createSeeThroughProvider(mode, config ?? seeThroughConfig))
  // 测试可注入只为某一种模式服务的工厂；没有显式配置时按工厂能力放行，生产始终按环境配置收窄。
  const seeThroughModes =
    deps.seeThrough?.modes ??
    (deps.seeThrough?.factory !== undefined && deps.seeThrough.config === undefined
      ? [...LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES]
      : seeThroughConfiguredModes(seeThroughConfig))
  // 分解回调只读取准备文档当前接受的分层用立绘；工具作用域已证明该资产与请求一致。
  const decomposeLayers: DecomposeCallback = async (input, context) => {
    try {
      const preparation = live2dDocuments.get(input.preparationDocumentId)
      const accepted = preparationLayerArtAssetId(preparation.state)
      if (preparation.kind !== 'preparation' || accepted !== input.layerReadyArtAssetId) {
        throw new Error('layer-ready art no longer matches the preparation document')
      }
      const { asset, bytes } = assets.openContent(input.layerReadyArtAssetId)
      const resolvedConfig =
        input.providerConfig === undefined
          ? undefined
          : resolveSeeThroughProviderConfig(
              seeThroughConfig,
              input.providerMode,
              input.providerConfig,
              await resolveSeeThroughToken(deps.secrets, input.providerMode, input.providerConfig.tokenRef)
            )
      const provider =
        resolvedConfig === undefined
          ? await seeThroughProviderFactory(input.providerMode)
          : await seeThroughProviderFactory(input.providerMode, resolvedConfig)
      const parameters = resolveSeeThroughParameters(input.parameters)
      const result = await provider.run(
        {
          imageBytes: bytes,
          contentType: asset.mediaType,
          originalName: 'layer-ready-art',
          parameters,
          consentHash: input.consentHash ?? null
        },
        context.signal
      )
      let psd
      try {
        psd = await live2dPsdAssets.ingest({
          bytes: result.psdBytes,
          originalName: 'see-through.psd'
        })
      } catch (error) {
        // 提供方交付的字节必须先通过本地 PSD 解析，任何解析失败都归为输出无效而不是导入错误。
        if (isPsdRejection(error)) {
          throw new AgentRuntimeError('LIVE2D_DECOMPOSE_OUTPUT_INVALID', {
            provider: input.providerMode,
            reason: 'invalid_psd'
          })
        }
        throw error
      }
      const parametersHash = hashCanonical({
        documentId: input.documentId,
        preparationDocumentId: input.preparationDocumentId,
        layerReadyArtAssetId: input.layerReadyArtAssetId,
        providerMode: input.providerMode,
        providerVersion: result.providerVersion,
        ...(resolvedConfig === undefined
          ? {}
          : {
              providerEndpoint:
                (resolvedConfig.worker?.baseUrl ?? resolvedConfig.hf?.spaceUrl ?? null)?.replace(
                  /\/+$/,
                  ''
                ) ?? null
            }),
        parameters,
        consentHash: input.consentHash ?? null
      })
      return live2dLayerDecompositionSchema.parse({
        schemaVersion: LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
        psdAssetId: psd.id,
        providerMode: input.providerMode,
        providerVersion: result.providerVersion,
        ...(result.providerRevision === undefined ? {} : { providerRevision: result.providerRevision }),
        elapsedMs: result.elapsedMs,
        parametersHash,
        warnings: result.warnings,
        candidate: createLayerDocumentCandidate({
          parsedPsd: layerCandidatePsdFromAsset(psd),
          sourceKind: 'see_through',
          sourceAssetId: psd.id
        })
      })
    } catch (error) {
      // 提供方配置、资产读取与入库失败都必须保留 AppError 的稳定码，否则运行只剩通用工具错误。
      throw asAgentRuntimeError(error)
    }
  }
  const live2dLayerTools = createLayerImportToolHandles({
    documents: live2dDocuments,
    psdAssets: live2dPsdAssets,
    importPsd,
    decompose: decomposeLayers
  })
  // 图层助手的预览与新像素生成都是宿主能力：工具只声明输入，Provider 与入库在回调内完成。
  const live2dLayerPreviews = new LayerPreviewService({ assets })
  const generateLayerAsset = createLayerAssetGenerateCallback({
    assets,
    connections: providerConnections,
    registry: providerRegistry
  })
  const live2dLayerProposalValidator = createLayerProposalValidator({ db })
  const live2dLayerAgentTools = createLayerAgentToolHandles({
    documents: live2dDocuments,
    assets,
    previews: live2dLayerPreviews,
    generateAsset: generateLayerAsset,
    validateProposal: live2dLayerProposalValidator,
    facialConfirmation: (documentId, state) =>
      confirmationForState(db, documentId, state)?.confirmation ?? null,
    hasPreparedFacialPart: ({ runId, actionKey }) => {
      const rows = db
        .prepare('select model_ref from asset_provenance where source_ref = ?')
        .all(`live2d-layer-asset:${runId}`) as Array<{ model_ref: string | null }>
      const prefix = `live2d-facial-part@${actionKey}@`
      return rows.some((row) => typeof row.model_ref === 'string' && row.model_ref.startsWith(prefix))
    }
  })
  // 绑定预览在隔离 PSD2Live 工程内完成；生产与构建共用同一 worker 管理器。
  const psd2LiveWorkers = new Psd2LiveWorkerManager()
  const psd2live = createRigRuntime(deps, fakeBinderConfig !== null, {
    documents: live2dDocuments,
    psdAssets: live2dPsdAssets,
    blobs,
    assets,
    workers: psd2LiveWorkers,
    workRoot: join(deps.dataDir, 'live2d-rig-previews')
  })
  const live2dRigPreview: RigPreviewAdapter =
    deps.rigPreview ?? psd2live?.preview ?? createFakeRigPreview({ assets })
  const { toolSourceLog, toolSource, extensions, mcpImports } = createMcpServices(deps, ids, [
    ...(psd2live?.sources ?? []),
    utilitiesSource
  ])
  const live2dRigAgentTools = createRigAgentToolHandles({
    documents: live2dDocuments,
    assets,
    previews: live2dRigPreview
  })
  const live2dDomain = createLive2DDomain(live2dDocuments, [
    ...live2dPreparationTools,
    ...live2dBoardTools,
    ...live2dLayerTools,
    ...live2dLayerAgentTools,
    ...live2dRigAgentTools
  ])
  let generations: GenerationService
  const artworkImageTool = createArtworkImageGenerationTool({
    assets,
    connections: providerConnections,
    registry: providerRegistry,
    invocations: providerInvocations,
    clock,
    generations: {
      createAgentRecord: (...args) => generations.createAgentRecord(...args),
      completeAgentGeneration: (...args) => generations.completeAgentGeneration(...args),
      failAgentGeneration: (...args) => generations.failAgentGeneration(...args)
    }
  })
  const artworkDomain = createArtworkHostDomain({
    drafts,
    versions,
    submissions,
    briefs,
    generations: {
      prepare: (projectId, generationInput) => generations.prepare(projectId, generationInput)
    },
    tools: [artworkImageTool]
  })
  // Pet 服务只依赖库、时钟、审计与事件，先于运行时构造让 pet 领域注册只读绑定快照。
  const pets = new PetService({
    db,
    clock,
    events,
    audit,
    characters,
    briefs
  })
  const { webResearch, userTasks, toolSettings, moreTools } = createAssistantServices(
    deps,
    toolSource,
    sandbox,
    fileGrants,
    permissions,
    idempotency
  )
  const petMemories = new PetMemoryService({ db, clock, events, audit })
  const petDomain = createPetHostDomain({
    db,
    pets,
    memories: petMemories,
    getSession: (sessionId: string) => agent.harness.getSession(sessionId)
  })
  // 组合根是唯一知道全部域的地方：定义的每个白名单工具都必须在这里真的注册过，
  // 否则运行会在第一次调用该工具时才发现，而那时用户已经等了整个上下文。
  const agentDomains = [artworkDomain, live2dDomain, petDomain]
  const catalogIssues = validateDomains(agentDomains, moreTools)
  warnAgentCatalogIssues(toolSourceLog, catalogIssues)
  const agent = createAgentRuntime({
    db,
    dataDir: deps.dataDir,
    services: { providerRegistry, providerConnections, providerInvocations, assets },
    clock,
    sandbox,
    artifacts,
    ids,
    skillStore: agentSkillStore,
    baseVerifier: createServerBaseVerifier({ drafts }),
    permissionResolver: (capability) => permissions.decisionOf(capability),
    toolSource,
    toolFilter: toolSettings.filter,
    approvalPreviews: toolSettings.previews,
    extraTools: () => [...moreTools, ...customTools.currentHandles()],
    audit,
    logger: toolSourceLog,
    domains: agentDomains
  })
  const artworkAgent = new ArtworkAgentService({
    db,
    clock,
    harness: agent.harness,
    invocations: agent.invocations,
    domain: artworkDomain,
    audit,
    events
  })
  const externalAgents = createExternalAgentService({
    db,
    clock,
    builtinAgents: PET_BUILTIN_AGENTS
  })
  void artworkAgent.reconcileCompletedRuns().catch((error: unknown) => {
    console.error('artwork agent reconcile failed', {
      code:
        error && typeof error === 'object' && 'code' in error ? String(error.code).slice(0, 64) : 'UNKNOWN'
    })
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
    webResearch,
    fileGrants,
    db,
    clock,
    projects,
    versions,
    drafts,
    submissions,
    briefs,
    audit,
    events
  })
  const promptSync = new PromptSyncService(db)
  const artVersions = new ArtVersionService({
    db,
    clock,
    projects,
    promptVersions: versions,
    assets,
    audit,
    events
  })
  generations = new GenerationService({
    db,
    clock,
    projects,
    versions,
    artVersions,
    assets,
    connections: providerConnections,
    audit,
    events
  })
  const forks = new ForkService({
    db,
    clock,
    projects,
    drafts,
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
  const live2dBoardPrompt = new BoardPromptService({
    db,
    clock,
    projects: live2dProjects,
    documents: live2dDocuments,
    editRuns: live2dEditRuns,
    connections: providerConnections,
    assets,
    agent: agent.harness
  })
  const live2dBoardGeneration = new BoardGenerationService({
    db,
    clock,
    projects: live2dProjects,
    documents: live2dDocuments,
    editRuns: live2dEditRuns,
    connections: providerConnections,
    agent: agent.harness,
    facialBoardEnabled: facialFeatures.board
  })
  // 图层助手运行只经共享 Harness 执行；候选由适配器校验提案后写入编辑运行。
  const live2dLayerAgentAdapter = new LayerAgentAdapter({
    db,
    documents: live2dDocuments,
    editRuns: live2dEditRuns,
    previews: live2dLayerPreviews,
    assets,
    audit
  })
  const live2dFacialResults = new FacialExpressionResultService({ db, clock })
  const live2dFacialParts = new FacialPartsService({ db, clock, documents: live2dDocuments, assets })
  const live2dLayerStateAdapter = new LayerStateAdapter({
    db,
    documents: live2dDocuments,
    editRuns: live2dEditRuns,
    previews: live2dLayerPreviews,
    assets,
    audit,
    facialResults: live2dFacialResults
  })
  const live2dLayerAgent = new LayerAgentService({
    db,
    documents: live2dDocuments,
    projects: live2dProjects,
    editRuns: live2dEditRuns,
    assets,
    connections: providerConnections,
    agent: agent.harness,
    adapter: live2dLayerAgentAdapter,
    stateAdapter: live2dLayerStateAdapter,
    facialResults: live2dFacialResults,
    facialWorkbenchEnabled: facialFeatures.workbench
  })
  // 已完成但候选未落库的助手运行在启动后补齐；失败只记录，不阻断服务启动。
  void live2dLayerAgent.reconcile().catch((error: unknown) => {
    console.error('live2d layer agent reconcile failed', error)
  })
  // 绑定助手候选与图层助手共用编辑运行表；收尾只在用户接受后写入绑定文档。
  const live2dRigAgentAdapter = new RigAgentAdapter({
    db,
    documents: live2dDocuments,
    editRuns: live2dEditRuns,
    previews: live2dRigPreview,
    audit
  })
  const live2dRigAgent = new RigAgentService({
    db,
    documents: live2dDocuments,
    projects: live2dProjects,
    editRuns: live2dEditRuns,
    connections: providerConnections,
    agent: agent.harness,
    adapter: live2dRigAgentAdapter
  })
  void live2dRigAgent.reconcile().catch((error: unknown) => {
    console.error('live2d rig agent reconcile failed', error)
  })
  // PSD 导入运行同样经共享 Harness 执行，图层文档在导入工具内直接写入。
  const live2dLayerImports = new Live2DLayerImportService({
    documents: live2dDocuments,
    projects: live2dProjects,
    psdAssets: live2dPsdAssets,
    agent: agent.harness
  })
  // See-through 也只经共享 Harness 创建运行；远程调用发生在审批之后的工具执行里。
  const live2dSeeThrough = new SeeThroughService({
    db,
    documents: live2dDocuments,
    projects: live2dProjects,
    editRuns: live2dEditRuns,
    psdAssets: live2dPsdAssets,
    assets,
    agent: agent.harness,
    providers: seeThroughProviderFactory,
    modes: seeThroughModes
  })
  void live2dSeeThrough.reconcile().catch((error: unknown) => {
    console.error('live2d see-through reconcile failed', error)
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
  const modelBundles = new ModelBundleStore(deps.dataDir)
  // 绑定构建只接受图层导入表登记的 PSD；assets 表只承载可渲染图片，不能作为构建输入。
  const validateLive2DPsdAsset = (assetId: string): void => {
    if (!isId('live2dPsdAsset', assetId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dPsdAsset' })
    }
    const row = db.prepare('select id from live2d_psd_assets where id = ?').get(assetId) as
      | { id: string }
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dPsdAsset' })
  }
  const live2dBuilds = new Live2DBuildService({
    db,
    clock,
    audit,
    events,
    validatePsdAsset: validateLive2DPsdAsset,
    bundles: modelBundles
  })
  const live2dModelImports = new ExternalModelImportService({
    db,
    clock,
    audit,
    events,
    idempotency,
    bundles: modelBundles,
    importRoot: join(deps.dataDir, 'live2d-imports')
  })
  const live2dModelPreviews = new ModelPreviewService({ db, dataDir: deps.dataDir })
  const petModelImports = new PetModelImportService({
    db,
    clock,
    audit,
    events,
    idempotency,
    sessions: new ModelImportSessionService({
      bundles: modelBundles,
      importRoot: join(deps.dataDir, 'pet-model-imports')
    })
  })
  const petLaunches = new PetLaunchService({
    db,
    clock,
    events,
    audit,
    pets,
    previews: live2dModelPreviews
  })

  const externalTasks = createExternalTasks({ ...deps, audit, pets })
  const petMemoryExtract = new PetMemoryExtractService({
    memoryEnabled: () => toolSettings.enabled('pet.direct_chat', 'memory'),
    agent: agent.harness,
    memories: petMemories,
    events
  })
  const inProcessBinder =
    deps.binder ??
    (fakeBinderConfig === null
      ? createLocalPsd2LiveBinder({ workers: psd2LiveWorkers })
      : createFakeBinder({ goldenDir: fakeBinderConfig.goldenDir }))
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
  handlers.set(USER_TASK_JOB_TYPE, userTasks.job())
  handlers.set(BACKUP_JOB_TYPE, createCharacterBackupJob(backups))
  handlers.set(PET_MEMORY_EXTRACT_JOB_TYPE, createPetMemoryExtractJob(petMemoryExtract))
  const jobs = new JobEngine({
    db,
    clock,
    events,
    workerId: deps.workerId ?? 'sidecar',
    handlers
  })
  // chat 服务只经共享 Harness 创建运行；人格、记忆、时间与模型都在服务端解析。
  const petChat = new PetChatService({
    memoryEnabled: () => toolSettings.enabled('pet.direct_chat', 'memory'),
    db,
    clock,
    events,
    audit,
    pets,
    memories: petMemories,
    connections: providerConnections,
    agent: agent.harness,
    jobs
  })
  // 构建任务依赖队列实例；注册发生在引擎构造之后，首次 claim 前已可见。
  const live2dBuildJobs = new Live2DBuildJobService({
    db,
    clock,
    audit,
    events,
    jobs,
    idempotency,
    builds: live2dBuilds,
    documents: live2dDocuments,
    psdAssets: live2dPsdAssets,
    assets,
    blobs,
    binder: inProcessBinder,
    workRoot: join(deps.dataDir, 'live2d-builds')
  })
  handlers.set(LIVE2D_MODEL_BUILD_JOB_TYPE, createLive2DBuildJob(live2dBuildJobs))

  return {
    webResearch,
    fileGrants,
    toolSettings,
    userTasks,
    blobs,
    assets,
    audit,
    idempotency,
    secrets,
    extensions,
    customTools,
    mcpImports,
    permissions,
    about,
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
    skillInstaller,
    agent,
    artworkAgent,
    externalAgents,
    jobs,
    live2dBuildJobs,
    live2dBuilds,
    live2dModelImports,
    petModelImports,
    petLaunches,
    petChat,
    petMemories,
    externalTasks,
    pets,
    live2dModelPreviews,
    live2dDocuments,
    live2dEditRuns,
    live2dLayerAgent,
    live2dFacialResults,
    live2dFacialParts,
    live2dRigAgent,
    live2dRigPreview,
    live2dWorkers: psd2LiveWorkers,
    live2dLayerImports,
    live2dPreparation,
    live2dPreparationPlanner,
    live2dReadyArt,
    live2dBoardPrompt,
    live2dBoardGeneration,
    live2dPsdAssets,
    live2dProjects,
    live2dSeeThrough,
    withEvents
  }
}

function createRigRuntime(
  deps: ServiceDeps,
  fake: boolean,
  config: Parameters<typeof createPsd2LiveRuntime>[0]
) {
  if (deps.rigPreview || fake) return null
  const runtime = createPsd2LiveRuntime(config)
  return { preview: runtime.preview, sources: [runtime.source] }
}

function createMcpServices(
  { db, clock, secrets }: ServiceDeps,
  ids: ToolSourceIds,
  builtins: readonly BuiltinMcpSource[]
) {
  const extensions = createExtensionManagementService({
    db,
    clock,
    builtinMcpServerIds: builtins.map((source) => source.id)
  })
  // 外部工具来源与运行时共用同一数据库和 secret 解析器：持久化配置只保存引用，
  // 连接前才解析成子进程环境，工具调用统一经来源服务的批准与 hash 校验。
  const toolSourceLog = createLogger({ level: process.env.LOG_LEVEL ?? 'info' })
  const toolSource = createToolSourceService({
    db,
    clock,
    ids,
    clients: createMcpClientFactory(),
    builtins,
    secrets,
    logger: {
      warn(event, fields) {
        toolSourceLog.warn(fields, event)
      }
    }
  })
  const mcpImports = createMcpImportService({ db, clock, toolSource })
  return { toolSourceLog, toolSource, extensions, mcpImports }
}
