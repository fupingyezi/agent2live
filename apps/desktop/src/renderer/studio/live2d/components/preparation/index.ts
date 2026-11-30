/** 按素材 id 加载图片；加载中与缺失时显示占位文案。 */
export { AssetCanvas } from './AssetCanvas'

/** 检测预览：棋盘底画布、百分比检测框与原图切换。 */
export { DetectionPreview } from './DetectionPreview'
export type { DetectionPreviewProps } from './DetectionPreview'

/** 立绘准备阶段的来源卡、适用性报告、规格编辑器与分层用立绘候选。 */
export { PreparationEditor } from './PreparationEditor'

/** 分层用立绘候选审查与接受/拒绝操作。 */
export { ReadyArtCandidates } from './ReadyArtCandidates'

/** 手动上传分层用立绘及本机校验。 */
export { READY_ART_MAX_BYTES, ReadyArtUpload, validateReadyArtFile } from './ReadyArtUpload'

/** 来源立绘卡：版本、确认时间与画布尺寸。 */
export { SourceArtCard } from './SourceArtCard'

/** 适用性检查报告与用户决策入口。 */
export { SuitabilityReport } from './SuitabilityReport'
export type { AssetCanvasProps } from './AssetCanvas'
export type { PreparationEditorProps } from './PreparationEditor'
export type { ReadyArtCandidatesProps } from './ReadyArtCandidates'
export type { ReadyArtUploadProps } from './ReadyArtUpload'
export type { SourceArtCardProps } from './SourceArtCard'
export type { SuitabilityReportProps } from './SuitabilityReport'
