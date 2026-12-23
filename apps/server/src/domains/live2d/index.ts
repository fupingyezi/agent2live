/** Live2D 项目、版本与文档的持久化入口。 */
export { Live2DBuildService } from './builds'
export { Live2DDocumentService } from './documents'
export { Live2DEditRunService } from './edit-runs'
export { Live2DProjectService } from './projects'

/** 准备阶段的审计、规划、立绘生成与看板生成。 */
export {
  createPreparationBoardToolHandles,
  createPreparationObserveCallback,
  createPreparationToolHandles,
  type InspectCallback
} from './preparation/agent-tools'
export { runScriptAudit, toScriptAuditToolResult } from './preparation/audit-script'
export { Live2DPreparationService } from './preparation/audit-service'
export { BoardGenerationService, createBoardGenerateCallback } from './preparation/board-generation'
export { BoardPromptService } from './preparation/board-prompt'
export { preparationLayerArtAssetId } from './preparation/layer-art'
export { PreparationPlannerService } from './preparation/planner'
export { ReadyArtService } from './preparation/ready-art'
export { createReadyArtGenerateCallback } from './preparation/ready-art-provider'

/** 图层导入、PSD 解析、图层助手与 see-through 分解。 */
export { createLayerAgentToolHandles, createLayerAssetGenerateCallback } from './layers/agent-tools'
export {
  createLayerImportToolHandles,
  type DecomposeCallback,
  type ImportPsdCallback
} from './layers/import-tools'
export { LayerAgentAdapter } from './layers/layer-agent-adapter'
export { LayerAgentService } from './layers/layer-agent-service'
export { LayerStateAdapter } from './layers/layer-state-adapter'
export { FacialExpressionResultService } from './layers/facial-expression-results'
export { confirmationForState } from './layers/facial-dependencies'
export { FacialPartsService } from './layers/facial-parts-service'
export { createLayerDocumentCandidate, layerCandidatePsdFromAsset } from './layers/layer-document'
export { Live2DLayerImportService } from './layers/layer-imports'
export { LayerPreviewService } from './layers/preview-service'
export { createLayerProposalValidator } from './layers/layer-proposal-validation'
export { PsdAssetService, type PsdParse } from './layers/psd-assets'
export {
  createSeeThroughProvider,
  resolveSeeThroughParameters,
  resolveSeeThroughProviderConfig,
  seeThroughConfiguredModes,
  seeThroughProviderConfigFromEnv,
  type SeeThroughProviderConfig,
  type SeeThroughProviderFactory,
  type SeeThroughRemoteProviderMode
} from './layers/see-through-provider'
export { SeeThroughService } from './layers/see-through-service'

/** 模型绑定、构建任务、导入与预览。 */
export { createPsd2LiveBinder, type BinderAdapter } from './rig/binder'
export { createLocalPsd2LiveBinder, createPsd2LiveCliBinder } from './rig/psd2live-cli'
export { createLive2DBuildJob, LIVE2D_MODEL_BUILD_JOB_TYPE, Live2DBuildJobService } from './rig/binder-job'
export { createFakeBinder, resolveFakeBinderConfig } from './rig/fake-binder'
export { createFakeRigPreview } from './rig/fake-rig-preview'
export { ModelBundleStore } from './rig/model-bundle-store'
export { ExternalModelImportService } from './rig/model-import'
export {
  asModelImportError,
  MODEL_CUBISM_CORE_VERSION,
  MODEL_IMPORT_MAX_ARCHIVE_BYTES,
  MODEL_IMPORT_SCHEMA_VERSION,
  MODEL_RUNTIME_VERSION,
  ModelImportSessionService
} from './rig/model-import-session'
export type {
  InspectedModelPackage,
  ModelImportManifest,
  ModelImportSessionDeps
} from './rig/model-import-session'
export {
  createPsd2LiveRuntime,
  createPsd2LiveRigPreview,
  type RigPreviewAdapter
} from './rig/preview-adapter'
export { ModelPreviewService, type ModelArtifactSource } from './rig/preview-service'
export { insertModelArtifact } from './rig/artifacts'
export type { ModelArtifactInput } from './rig/artifacts'
export { createRigAgentToolHandles } from './rig/agent-tools'
export { RigAgentAdapter } from './rig/rig-agent-adapter'
export { RigAgentService } from './rig/rig-agent-service'
export { Psd2LiveWorkerManager } from './rig/worker-manager'

/** Live2D Agent 定义、文档作用域与宿主注册。 */
export { live2dAgentDefinitions } from './agent-definitions'
export { createLive2DHostDomain, LIVE2D_DOCUMENT_AGENT_SCOPE } from './agent-domain'
export type { AgentDomainRegistration } from './agent-domain'
export {
  LAYER_OPTIMIZE_TOOL_IDS,
  LAYER_STATE_TOOL_IDS,
  LIVE2D_LAYER_AGENT_SKILL_ID,
  LIVE2D_LAYER_AGENT_SKILL_VERSION,
  LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  LIVE2D_LAYERS_STATE_ID,
  live2dLayerAgentDefinitions,
  live2dLayerOptimizeDefinition,
  live2dLayerStateDefinition
} from './layers/agent-definitions'
export { live2dPreparationAgentDefinitions } from './preparation/agent-definitions'
export { live2dRigAgentDefinitions } from './rig/agent-definitions'

/** Live2D 的 HTTP 路由注册。 */
export { registerLive2DLayerRoutes } from './routes/live2d-layers'
export { registerLive2DPreparationRoutes } from './routes/live2d-preparation'
export { registerLive2DRigRoutes } from './routes/live2d-rig'
export { registerLive2DRoutes } from './routes/live2d'
