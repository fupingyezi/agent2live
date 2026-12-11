/** 立绘准备阶段的素材画布与检测预览。 */
export { AssetCanvas, DetectionPreview } from './preparation'

/** 图层阶段的审查画布、候选列表、PSD 导入与分解方式选择。 */
export {
  LayerMethodModal,
  LayerReviewCanvas,
  PSD_IMPORT_MAX_BYTES,
  PsdImportControl,
  validatePsdFile
} from './layers'

/** PSD 画布、选区工具、图层树与图层 AI 助手。 */
export { LayerAssistant, LayerTree, PsdCanvas, SelectionTools, type SelectionTool } from './psd'

/** 绑定与构建阶段的画布、助手、构建状态和交付面板。 */
export { RigAssistant, RigCanvas, RigExperienceBar, RigStateBanner } from './rig'

/** 只读场景的模型预览画布：加载完成构建并保持空闲动作。 */
export { ModelPreviewCanvas } from './preview'

/** Agent 运行面板。 */
export { AgentRunPanel } from './assistant'

/** 项目级布局：单一项目顶栏承载身份、阶段导轨、保存状态与版本/来源操作。 */
export { Live2DProjectTopbar } from './layout'

/** 阶段页的标题行、验收条、上下文提示与验收状态映射。 */
export {
  ContextBanner,
  Live2DStageState,
  STAGE_GATE_PRESENTATION,
  StageInfoBar,
  stageGatePresentation
} from './layout'

/** 来源立绘与视觉审计的授权对话框，以及来源切换决策。 */
export {
  cancelSourceSwitch,
  duplicateSourceVersionId,
  resolveSourceSwitch,
  SourceVersionModal,
  sourceSwitchErrorMessage,
  sourceSwitchRequest,
  sourceSwitchTarget,
  sourceVersionCreatePayload,
  VisionConsentModal
} from './modals'

/** 版本历史列表。 */
export { VersionHistory, versionHistoryRows } from './history'
export type { AssetCanvasProps, DetectionPreviewProps } from './preparation'
export type { PsdImportControlProps } from './layers'
export type { LayerPreviewMode, LayerReviewCanvasProps } from './layers'
export type { LayerMethodModalProps, LayerMethodInput } from './layers'
export type { LayerAssistantProps, LayerTreeProps, PsdCanvasProps, SelectionToolsProps } from './psd'
export type { RigAssistantProps, RigCanvasProps, RigExperienceBarProps, RigStateBannerProps } from './rig'
export type { ModelPreviewCanvasProps } from './preview'
export type { AgentRunPanelApproval, AgentRunPanelEditRun, AgentRunPanelProps } from './assistant'
export type { Live2DProjectTopbarProps, Live2DSaveState } from './layout'
export type { ContextBannerProps, Live2DStageStateProps, StageInfoBarProps } from './layout'
export type { StageGateItem, StageGatePresentation, StageGateStatus } from './layout'
export type {
  SourceSwitchCreatePayload,
  SourceSwitchDecision,
  SourceSwitchHistoricalVersion,
  SourceSwitchInput,
  SourceSwitchRequest,
  SourceSwitchTarget
} from './modals'
export type {
  SourceVersionModalProps,
  VisionConsentModalProps,
  VisionConsentInput,
  VisionModelOption
} from './modals'
export type { VersionHistoryProps, VersionHistoryRow } from './history'
