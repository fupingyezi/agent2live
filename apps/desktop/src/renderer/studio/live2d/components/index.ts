/** 立绘准备阶段的来源卡、适用性报告、规格编辑器与分层用立绘候选。 */
export {
  PreparationEditor,
  ReadyArtCandidates,
  ReadyArtUpload,
  READY_ART_MAX_BYTES,
  SourceArtCard,
  SuitabilityReport,
  validateReadyArtFile
} from './preparation'

/** 图层阶段的审查画布、候选列表、缩略图、PSD 导入与 See-through 授权。 */
export {
  LayerCandidateList,
  LayerReviewCanvas,
  LayerThumbnailStrip,
  newSeeThroughConsentHash,
  PSD_IMPORT_MAX_BYTES,
  PsdImportControl,
  SeeThroughConsentDialog,
  validatePsdFile
} from './layers'

/** PSD 画布、选区工具、图层树与图层 AI 助手。 */
export { LayerAssistant, LayerTree, PsdCanvas, SelectionTools, type SelectionTool } from './psd'

/** 绑定与构建阶段的画布、助手、构建状态和交付面板。 */
export {
  BuildStatus,
  ExternalModelImport,
  HandoffReadyPanel,
  MODEL_IMPORT_MAX_ARCHIVE_BYTES,
  RigAssistant,
  RigCanvas,
  RigExperienceBar,
  RigStateBanner,
  useRigAcceptance,
  validateModelArchiveFile
} from './rig'

/** Agent 运行面板。 */
export { AgentRunPanel } from './assistant'

/** 项目级布局：单一项目顶栏承载身份、阶段导轨、保存状态与版本/来源操作。 */
export { Live2DProjectTopbar } from './layout'

/** 阶段页的标题行、验收条、上下文提示与验收状态映射。 */
export {
  ContextBanner,
  STAGE_GATE_PRESENTATION,
  StageGateStrip,
  StageInfoBar,
  stageGatePresentation
} from './layout'

/** 来源立绘与视觉审计的授权对话框，以及来源切换决策。 */
export {
  cancelSourceSwitch,
  duplicateSourceVersionId,
  resolveSourceSwitch,
  SourceVersionDialog,
  sourceSwitchErrorMessage,
  sourceSwitchRequest,
  sourceSwitchTarget,
  sourceVersionCreatePayload,
  VisionConsentDialog
} from './dialogs'

/** 版本历史列表。 */
export { VersionHistory, versionHistoryRows } from './history'
export type { PreparationEditorProps, ReadyArtCandidatesProps, ReadyArtUploadProps } from './preparation'
export type { SourceArtCardProps, SuitabilityReportProps } from './preparation'
export type { LayerCandidateListProps, PsdImportControlProps } from './layers'
export type { LayerPreviewMode, LayerReviewCanvasProps } from './layers'
export type { LayerThumbnailStripProps } from './layers'
export type { SeeThroughConsentDialogProps, SeeThroughConsentInput } from './layers'
export type { LayerAssistantProps, LayerTreeProps, PsdCanvasProps, SelectionToolsProps } from './psd'
export type {
  BuildStatusProps,
  ExternalModelImportProps,
  HandoffReadyPanelProps,
  RigAcceptance,
  RigAssistantProps,
  RigCanvasProps,
  RigExperienceBarProps,
  RigStateBannerProps
} from './rig'
export type { AgentRunPanelApproval, AgentRunPanelEditRun, AgentRunPanelProps } from './assistant'
export type { Live2DProjectTopbarProps, Live2DSaveState } from './layout'
export type { ContextBannerProps, StageGateStripProps, StageInfoBarProps } from './layout'
export type { StageGateItem, StageGatePresentation, StageGateStatus } from './layout'
export type {
  SourceSwitchCreatePayload,
  SourceSwitchDecision,
  SourceSwitchHistoricalVersion,
  SourceSwitchInput,
  SourceSwitchRequest,
  SourceSwitchTarget
} from './dialogs'
export type {
  SourceVersionDialogProps,
  VisionConsentDialogProps,
  VisionConsentInput,
  VisionModelOption
} from './dialogs'
export type { VersionHistoryProps, VersionHistoryRow } from './history'
