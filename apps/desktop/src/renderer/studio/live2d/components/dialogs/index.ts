/** 来源立绘切换的决策、请求映射、错误归一化与准备页深链。 */
export {
  cancelSourceSwitch,
  duplicateSourceVersionId,
  resolveSourceSwitch,
  sourceSwitchErrorMessage,
  sourceSwitchRequest,
  sourceSwitchTarget,
  sourceVersionCreatePayload
} from './SourceVersionDialog/source-switch'

/** 来源立绘切换的确认对话框。 */
export { SourceVersionDialog } from './SourceVersionDialog'

/** 视觉审计授权对话框。 */
export { VisionConsentDialog } from './VisionConsentDialog'

/** 提示词提案对话框：分节展示 AI 改动，过期时提供重新生成入口。 */
export { ProposalDialog } from './ProposalDialog'

/** 角色板提示词全文对话框：查看分节全文或原地编辑后替换。 */
export { FullPromptDialog } from './FullPromptDialog'

/** 角色板对比对话框：并排查看当前与候选角色板。 */
export { BoardCompareDialog } from './BoardCompareDialog'

/** 角色板生图对话框：选择图像供应商、模型与尺寸后启动生成。 */
export { BoardGenerationDialog } from './BoardGenerationDialog'
export type {
  SourceSwitchCreatePayload,
  SourceSwitchDecision,
  SourceSwitchHistoricalVersion,
  SourceSwitchInput,
  SourceSwitchRequest,
  SourceSwitchTarget
} from './SourceVersionDialog/source-switch'
export type { SourceVersionDialogProps } from './SourceVersionDialog'
export type { VisionConsentDialogProps, VisionConsentInput, VisionModelOption } from './VisionConsentDialog'
export type { ProposalDialogProps } from './ProposalDialog'
export type { FullPromptDialogProps } from './FullPromptDialog'
export type { BoardCompareDialogProps } from './BoardCompareDialog'
export type { BoardGenerationDialogProps } from './BoardGenerationDialog'
