/** 项目级布局：单一项目顶栏承载身份、阶段导轨与保存状态。 */
export { Live2DProjectTopbar } from './Live2DProjectTopbar'

export type { Live2DProjectTopbarProps, Live2DSaveState } from './Live2DProjectTopbar'

/** 阶段页顶部的标题、元信息与右侧操作行。 */
export { StageInfoBar } from './StageInfoBar'

export type { StageInfoBarProps } from './StageInfoBar'

/** 阶段验收条：逐项展示通过、警告、阻塞和待处理状态。 */
export { StageGateStrip } from './StageGateStrip'

export type { StageGateStripProps } from './StageGateStrip'

/** 阶段验收状态到文字、色调与无障碍标签的映射。 */
export { STAGE_GATE_PRESENTATION, stageGatePresentation } from './stage-gates'

export type { StageGateItem, StageGatePresentation, StageGateStatus } from './stage-gates'

/** 阶段页上下文提示条：标题、说明与可选操作。 */
export { ContextBanner } from './ContextBanner'

export type { ContextBannerProps } from './ContextBanner'

/** 阶段页共用的空态与错误态。 */
export { Live2DStageState } from './Live2DStageState'

export type { Live2DStageStateProps } from './Live2DStageState'
