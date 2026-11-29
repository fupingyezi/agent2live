/** 四个工作台页面和深链状态解析；持久化阶段在这里收敛为用户导航。 */
export {
  LIVE2D_UI_STAGES,
  LIVE2D_UI_STAGE_LABELS,
  isLive2DUIStage,
  live2dEntryHref,
  live2dEntryTargetHref,
  live2dHref,
  live2dStageLabel,
  live2dVersionSwitchTarget,
  parseLive2DViewState,
  stageForProjectStage,
  stageRailSteps
} from './view-state'
export type {
  Live2DEntryHrefInput,
  Live2DEntryTargetInput,
  Live2DHrefInput,
  Live2DStageRailStatus,
  Live2DStageRailStep,
  Live2DUIStage,
  Live2DVersionSwitchInput,
  Live2DVersionSwitchTarget,
  Live2DViewState
} from './view-state'

/** 美术项目入口到 Live2D 项目的解析：唯一匹配直接进入，冲突交给用户选择。 */
export { preferredEntryVersion, resolveLive2DEntry, resolveLive2DVersionContext } from './entry-resolution'
export type {
  Live2DEntryCandidate,
  Live2DEntryResolution,
  Live2DEntrySnapshot,
  Live2DVersionContextResolution
} from './entry-resolution'

/** Live2D 工作台外壳：项目与版本上下文、四阶段导轨和版本历史入口。 */
export { Live2DWorkbenchShell } from './Live2DWorkbenchShell/Live2DWorkbenchShell'
export type { Live2DWorkbenchShellProps } from './Live2DWorkbenchShell/Live2DWorkbenchShell'

/** Live2D 工作台路由入口，承接项目、版本和阶段查询参数。 */
export { Live2DRoutes } from './routes'

/** 切换来源立绘的决策、请求映射、错误归一化和准备页深链。 */
export {
  cancelSourceSwitch,
  duplicateSourceVersionId,
  resolveSourceSwitch,
  sourceSwitchErrorMessage,
  sourceSwitchRequest,
  sourceSwitchTarget,
  sourceVersionCreatePayload
} from './SourceVersionDialog/source-switch'
export type {
  SourceSwitchCreatePayload,
  SourceSwitchDecision,
  SourceSwitchHistoricalVersion,
  SourceSwitchInput,
  SourceSwitchRequest,
  SourceSwitchTarget
} from './SourceVersionDialog/source-switch'

/** 来源立绘切换的确认对话框，区分打开已有版本与创建新版本。 */
export { SourceVersionDialog } from './SourceVersionDialog/SourceVersionDialog'
export type { SourceVersionDialogProps } from './SourceVersionDialog/SourceVersionDialog'

/** Live2D 工作台查询缓存 key 工厂，所有条目共享 live2d 根。 */
export { live2dKeys } from './api/keys'

/** Live2D 项目、版本、文档、审计和 Agent 运行的只读端点。 */
export {
  getAgentRun,
  getLive2DAudit,
  getLive2DDocument,
  getLive2DProject,
  getLive2DVersion,
  getModelBuild,
  getModelPreview,
  getPendingAgentApproval,
  listLive2DAudits,
  listLive2DDocuments,
  listLayerCandidates,
  listLive2DEditRuns,
  listLive2DOperations,
  listLive2DProjects,
  listLive2DVersions,
  listModelBuilds,
  listRigAgentRuns
} from './api/queries'

/** Live2D 项目、版本、文档、准备流程和 Agent 运行的写入端点。 */
export {
  acceptEditRun,
  answerAgentRun,
  createLive2DProject,
  createLive2DVersion,
  decideAgentApproval,
  decideLive2DAudit,
  interruptAgentRun,
  markLive2DPreparationReady,
  openLive2DVersion,
  patchLive2DDocument,
  recordModelStageValidation,
  redoLive2DDocument,
  rejectEditRun,
  requestModelHandoffReady,
  resumeAgentRun,
  setLive2DStage,
  startLayerPsdImport,
  startLive2DAudit,
  startModelBuild,
  startPreparationPlan,
  startReadyArtRuns,
  startRigAgentRun,
  startSeeThroughRun,
  steerAgentRun,
  undoLive2DDocument,
  uploadReadyArt
} from './api/mutations'
export type {
  CreateLive2DProjectInput,
  CreateLive2DProjectVersionInput,
  CreateLive2DVersionResult,
  StartLayerPsdImportOptions,
  StartLive2DAuditResult,
  SteerAgentRunInput
} from './api/mutations'

