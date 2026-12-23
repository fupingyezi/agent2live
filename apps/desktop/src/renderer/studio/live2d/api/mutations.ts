import type {
  JobDto,
  LayerOperation,
  Live2DBoardGenerateInput,
  Live2DBoardPromptInput,
  Live2DBoardPromptReplaceInput,
  Live2DBoardSourceUploadResult,
  SaveFacialPartsInput,
  StartLive2DLayerAgentRunInput,
  StartLive2DLayerStateRunInput,
  StartLive2DRigAgentRunInput,
  StartLive2DSeeThroughRunInput,
  StartModelBuildInput
} from '@agent2live/contracts'
import { api as live2dApi, newIdempotencyKey } from '@studio/api'
import { getLive2DProject } from './queries'
import type {
  FacialPartsView,
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto,
  Live2DStage,
  ModelBuildDto,
  StartLayerPsdImportResult,
  StartModelBuildResult,
  StartSeeThroughRunResult
} from './types'

export interface CreateLive2DProjectInput {
  title?: string
}

export interface CreateLive2DProjectVersionInput {
  sourceArtVersionId: string
  allowDuplicateSource: boolean
}

export interface CreateLive2DVersionResult {
  version: Live2DProjectVersionDto
  project: Live2DProjectDto
}

export interface StartLive2DBoardPromptResult {
  agentRunId: string
  sessionId: string
}

export interface StartLive2DBoardGenerationResult {
  agentRunId: string
}

export function createLive2DProject(
  artProjectId: string,
  input: CreateLive2DProjectInput,
  idempotencyKey = newIdempotencyKey()
): Promise<Live2DProjectDto> {
  return live2dApi.request<Live2DProjectDto>(
    `/api/v1/art-projects/${encodeURIComponent(artProjectId)}/live2d-projects`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

/** 版本创建会推进项目的活动指针；创建后重取项目，调用方拿到的 revision 可直接用于条件写。 */
export async function createLive2DVersion(
  projectId: string,
  input: CreateLive2DProjectVersionInput,
  projectRowVersion: number,
  idempotencyKey = newIdempotencyKey()
): Promise<CreateLive2DVersionResult> {
  const version = await live2dApi.request<Live2DProjectVersionDto>(
    `/api/v1/live2d-projects/${encodeURIComponent(projectId)}/versions`,
    { method: 'POST', body: input, ifMatch: projectRowVersion, idempotencyKey }
  )
  const project = await getLive2DProject(projectId)
  return { version, project }
}

export function openLive2DVersion(
  projectId: string,
  versionId: string,
  projectRowVersion: number
): Promise<Live2DProjectDto> {
  return live2dApi.request<Live2DProjectDto>(
    `/api/v1/live2d-projects/${encodeURIComponent(projectId)}/active-version`,
    { method: 'PATCH', body: { versionId }, ifMatch: projectRowVersion }
  )
}

export function setLive2DStage(
  versionId: string,
  stage: Live2DStage,
  versionRowVersion: number
): Promise<Live2DProjectVersionDto> {
  return live2dApi.request<Live2DProjectVersionDto>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/stage`,
    { method: 'PATCH', body: { stage }, ifMatch: versionRowVersion }
  )
}

export function patchLive2DDocument(
  documentId: string,
  state: Record<string, unknown>,
  rowVersion: number,
  operations?: readonly LayerOperation[]
): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(`/api/v1/live2d-documents/${encodeURIComponent(documentId)}`, {
    method: 'PATCH',
    body: operations === undefined ? { state } : { state, operations },
    ifMatch: rowVersion
  })
}

export function undoLive2DDocument(documentId: string, rowVersion: number): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/undo`,
    { method: 'POST', ifMatch: rowVersion }
  )
}

export function redoLive2DDocument(documentId: string, rowVersion: number): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/redo`,
    { method: 'POST', ifMatch: rowVersion }
  )
}

export function acceptEditRun(
  documentId: string,
  runId: string,
  documentRowVersion: number
): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/edit-runs/${encodeURIComponent(runId)}/accept`,
    { method: 'POST', ifMatch: documentRowVersion }
  )
}

