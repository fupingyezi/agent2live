import type {
  Live2DAuditDto as ContractLive2DAuditDto,
  Live2DDocumentDto as ContractLive2DDocumentDto,
  Live2DEditOperationDto as ContractLive2DEditOperationDto,
  Live2DEditRunDto as ContractLive2DEditRunDto,
  Live2DFacialExpressionResultDto as ContractLive2DFacialExpressionResultDto,
  Live2DFacialPartsView,
  Live2DProjectDto as ContractLive2DProjectDto,
  Live2DProjectVersionDto as ContractLive2DProjectVersionDto,
  Live2DLayerRunSummary,
  ModelBuildDto as ContractModelBuildDto
} from '@agent2live/contracts'
import type { WithIsoTimestamps } from '@studio/api'

export type { Live2DDocumentKind, Live2DStage } from '@agent2live/contracts'

/** 接口层把毫秒时间戳序列化为 RFC 3339；视图类型跟随响应内容而不是存储值。 */
export type Live2DProjectDto = WithIsoTimestamps<ContractLive2DProjectDto>

export type Live2DProjectVersionDto = WithIsoTimestamps<ContractLive2DProjectVersionDto>

export type Live2DDocumentDto = WithIsoTimestamps<ContractLive2DDocumentDto>

export type Live2DEditOperationDto = WithIsoTimestamps<ContractLive2DEditOperationDto>

export type Live2DEditRunDto = WithIsoTimestamps<ContractLive2DEditRunDto>

export type Live2DFacialExpressionResultDto = WithIsoTimestamps<ContractLive2DFacialExpressionResultDto>

export type FacialPartsView = Live2DFacialPartsView

export type Live2DAuditDto = WithIsoTimestamps<ContractLive2DAuditDto>

export type Live2DLayerRunDto = WithIsoTimestamps<Live2DLayerRunSummary>

export type ModelBuildDto = WithIsoTimestamps<ContractModelBuildDto>

/** 预览服务返回已解压模型的协议 URL；页面直接交给运行时加载。 */
export interface ModelPreviewDto {
  modelUrl: string
  entry: string
}

export interface StartModelBuildResult {
  buildId: string
  jobId: string
}

/** 外部模型包导入同步完成解压与静态校验；返回构建、唯一产物与审计任务。 */
export interface ModelImportStartResult {
  buildId: string
  artifactId: string
  jobId: string
}

/** PSD 导入只登记内容寻址资产并创建共享运行；候选由运行收尾后进入候选列表。 */
export interface StartLayerPsdImportResult {
  agentRunId: string
  psdAssetId: string
}

export interface StartSeeThroughRunResult {
  agentRunId: string
}

/** 部署环境实际配置的 See-through 模式；页面只显示可执行的选项。 */
export interface SeeThroughModesResult {
  modes: Array<'private_worker' | 'hf_space'>
}