/** 接口时间戳已序列化为 RFC 3339 的 Live2D 与 Agent 运行视图类型。 */
export type {
  AgentApprovalDto,
  AgentRunDto,
  Live2DAuditDto,
  Live2DDocumentDto,
  Live2DDocumentKind,
  Live2DEditOperationDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto,
  Live2DStage,
  ModelBuildDto,
  ModelPreviewDto,
  StartLayerPsdImportResult,
  StartModelBuildResult,
  StartSeeThroughRunResult
} from './api/types'

/** Agent 运行 SSE 帧解析、重放游标和单次订阅。 */
export { AgentRunEventReader, streamAgentRun } from './agents/agent-run-events'
export type {
  AgentRunEventEnvelope,
  AgentRunLiveEvent,
  AgentRunStreamItem,
  AgentRunTerminal,
  StreamAgentRunOptions
} from './agents/agent-run-events'

/** Agent 运行详情查询与事件订阅，断线后从最后 durable seq 续读。 */
export { useAgentRun } from './agents/useAgentRun'
export type { AgentRunStreamStatus, UseAgentRunResult } from './agents/useAgentRun'

/** Agent 运行面板：事件、问答、审批与运行控制；不会自行创建运行。 */
export { AgentRunPanel } from './agents/AgentRunPanel'
export type { AgentRunPanelApproval, AgentRunPanelEditRun, AgentRunPanelProps } from './agents/AgentRunPanel'

/** 立绘准备页：来源审计、决策、规格编辑、候选生成与完成准备。 */
export { PreparationPage } from './PreparationPage/PreparationPage'
export type { PreparationPageProps } from './PreparationPage/PreparationPage'

/** 图层工作台：分层用立绘、PSD 导入、See-through 运行与图层候选采用。 */
export { LayerPage } from './LayerPage/LayerPage'
export type { LayerPageProps } from './LayerPage/LayerPage'

/** 图层页状态、候选采用门禁、角色标签、候选来源与采用后的 PSD 深链。 */
export {
  candidateAcceptBlockReason,
  candidateAcceptable,
  candidateLayerState,
  candidateSource,
  candidateSourceLabel,
  LAYER_CANDIDATE_STATUS_LABELS,
  LAYER_PAGE_PHASE_LABELS,
  LAYER_ROLE_LABELS,
  layerAcceptHref,
  layerCandidatePreviews,
  layerPageState,
  layerRoleLabel,
  layerSummary,
  preparationLayerReadyAssetId
} from './LayerPage/layer-view'
export type {
  LayerAcceptHrefInput,
  LayerActiveRun,
  LayerCandidatePreviewLayer,
  LayerCandidatePreviews,
  LayerCandidateSource,
  LayerCandidateSummary,
  LayerPagePhase,
  LayerPageStateInput,
  LayerRunKind
} from './LayerPage/layer-view'

/** 绑定工作台：结构编辑、AI 候选、构建进度、体验验收与交付门禁。 */
export { RigPage } from './RigPage/RigPage'
export type { RigPageProps } from './RigPage/RigPage'

