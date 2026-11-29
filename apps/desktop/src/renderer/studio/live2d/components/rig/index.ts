/** 构建状态与开始构建入口。 */
export { BuildStatus } from './BuildStatus'

/** 外部模型包导入与本机校验。 */
export {
  ExternalModelImport,
  MODEL_IMPORT_MAX_ARCHIVE_BYTES,
  validateModelArchiveFile
} from './ExternalModelImport'

/** 体验验收面板与交付门禁 hook。 */
export { HandoffReadyPanel, useRigAcceptance } from './HandoffReadyPanel'

/** 绑定 AI 助手与候选审查。 */
export { RigAssistant } from './RigAssistant'

/** 绑定预览画布与探针采集。 */
export { RigCanvas } from './RigCanvas'

/** 体验能力选择条：选中、可用状态与键盘切换。 */
export { RigExperienceBar } from './RigExperienceBar'

/** 图层改动后的重绑提示。 */
export { RigStateBanner } from './RigStateBanner'

export type { BuildStatusProps } from './BuildStatus'
export type { ExternalModelImportProps } from './ExternalModelImport'
export type { HandoffReadyPanelProps, RigAcceptance } from './HandoffReadyPanel'
export type { RigAssistantProps } from './RigAssistant'
export type { RigCanvasProps } from './RigCanvas'
export type { RigExperienceBarProps } from './RigExperienceBar'
export type { RigStateBannerProps } from './RigStateBanner'
