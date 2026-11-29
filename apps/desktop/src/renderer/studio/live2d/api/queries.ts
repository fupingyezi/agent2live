import type { ItemsResponse } from '@studio/api'
import { live2dApi, withSignal } from './client'
import type {
  AgentApprovalDto,
  AgentRunDto,
  Live2DAuditDto,
  Live2DDocumentDto,
  Live2DEditOperationDto,
  Live2DEditRunDto,
  Live2DLayerRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto,
  ModelBuildDto,
  ModelPreviewDto,
  SeeThroughModesResult
} from './types'

export async function listLive2DProjects(
  artProjectId: string,
  signal?: AbortSignal
): Promise<Live2DProjectDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DProjectDto>>(
    `/api/v1/art-projects/${encodeURIComponent(artProjectId)}/live2d-projects`,
    withSignal(signal)
  )
  return response.items
}

export function getLive2DProject(projectId: string, signal?: AbortSignal): Promise<Live2DProjectDto> {
  return live2dApi.request<Live2DProjectDto>(
    `/api/v1/live2d-projects/${encodeURIComponent(projectId)}`,
    withSignal(signal)
  )
}

export async function listLive2DVersions(
  projectId: string,
  signal?: AbortSignal
): Promise<Live2DProjectVersionDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DProjectVersionDto>>(
    `/api/v1/live2d-projects/${encodeURIComponent(projectId)}/versions`,
    withSignal(signal)
  )
  return response.items
}

export function getLive2DVersion(versionId: string, signal?: AbortSignal): Promise<Live2DProjectVersionDto> {
  return live2dApi.request<Live2DProjectVersionDto>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}`,
    withSignal(signal)
  )
}

export async function listLive2DDocuments(
  versionId: string,
  signal?: AbortSignal
): Promise<Live2DDocumentDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DDocumentDto>>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/documents`,
    withSignal(signal)
  )
  return response.items
}

export function getLive2DDocument(documentId: string, signal?: AbortSignal): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}`,
    withSignal(signal)
  )
}

export async function listLive2DOperations(
  documentId: string,
  signal?: AbortSignal
): Promise<Live2DEditOperationDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DEditOperationDto>>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/operations`,
    withSignal(signal)
  )
  return response.items
}

export async function listLive2DEditRuns(
  documentId: string,
  signal?: AbortSignal
): Promise<Live2DEditRunDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DEditRunDto>>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/edit-runs`,
    withSignal(signal)
  )
  return response.items
}

/** 图层候选读取的是版本图层文档的编辑运行集合，PSD 导入与 See-through 共用同一列表。 */
export async function listLayerCandidates(
  versionId: string,
  signal?: AbortSignal
): Promise<Live2DEditRunDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DEditRunDto>>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/candidates`,
    withSignal(signal)
  )
  return response.items
}

/** 图层助手候选属于单一图层文档；每个候选都冻结了它生成时的文档基底。 */
export async function listLayerAgentRuns(
  documentId: string,
  signal?: AbortSignal
): Promise<Live2DEditRunDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DEditRunDto>>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/layer-agent-runs`,
    withSignal(signal)
  )
  return response.items
}

/** 绑定助手候选与图层候选共用编辑运行形状，差异由提案 schema 表达。 */
export async function listRigAgentRuns(
  documentId: string,
  signal?: AbortSignal
): Promise<Live2DEditRunDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DEditRunDto>>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/rig-agent-runs`,
    withSignal(signal)
  )
  return response.items
}

/** 构建记录按版本读取；最新一条决定画布默认展示的模型。 */
export async function listModelBuilds(versionId: string, signal?: AbortSignal): Promise<ModelBuildDto[]> {
  const response = await live2dApi.request<ItemsResponse<ModelBuildDto>>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/builds`,
    withSignal(signal)
  )
  return response.items
}

export function getModelBuild(buildId: string, signal?: AbortSignal): Promise<ModelBuildDto> {
  return live2dApi.request<ModelBuildDto>(
    `/api/v1/model-builds/${encodeURIComponent(buildId)}`,
    withSignal(signal)
  )
}

/** 预览地址只在构建进入待验收或待交付后可读；读取同时触发按构建解压。 */
export function getModelPreview(buildId: string, signal?: AbortSignal): Promise<ModelPreviewDto> {
  return live2dApi.request<ModelPreviewDto>(
    `/api/v1/model-builds/${encodeURIComponent(buildId)}/preview`,
    withSignal(signal)
  )
}

/** 图层运行发现用于刷新后恢复活动运行；列表只含最近摘要，详情仍走运行接口。 */
export async function listLayerRuns(versionId: string, signal?: AbortSignal): Promise<Live2DLayerRunDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DLayerRunDto>>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/runs`,
    withSignal(signal)
  )
  return response.items
}

/** 可用模式来自部署配置；页面只渲染能真正执行的分解服务。 */
export function getSeeThroughModes(versionId: string, signal?: AbortSignal): Promise<SeeThroughModesResult> {
  return live2dApi.request<SeeThroughModesResult>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/see-through-modes`,
    withSignal(signal)
  )
}

export async function listLive2DAudits(versionId: string, signal?: AbortSignal): Promise<Live2DAuditDto[]> {
  const response = await live2dApi.request<ItemsResponse<Live2DAuditDto>>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/audits`,
    withSignal(signal)
  )
  return response.items
}

export function getLive2DAudit(
  versionId: string,
  auditId: string,
  signal?: AbortSignal
): Promise<Live2DAuditDto> {
  return live2dApi.request<Live2DAuditDto>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/audits/${encodeURIComponent(auditId)}`,
    withSignal(signal)
  )
}

export function getAgentRun(runId: string, signal?: AbortSignal): Promise<AgentRunDto> {
  return live2dApi.request<AgentRunDto>(`/api/v1/agent-runs/${encodeURIComponent(runId)}`, withSignal(signal))
}

export function getPendingAgentApproval(
  runId: string,
  signal?: AbortSignal
): Promise<AgentApprovalDto | null> {
  return live2dApi.request<AgentApprovalDto | null>(
    `/api/v1/agent-runs/${encodeURIComponent(runId)}/approvals/pending`,
    withSignal(signal)
  )
}