/** 绑定页状态：探针能力映射、交付门禁、重绑警告、构建进度与启动条件。 */
export {
  boundRigState,
  buildCanvasTransform,
  buildProgressState,
  buildStartBlockReason,
  defaultBuildId,
  handoffGate,
  isPreviewableBuild,
  readRigDocumentState,
  readRigLayerState,
  rigCandidateAcceptBlockReason,
  rigCandidateSummary,
  rigPartRows,
  rigProbePlan,
  rigProbeRecordMatchesBuild,
  rigStaleWarning,
  RIG_PROBE_LABELS,
  stageValidationBlockReason,
  stageValidationInputFromPlan
} from './RigPage/rig-view'
export type {
  RigBuildEvidence,
  RigBuildPhase,
  RigBuildProgress,
  RigBuildStartInput,
  RigBuildTone,
  RigCandidateSummary,
  RigHandoffGate,
  RigPartRow,
  RigProbeIdentity,
  RigProbePlan,
  RigProbeRecord,
  RigProbeRow
} from './RigPage/rig-view'

/** 准备页的审计排序、待决策、完成门禁、草稿脏标记与计划 hash 判定。 */
export {
  auditChecks,
  canCompletePreparation,
  canonicalPreparationJson,
  decisionsForCheck,
  DEFAULT_PREPARATION_TARGET,
  latestAudit,
  pendingCheckIds,
  planRefinementCandidates,
  preparationAuditSubject,
  preparationDecisionsComplete,
  preparationDirty,
  preparationDraftFromState,
  preparationPlanHash,
  preparationSubjectMatchesAudit,
  PREPARATION_PLAN_SCHEMA,
  PREPARATION_READY_ART_SCHEMA,
  readPreparationDocumentView,
  readPreparationPlan,
  readPreparationTarget,
  readyArtCandidates,
  sourceIsLayerReadyInput
} from './PreparationPage/preparation-view'
export type {
  PreparationDocumentView,
  PreparationDraft,
  PreparationPlan,
  PreparationPromptBlock
} from './PreparationPage/preparation-view'

/** 立绘准备的来源立绘卡：缩略图、版本、确认时间、提示词版本与画布尺寸。 */
export { SourceArtCard } from './components/SourceArtCard'
export type { SourceArtCardProps } from './components/SourceArtCard'

/** 十二项适用性检查按严重度展示，并为警告、阻塞与待补充提供决策入口。 */
export { SuitabilityReport } from './components/SuitabilityReport'
export type { SuitabilityReportProps } from './components/SuitabilityReport'

/** 视觉审计授权对话框：披露服务、模型、主机与图像数量后取得明确同意。 */
export { VisionConsentDialog } from './components/VisionConsentDialog'
export type {
  VisionConsentDialogProps,
  VisionConsentInput,
  VisionModelOption
} from './components/VisionConsentDialog'

/** 准备规格编辑器：目标、身份锚点、锁定提示块与负向规则的本地草稿。 */
export { PreparationEditor } from './components/PreparationEditor'
export type { PreparationEditorProps } from './components/PreparationEditor'

/** 编辑运行候选卡：分层用立绘前后对比与计划变更，仅预览就绪时可接受。 */
export { ReadyArtCandidates } from './components/ReadyArtCandidates'
export type { ReadyArtCandidatesProps } from './components/ReadyArtCandidates'

/** 手动上传分层用立绘：本机类型与大小校验，上传后自动开始脚本审计。 */
export { READY_ART_MAX_BYTES, ReadyArtUpload, validateReadyArtFile } from './components/ReadyArtUpload'
export type { ReadyArtUploadProps } from './components/ReadyArtUpload'

/** 图层候选列表：来源、层数、缺失角色与验证提示，只有可采用的候选能写入文档。 */
export { LayerCandidateList } from './components/LayerCandidateList'
export type { LayerCandidateListProps } from './components/LayerCandidateList'

/** PSD 导入控件：本机校验、取消上传与解析运行提示；取消不改动图层文档。 */
export { PSD_IMPORT_MAX_BYTES, PsdImportControl, validatePsdFile } from './components/PsdImportControl'
export type { PsdImportControlProps } from './components/PsdImportControl'

/** See-through 授权对话框：选择分解服务并取得显式同意后才发起运行。 */
export { newSeeThroughConsentHash, SeeThroughConsentDialog } from './components/SeeThroughConsentDialog'
export type {
  SeeThroughConsentDialogProps,
  SeeThroughConsentInput
} from './components/SeeThroughConsentDialog'
