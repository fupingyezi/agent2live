/** 来源立绘切换的决策、请求映射、错误归一化与准备页深链。 */
export {
  cancelSourceSwitch,
  duplicateSourceVersionId,
  resolveSourceSwitch,
  sourceSwitchErrorMessage,
  sourceSwitchRequest,
  sourceSwitchTarget,
  sourceVersionCreatePayload
} from './SourceVersionModal/source-switch'

/** 来源立绘切换的确认对话框。 */
export { SourceVersionModal } from './SourceVersionModal'

/** 视觉审计授权对话框。 */
export { VisionConsentModal } from './VisionConsentModal'

/** 提示词提案对话框：分节展示 AI 改动，过期时提供重新生成入口。 */
export { ProposalModal } from './ProposalModal'

/** 角色板提示词全文对话框：查看分节全文或原地编辑后替换。 */
export { FullPromptModal } from './FullPromptModal'

/** 角色板对比对话框：并排查看当前与候选角色板。 */
export { BoardCompareModal } from './BoardCompareModal'

/** 角色板生图对话框：选择图像供应商、模型与尺寸后启动生成。 */
export { BoardGenerationModal } from './BoardGenerationModal'
export type {
  SourceSwitchCreatePayload,
  SourceSwitchDecision,
  SourceSwitchHistoricalVersion,
  SourceSwitchInput,
  SourceSwitchRequest,
  SourceSwitchTarget
} from './SourceVersionModal/source-switch'
export type { SourceVersionModalProps } from './SourceVersionModal'
export type { VisionConsentModalProps, VisionConsentInput, VisionModelOption } from './VisionConsentModal'
export type { ProposalModalProps } from './ProposalModal'
export type { FullPromptModalProps } from './FullPromptModal'
export type { BoardCompareModalProps } from './BoardCompareModal'
export type { BoardGenerationModalProps } from './BoardGenerationModal'
