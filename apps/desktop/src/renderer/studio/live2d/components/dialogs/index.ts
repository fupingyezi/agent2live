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