export function rejectEditRun(documentId: string, runId: string): Promise<Live2DEditRunDto> {
  return live2dApi.request<Live2DEditRunDto>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/edit-runs/${encodeURIComponent(runId)}/reject`,
    { method: 'POST' }
  )
}

export function startLive2DBoardPrompt(
  documentId: string,
  input: Live2DBoardPromptInput,
  idempotencyKey = newIdempotencyKey()
): Promise<StartLive2DBoardPromptResult> {
  return live2dApi.request<StartLive2DBoardPromptResult>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/preparation/prompt-proposals`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

export function replaceLive2DBoardPrompt(
  documentId: string,
  input: Live2DBoardPromptReplaceInput,
  documentRowVersion: number
): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/preparation/board-prompt`,
    { method: 'PUT', body: input, ifMatch: documentRowVersion }
  )
}

export function startLive2DBoardGeneration(
  documentId: string,
  input: Live2DBoardGenerateInput,
  idempotencyKey = newIdempotencyKey()
): Promise<StartLive2DBoardGenerationResult> {
  return live2dApi.request<StartLive2DBoardGenerationResult>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/preparation/board-generations`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

export function uploadLive2DPreparationSource(
  documentId: string,
  file: File,
  documentRowVersion: number
): Promise<Live2DBoardSourceUploadResult> {
  const form = new FormData()
  form.set('file', file)
  return live2dApi.request<Live2DBoardSourceUploadResult>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/preparation/source-uploads`,
    { method: 'POST', body: form, ifMatch: documentRowVersion }
  )
}

export interface StartLayerPsdImportOptions {
  signal?: AbortSignal
}

/** PSD 导入的上传取消只中断请求；服务端最终是否记录候选由运行决定，文档在采用前不变。 */
export function startLayerPsdImport(
  versionId: string,
  file: File,
  options: StartLayerPsdImportOptions = {}
): Promise<StartLayerPsdImportResult> {
  const form = new FormData()
  form.set('file', file)
  return live2dApi.request<StartLayerPsdImportResult>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/psd`,
    {
      method: 'POST',
      body: form,
      ...(options.signal === undefined ? {} : { signal: options.signal })
    }
  )
}

export function startSeeThroughRun(
  versionId: string,
  input: StartLive2DSeeThroughRunInput,
  idempotencyKey = newIdempotencyKey()
): Promise<StartSeeThroughRunResult> {
  return live2dApi.request<StartSeeThroughRunResult>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/see-through-runs`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

/** 绑定助手冻结意图、目标部件与发起时的文档版本；候选由运行收尾后写入编辑运行集合。 */
export function bindRigDocument(documentId: string, rowVersion: number): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/bind`,
    { method: 'POST', ifMatch: rowVersion }
  )
}

export function startRigAgentRun(
  documentId: string,
  input: StartLive2DRigAgentRunInput,
  idempotencyKey = newIdempotencyKey()
): Promise<{
  agentRunId: string
  sessionId: string
  model: { connectionId: string; modelId: string }
}> {
  return live2dApi.request<{
    agentRunId: string
    sessionId: string
    model: { connectionId: string; modelId: string }
  }>(`/api/v1/live2d-documents/${encodeURIComponent(documentId)}/rig-agent-runs`, {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

/** 构建请求只提交绑定确认的 PSD 与画布映射；Binder 版本与其余输入由服务端冻结。 */
export function startModelBuild(
  versionId: string,
  input: StartModelBuildInput,
  idempotencyKey = newIdempotencyKey()
): Promise<StartModelBuildResult> {
  return live2dApi.request<StartModelBuildResult>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/builds`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

/** 构建更新期间只请求任务取消；已有构建与模型保持可读，不改写版本文档。 */
export function cancelModelBuildJob(jobId: string): Promise<JobDto> {
  return live2dApi.request<JobDto>(`/api/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST'
  })
}

/** 交付就绪是项目版本级动作，要求同一构建的已保存验收证据仍然有效。 */
export function requestModelHandoffReady(
  versionId: string,
  buildId: string,
  buildRowVersion: number
): Promise<Live2DProjectVersionDto> {
  return live2dApi.request<Live2DProjectVersionDto>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/handoff-ready`,
    { method: 'POST', body: { buildId }, ifMatch: buildRowVersion }
  )
}

/** 图层助手只返回运行 id；候选由运行收尾后写入文档的编辑运行集合。 */
export function startLayerAgentRun(
  documentId: string,
  input: StartLive2DLayerAgentRunInput,
  idempotencyKey = newIdempotencyKey()
): Promise<{
  agentRunId: string
  sessionId: string
  model: { connectionId: string; modelId: string }
}> {
  return live2dApi.request<{
    agentRunId: string
    sessionId: string
    model: { connectionId: string; modelId: string }
  }>(`/api/v1/live2d-documents/${encodeURIComponent(documentId)}/layer-agent-runs`, {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

/** 生成表情与补层只创建一次状态运行；多个子任务结果由运行收尾拆成独立候选。 */
export function startLayerStateRun(
  documentId: string,
  input: StartLive2DLayerStateRunInput,
  idempotencyKey = newIdempotencyKey()
): Promise<{
  agentRunId: string
  sessionId: string
  model: { connectionId: string; modelId: string }
}> {
  return live2dApi.request<{
    agentRunId: string
    sessionId: string
    model: { connectionId: string; modelId: string }
  }>(`/api/v1/live2d-documents/${encodeURIComponent(documentId)}/layer-state-runs`, {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

/** 保存部件归组确认；基础层变化后旧确认自动失效，由服务端返回最新视图。 */
export function saveFacialParts(documentId: string, input: SaveFacialPartsInput): Promise<FacialPartsView> {
  return live2dApi.request<FacialPartsView>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/facial-parts`,
    { method: 'PUT', body: input }
  )
}
