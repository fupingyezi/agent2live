import type {
  AgentApprovalDecision,
  AgentAskUserAnswers,
  DecisionLive2DAuditInput,
  GenerateReadyArtInput,
  JobDto,
  LayerOperation,
  Live2DPreparationPlanStartResult,
  Live2DBoardGenerateInput,
  Live2DBoardPromptInput,
  Live2DBoardPromptReplaceInput,
  Live2DBoardSourceUploadResult,
  Live2DReadyArtRunsStartResult,
  Live2DReadyArtUploadResult,
  PlanPreparationInput,
  RecordModelStageValidationInput,
  StartLive2DAuditInput,
  StartLive2DLayerAgentRunInput,
  StartLive2DRigAgentRunInput,
  StartLive2DSeeThroughRunInput,
  StartModelBuildInput
} from '@agent2live/contracts'
import { newIdempotencyKey } from '@studio/api'
import { live2dApi } from './client'
import { getLive2DProject } from './queries'
import type {
  Live2DAuditDto,
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto,
  Live2DStage,
  ModelBuildDto,
  ModelImportStartResult,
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

export interface StartLive2DAuditResult {
  auditId: string
  agentRunId: string
}

export interface SteerAgentRunInput {
  text: string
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

export function startLive2DAudit(
  versionId: string,
  input: StartLive2DAuditInput,
  idempotencyKey = newIdempotencyKey()
): Promise<StartLive2DAuditResult> {
  return live2dApi.request<StartLive2DAuditResult>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/audits`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

export function decideLive2DAudit(
  versionId: string,
  auditId: string,
  input: DecisionLive2DAuditInput
): Promise<Live2DAuditDto> {
  return live2dApi.request<Live2DAuditDto>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/audits/${encodeURIComponent(auditId)}/decisions`,
    { method: 'POST', body: input }
  )
}

export function markLive2DPreparationReady(
  versionId: string,
  auditId: string,
  documentRowVersion: number
): Promise<Live2DDocumentDto> {
  return live2dApi.request<Live2DDocumentDto>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/ready`,
    { method: 'POST', body: { auditId }, ifMatch: documentRowVersion }
  )
}

export function startPreparationPlan(
  documentId: string,
  input: PlanPreparationInput,
  idempotencyKey = newIdempotencyKey()
): Promise<Live2DPreparationPlanStartResult> {
  return live2dApi.request<Live2DPreparationPlanStartResult>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/preparation-plan-runs`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

export function startReadyArtRuns(
  documentId: string,
  input: GenerateReadyArtInput,
  idempotencyKey = newIdempotencyKey()
): Promise<Live2DReadyArtRunsStartResult> {
  return live2dApi.request<Live2DReadyArtRunsStartResult>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/ready-art-runs`,
    { method: 'POST', body: input, idempotencyKey }
  )
}

export function uploadReadyArt(
  documentId: string,
  file: File,
  documentRowVersion: number,
  idempotencyKey = newIdempotencyKey()
): Promise<Live2DReadyArtUploadResult> {
  const form = new FormData()
  form.set('file', file)
  return live2dApi.request<Live2DReadyArtUploadResult>(
    `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/ready-art-uploads`,
    { method: 'POST', body: form, ifMatch: documentRowVersion, idempotencyKey }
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

/** 外部模型包不需要 PSD 与 Binder；服务端同步解压、校验并创建待验收构建。 */
export function importModelPackage(
  versionId: string,
  file: File,
  idempotencyKey = newIdempotencyKey()
): Promise<ModelImportStartResult> {
  const form = new FormData()
  form.set('file', file)
  return live2dApi.request<ModelImportStartResult>(
    `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/model-imports`,
    { method: 'POST', body: form, idempotencyKey }
  )
}

/** 页面验收证据按构建行版本条件写入；服务端只保存证据，不推进交付状态。 */
export function recordModelStageValidation(
  buildId: string,
  input: RecordModelStageValidationInput,
  buildRowVersion: number
): Promise<ModelBuildDto> {
  return live2dApi.request<ModelBuildDto>(
    `/api/v1/model-builds/${encodeURIComponent(buildId)}/stage-validation`,
    { method: 'POST', body: input, ifMatch: buildRowVersion }
  )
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

export function interruptAgentRun(runId: string): Promise<void> {
  return live2dApi.request<void>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/interrupt`, {
    method: 'POST'
  })
}

export function resumeAgentRun(runId: string): Promise<{ runId: string }> {
  return live2dApi.request<{ runId: string }>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST'
  })
}

export function steerAgentRun(runId: string, input: SteerAgentRunInput): Promise<void> {
  return live2dApi.request<void>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/steer`, {
    method: 'POST',
    body: input
  })
}

export function answerAgentRun(runId: string, input: AgentAskUserAnswers): Promise<void> {
  return live2dApi.request<void>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/answers`, {
    method: 'POST',
    body: input
  })
}

export function decideAgentApproval(
  approvalId: string,
  decision: AgentApprovalDecision
): Promise<{ proofId: string }> {
  return live2dApi.request<{ proofId: string }>(
    `/api/v1/agent-approvals/${encodeURIComponent(approvalId)}/decide`,
    { method: 'POST', body: decision }
  )
}
