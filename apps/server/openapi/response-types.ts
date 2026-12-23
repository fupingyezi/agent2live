// Docs-only response shapes. Complex Zod-inferred fields are `unknown` here and
// replaced by the schema registry's Zod overrides; this keeps ts-json-schema-generator
// away from `z.infer` types while preserving accurate OpenAPI models.

export type JobStatus =
  | 'queued'
  | 'leased'
  | 'running'
  | 'waiting_user'
  | 'succeeded'
  | 'failed'
  | 'retrying'
  | 'cancelled'
  | 'unknown_outcome'

export type ArtProjectStage =
  | 'idea_draft'
  | 'prompt_draft'
  | 'prompt_ready'
  | 'generating'
  | 'candidate_review'
  | 'art_version_active'
  | 'live2d_pending'
  | 'blocked'

export interface CharacterDto {
  id: string
  title: string
  summary: string | null
  activeBriefVersionId: string | null
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface CharacterBriefVersion {
  id: string
  characterId: string
  parentVersionId: string | null
  schemaVersion: 'character-brief/1'
  content: unknown
  contentHash: string
  sourceKind: 'user' | 'imported' | 'derived_confirmed'
  createdAt: number
}

export interface ArtProjectForkSlice {
  forkId: string
  parentArtProjectId: string
  rootArtProjectId: string
  sourceKind: 'prompt_version' | 'art_version'
  sourceVersionId: string
  branchLabel: string
  status: 'active' | 'detached'
  parentDeleted: boolean
}

export interface ArtProjectDto {
  id: string
  characterId: string
  title: string
  description: string | null
  stage: ArtProjectStage
  activeVersionId: string | null
  activePromptVersionId: string | null
  forkedFrom: ArtProjectForkSlice | null
  createdAt: number
  updatedAt: number
  rowVersion: number
  deletedAt: number | null
}

export interface ForkLinkDto {
  id: string
  childArtProjectId: string
  parentArtProjectId: string
  rootArtProjectId: string
  sourceKind: 'prompt_version' | 'art_version'
  sourceVersionId: string
  sourceHash: string
  branchLabel: string
  status: 'active' | 'detached'
  createdAt: number
  detachedAt: number | null
}

export interface LineageNodeDto {
  artProject: ArtProjectDto
  fork: ForkLinkDto | null
  parentDeleted: boolean
  children: LineageNodeDto[]
}

export interface CharacterLineageDto {
  characterId: string
  roots: LineageNodeDto[]
}

export interface JobDto {
  id: string
  type: string
  status: JobStatus
  attempts: number
  maxAttempts: number
  progress: number | null
  errorCode: string | null
  errorMessage: string | null
  result: unknown
  cancelRequested: boolean
  createdAt: number
  updatedAt: number
}

export interface JobEventDto {
  id: string
  seq: number
  type: 'log' | 'progress' | 'done' | 'error'
  payload: unknown
  createdAt: number
}

export interface AssetDto {
  id: string
  sha256: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  byteSize: number
  width: number | null
  height: number | null
  createdAt: number
}

export interface ProviderModelProfile {
  id: string
  name: string | null
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  capabilities: unknown
}

export interface ProviderConnectionDto {
  id: string
  label: string
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  baseUrl: string | null
  model: string | null
  enabled: boolean
  capabilities: unknown
  models: ProviderModelProfile[]
  modelsRefreshedAt: number | null
  hasSecret: boolean
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface ProviderModelListDto {
  items: ProviderModelProfile[]
}

export interface ProviderProbeDto {
  ok: true
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  model: string | null
  latencyMs: number
  checkedAt: number
  billable: boolean
}

export interface PromptDraftDto {
  id: string
  artProjectId: string
  revision: number
  status: 'active' | 'committed' | 'superseded'
  state: unknown
  contentHash: string
  inputSubmissionId: string | null
  baseVersionId: string | null
  rowVersion: number
  updatedAt: number
}

export interface PromptInputMaterialDto {
  id: string
  assetId: string
  role: string
  note: string
  weight: number
  locked: boolean
  sortOrder: number
}

export interface PromptInputSubmissionDto {
  id: string
  artProjectId: string
  draftId: string
  revision: number
  characterBriefVersionId: string | null
  globalNotes: string
  requirements: unknown[]
  materials: PromptInputMaterialDto[]
}

export interface PromptVersionSummary {
  id: string
  versionNumber: number
  parentVersionId: string | null
  contentHash: string
  createdAt: number
}

export interface PromptVersionDto extends PromptVersionSummary {
  artProjectId: string
  inputSubmissionId: string
  characterBriefVersionId: string | null
  state: unknown
  references: unknown[]
}

export interface PromptWorkspaceDto {
  artProjectId: string
  activeDraft: PromptDraftDto | null
  activePromptVersion: PromptVersionDto | null
  latestSubmission: PromptInputSubmissionDto | null
  versions: PromptVersionSummary[]
}

export interface PromptInputResult {
  submission: PromptInputSubmissionDto
  draft: PromptDraftDto
  warnings: string[]
}

export interface PromptReverseResultDto {
  id: string
  agentRunId: string
  artProjectId: string
  inputSubmissionId: string
  baseDraftId: string
  baseDraftRevision: number
  baseDraftRowVersion: number
  baseContentHash: string
  state: unknown | null
  contentHash: string
  status: 'ready' | 'applied' | 'discarded'
  createdAt: number
}

export interface PromptSuggestionDto {
  fileSources?: unknown[]
  webSources?: unknown[]
  id: string
  artProjectId: string
  agentRunId: string
  baseKind: 'prompt_version' | 'prompt_draft'
  baseVersionId: string | null
  baseDraftId: string | null
  baseDraftRevision: number | null
  baseDraftRowVersion: number | null
  baseContentHash: string
  operations: unknown[]
  warnings: string[]
  intent: string
  status: 'proposed' | 'accepted' | 'rejected' | 'stale'
  acceptedDraftId: string | null
  acceptedDraftRevision: number | null
  createdAt: number
  resolvedAt: number | null
}

export interface ArtVersionDto {
  id: string
  artProjectId: string
  versionNumber: number
  artworkAssetId: string
  promptVersionId: string
  generationId: string | null
  parentVersionId: string | null
  originVersionId: string | null
  sourceKind: 'generated' | 'manual_upload' | 'fork_seed'
  source: unknown
  validation: unknown
  canvasTransform: unknown
  contentHash: string
  createdAt: number
}

export interface ArtVersionListDto {
  items: ArtVersionDto[]
  activeVersionId: string | null
}

export interface ArtVersionMutationDto {
  artVersion: ArtVersionDto
  artProject: ArtProjectDto
}

export type Live2DStage = 'preparation' | 'layers' | 'psd' | 'rig' | 'handoff_ready' | 'handed_off'

export type Live2DDocumentKind = 'preparation' | 'layers' | 'rig'

export interface Live2DProjectDto {
  id: string
  artProjectId: string
  title: string
  activeVersionId: string | null
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface Live2DProjectVersionDto {
  id: string
  live2dProjectId: string
  parentVersionId: string | null
  sourceArtVersionId: string
  sourceArtVersionNumber: number
  versionNumber: number
  stage: Live2DStage
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface Live2DDocumentDto {
  id: string
  live2dProjectVersionId: string
  kind: Live2DDocumentKind
  state: Record<string, unknown>
  contentHash: string
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface ModelBuildDto {
  id: string
  live2dProjectVersionId: string
  sourceKind: 'binder' | 'external_import'
  bindingReadyPsdAssetId: string | null
  preparationDocumentHash: string
  layerState: Record<string, unknown>
  rigState: Record<string, unknown>
  canvasTransform: Record<string, unknown>
  inputManifest: Record<string, unknown>
  inputHash: string
  binderVersion: string
  status: 'queued' | 'running' | 'validation_pending' | 'handoff_ready' | 'failed' | 'unknown_outcome'
  stageValidation: Record<string, unknown>
  jobId: string
  rowVersion: number
  createdAt: number
  finishedAt: number | null
}

export interface ModelBuildListResponse {
  items: ModelBuildDto[]
}

export interface ModelBuildStartResult {
  buildId: string
  jobId: string
}

export interface ModelImportStartResult {
  buildId: string
  artifactId: string
  jobId: string
}

export interface ModelPreviewResponse {
  modelUrl: string
  entry: string
}

export interface Live2DEditOperationDto {
  id: string
  documentId: string
  sequence: number
  source: 'manual' | 'ai'
  status: 'applied' | 'undone' | 'discarded'
  resultRowVersion: number
  createdAt: number
  undoneAt: number | null
}

export type Live2DEditRunStatus = 'preview_ready' | 'accepted' | 'rejected' | 'stale' | 'failed'

export interface Live2DEditRunDto {
  id: string
  agentRunId: string
  resultId: string
  documentId: string
  intent: string
  operationSource: 'manual' | 'ai'
  status: Live2DEditRunStatus
  proposalSchema: string
  proposalHash: string
  baseRowVersion: number
  baseContentHash: string
  context: Record<string, unknown>
  candidateState: Record<string, unknown> | null
  candidateOperations: unknown[] | null
  beforeAssetIds: string[]
  afterAssetIds: string[]
  evidence: Record<string, unknown>
  createdAt: number
  finishedAt: number | null
}

export type Live2DAuditStatus = 'queued' | 'running' | 'preview_ready' | 'failed' | 'stale'

export type SuitabilityOverall = 'pass' | 'warning' | 'blocker' | 'incomplete'

export interface Live2DAuditDecisionDto {
  id: string
  decision: 'acknowledge_warnings' | 'accept_risk'
  checkIds: string[]
  reason: string
}

export interface Live2DAuditDto {
  id: string
  agentRunId: string
  live2dProjectVersionId: string
  subjectAssetId: string
  inputHash: string
  status: Live2DAuditStatus
  overall: SuitabilityOverall
  report: unknown | null
  decisions: Live2DAuditDecisionDto[]
  createdAt: number
  finishedAt: number | null
}

export interface Live2DAuditStartResult {
  auditId: string
  agentRunId: string
}

export interface Live2DAuditListResponse {
  items: Live2DAuditDto[]
}

export interface Live2DEditRunListResponse {
  items: Live2DEditRunDto[]
}

export interface Live2DFacialExpressionResultListResponse {
  items: unknown[]
}

export interface Live2DFacialPartsViewResponse {
  parts: unknown
  saved: boolean
  rowVersion: number | null
}

export interface Live2DBoardPromptStartResult {
  agentRunId: string
  sessionId: string
}

export interface Live2DBoardGenerationStartResult {
  agentRunId: string
}

export interface Live2DBoardSourceUploadResult {
  assetId: string
  document: Live2DDocumentDto
}

export interface Live2DPreparationPlanStartResult {
  agentRunId: string | null
  planHash: string
}

export interface Live2DReadyArtRunStartResult {
  candidateIndex: number
  agentRunId: string
  editRunId: string | null
}

export interface Live2DReadyArtRunsStartResult {
  items: Live2DReadyArtRunStartResult[]
}

export interface Live2DReadyArtUploadResult {
  assetId: string
  auditId: string
}

export interface Live2DLayerImportStartResult {
  agentRunId: string
  psdAssetId: string
}

export interface Live2DSeeThroughRunStartResult {
  agentRunId: string
}

export interface Live2DSeeThroughModesResponse {
  modes: Array<'private_worker' | 'hf_space'>
}

export interface Live2DLayerRunSummaryDto {
  id: string
  definitionId: string
  status: AgentRunStatus
  createdAt: number
  finishedAt: number | null
  errorCode: string | null
}

export interface Live2DLayerRunListResponse {
  items: Live2DLayerRunSummaryDto[]
}

export interface Live2DLayerAgentRunStartResult {
  agentRunId: string
  sessionId: string
}

export interface Live2DRigCapabilities {
  requiresProject: boolean
  available: boolean
  reason: string | null
}

export interface Live2DRigAgentRunStartResult {
  agentRunId: string
  sessionId: string
}

export interface GenerationCandidateDto {
  id: string
  generationId: string
  assetId: string
  asset: AssetDto | null
  status: 'ready' | 'accepted' | 'rejected' | 'expired'
  validation: unknown
  acceptedArtVersionId: string | null
  createdAt: number
}

export interface GenerationDto {
  id: string
  artProjectId: string
  promptVersionId: string
  baseArtVersionId: string | null
  providerConnectionId: string | null
  modelId: string | null
  agentRunId: string
  status: JobStatus
  attempts: number
  errorCode: string | null
  errorMessage: string | null
  progress: number | null
  count: number
  size: string
  seed: number | null
  droppedBlockIds: string[]
  compiledWarnings: string[]
  request: unknown
  requestHash: string
  candidates: GenerationCandidateDto[]
  createdAt: number
  updatedAt: number
}

export interface ForkResultDto {
  fork: ForkLinkDto
  childArtProject: ArtProjectDto
  seedPromptVersion: PromptVersionDto
  seedArtVersion: ArtVersionDto | null
}

export interface ForkLinkMutationDto {
  fork: ForkLinkDto
  childArtProject: ArtProjectDto
}

export interface CharacterBackupDto {
  id: string
  characterId: string
  jobId: string
  formatVersion: 1
  status: JobStatus
  createdAt: number
  completedAt: number | null
  fileSize: number | null
  sha256: string | null
  downloadPath: string | null
  errorCode: string | null
}

export type AgentRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_user'
  | 'waiting_child'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown_outcome'

export interface AgentRunResponse {
  id: string
  definitionId: string
  definitionVersion: string
  scope: { kind: string; id: string }
  status: AgentRunStatus
  inputHash: string
  output: unknown
  errorCode: string | null
  createdAt: number
  finishedAt: number | null
  parentRunId?: string | null
  depth?: number
  sessionId?: string
  causedByRunId?: string | null
}

export interface AgentChildRunListResponse {
  items: AgentRunResponse[]
}

export interface AgentEventResponse {
  schemaVersion: 'agent-chunk/2'
  eventId: string
  runId: string
  parentRunId: string | null
  seq: number
  kind: string
  emittedAt: number
  eventHash: string
  payload: unknown
  surfaceOp: 'append' | 'replace' | 'none'
  sourceEventSeqs?: number[]
  messageId?: string
  source?: unknown
}

export interface AgentEventListResponse {
  items: AgentEventResponse[]
}

export interface AgentDefinitionDebugDto {
  id: string
  version: string
  executionMode: 'model' | 'tool_workflow'
  systemPrompt: string
  allowedTools: string[]
  toolSideEffects: Array<{
    toolId: string
    sideEffect: 'none' | 'read' | 'proposal' | 'workspace-write' | 'external' | null
  }>
  proposalSchema: string
  ambiguityHandling: 'fail_with_questions' | 'ask'
  projection: { id: string; version: string } | null
  limits: {
    tokenBudget?: number
    contextBudgetTokens?: number
    approvalTimeoutMs?: number
  }
  internal: boolean
}

export interface AgentDefinitionDebugListResponse {
  items: AgentDefinitionDebugDto[]
}

export interface AgentSessionStateResponse {
  draft: string
  model: {
    connectionId: string
    modelId: string
  } | null
  scrollTop: number
}

export type AgentSessionMessageResponse =
  | {
      id: string
      role: 'system'
      text: string
      at: number
      runId: string
      kind?: 'subagent-settled'
    }
  | {
      id: string
      role: 'user'
      source: 'input' | 'steer' | 'inject' | 'repair'
      text: string
      at: number
      runId: string
    }
  | {
      id: string
      role: 'assistant'
      text: string
      at: number
      runId: string
      toolCalls?: Array<{
        id: string
        name: string
        argumentsJson: string
      }>
      senderSessionId?: string
    }
  | {
      id: string
      role: 'tool'
      text: string
      at: number
      runId: string
      toolCallId: string
    }

export interface AgentSessionResponse {
  id: string
  entrypoint: string | null
  scope: { kind: string; id: string } | null
  title: string
  titleSource: 'auto' | 'manual'
  state: AgentSessionStateResponse
  messages: AgentSessionMessageResponse[]
  rowVersion: number
  activeRunId: string | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
  runs: AgentRunResponse[]
}

export interface AgentSessionSummaryResponse {
  id: string
  entrypoint: string
  scope: { kind: string; id: string }
  title: string
  titleSource: 'auto' | 'manual'
  hasDraft: boolean
  activeRunId: string | null
  lastRunStatus: AgentRunStatus | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface AgentSessionSummaryListResponse {
  items: AgentSessionSummaryResponse[]
}

export interface AgentRunStartResult {
  runId: string
}

export interface AgentRuntimeCapabilitiesResponse {
  sandbox: {
    available: boolean
    backend: string
    profileVersion: string
    runtimeVersion: string | null
    reason: string | null
  }
}

export type AgentApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired'

export interface AgentApprovalResponse {
  id: string
  runId: string
  toolId: string
  status: AgentApprovalStatus
  createdAt: number
  resolvedAt: number | null
}

export type AgentPendingApprovalResponse = AgentApprovalResponse | null

export interface SkillApprovalResponse {
  id: string
  version: string
  hash: string
  title: string
  status: 'active' | 'pending_reapproval'
  allowedTools: string[]
  createdAt: number
}

export interface ProjectTreeDto {
  root: ArtProjectDto
  roots: ArtProjectDto[]
  children: ArtProjectDto[]
  forks: Array<{
    id: string
    childArtProjectId: string
    parentArtProjectId: string
    rootArtProjectId: string
    sourceKind: 'prompt_version' | 'art_version'
    sourceVersionId: string
    branchLabel: string
    status: 'active' | 'detached'
    parentDeleted: boolean
  }>
}

export interface FieldError {
  path: string
  code: string
  messageKey: string
}

export interface ProblemDetails {
  type: string
  title: string
  status: number
  detail: string
  instance: string
  schemaVersion: 'error/1'
  requestId: string
  traceId: string
  retryable: boolean
  retryAfterMs: number | null
  error: {
    code: string
    category: string
    severity: 'info' | 'warning' | 'error' | 'fatal'
    messageKey: string
    userAction: string
    details: unknown
    fieldErrors: FieldError[]
  }
  supportId: string
}

export interface HealthResponse {
  schemaVersion: 'health/1'
  ok: true
  pid: number
  uptimeMs: number
  startedAt: string
  runtime: { node: string; modules: string; electron: string | null }
  data: { db: boolean; events: boolean }
  db?: { schemaVersion: 'sqlite/1'; migration: string | null; wal: boolean; vectorDim: 768 }
}

export interface SseEvent {
  schemaVersion: 'event/1'
  seq: number
  type: string
  scope: { kind: 'project' | 'character' | 'job' | 'agent' | 'system'; id: string }
  payload: unknown
  requestId: string | null
  traceId: string | null
  createdAt: number
}

export interface CharacterListResponse {
  items: CharacterDto[]
}
export interface CharacterBriefVersionListResponse {
  characterId: string
  activeVersionId: string | null
  items: CharacterBriefVersion[]
}
export interface PromptCommitResult {
  version: PromptVersionDto
  artProject: ArtProjectDto
}
export interface PromptVersionListResponse {
  items: PromptVersionSummary[]
}
export interface PromptSyncConflict {
  blockId: string
  message: string
}
export interface PromptSyncResultDto {
  state: unknown
  conflicts: PromptSyncConflict[]
  warnings: string[]
}
export interface PromptReverseResultListResponse {
  items: PromptReverseResultDto[]
}
export interface PromptReverseApplyResult {
  result: PromptReverseResultDto
  draft: PromptDraftDto
}
export interface PromptSuggestionAcceptResult {
  suggestion: PromptSuggestionDto
  draft: PromptDraftDto
}
export interface GenerationListResponse {
  items: GenerationDto[]
}
export interface JobEventListResponse {
  items: JobEventDto[]
}
export interface ProviderListResponse {
  items: ProviderConnectionDto[]
}
export interface CharacterBackupListResponse {
  items: CharacterBackupDto[]
}
export interface Live2DProjectListResponse {
  items: Live2DProjectDto[]
}
export interface Live2DProjectVersionListResponse {
  items: Live2DProjectVersionDto[]
}
export interface Live2DDocumentListResponse {
  items: Live2DDocumentDto[]
}
export interface Live2DEditOperationListResponse {
  items: Live2DEditOperationDto[]
}

export interface PetExtensionItemDto {
  id: string
  extensionKind: string
  source: string
  name: string
  description: string
  version: string | null
  contentHash: string
  status: string
  enabled: boolean
  readOnly: boolean
  rowVersion: number
  transport?: string
  connectionStatus?: string
  toolCount?: number
  approval?: string
  fileCount?: number
  allowedToolCount?: number
}

export interface PetExtensionGroupsResponse {
  schemaVersion: string
  tools: unknown
  mcpServers: unknown
  skills: unknown
  counts: unknown
}

export interface PetExtensionMutationResponse {
  id: string
  extensionKind: string
  enabled: boolean
  rowVersion: number
}

export interface CustomToolListResponse {
  items: PetExtensionItemDto[]
}

export interface CustomToolPreviewResponse {
  id: string
  version: string
  name: string
  description: string
  contentHash: string
  manifest: unknown
}

export interface CustomToolCommitResponse {
  items: PetExtensionItemDto[]
}

export interface McpImportPreviewResponse {
  candidates: unknown[]
  issues: unknown[]
}

export interface McpImportCommitResponse {
  items: unknown[]
}

export interface SkillPreviewResponse {
  id: string
  version: string
  title: string
  description: string
  manifest: unknown
  files: unknown[]
  contentHash: string
  source: string
  includedInPet: boolean
  modelInvocable: boolean
  userInvocable: boolean
}

export interface SkillInstallResponse {
  id: string
  version: string
  title: string
  contentHash: string
  source: string
  includedInPet: boolean
  modelInvocable: boolean
  userInvocable: boolean
  enabled: boolean
}

export interface SkillListResponse {
  items: SkillInstallResponse[]
}

export interface AgentListResponse {
  items: unknown[]
}

export interface ExternalAgentResponse {
  id: string
  source: string
  app: string
  name: string
  version: string | null
  detectionStatus: string
  processStatus: string
  connectionStatus: string
  controlChannels: string[]
  allowedWorkspaces: string[]
  permissionOverrides: unknown
  monitorEnabled: boolean
  queryForwardEnabled: boolean
  summaryEnabled: boolean
  enabled: boolean
  rowVersion: number
  checkedAt: number | null
}

export interface PermissionPolicyListResponse {
  items: unknown[]
}

export interface PermissionPolicyResponse {
  capability: string
  decision: string
  options: unknown
  rowVersion: number
  updatedAt: number
}

export interface AboutResponse {
  appName: string
  appVersion: string
  runtime: unknown
  dataDirectory: string
  licenses: unknown[]
}

export interface PetModelImportResult {
  importId: string
  artifactId: string
  displayName: string
  entry: string
  capabilities: {
    motions: string[]
    expressions: number
    physics: boolean
    pose: boolean
  }
}

export interface PetDto {
  id: string
  name: string
  characterId: string
  avatarAssetId: string | null
  activeModelId: string
  window: {
    x: number
    y: number
    displayId: number
    scale: number
    clickThrough: boolean
  }
  enabled: boolean
  lastStartedAt: number | null
  rowVersion: number
  createdAt: number
  updatedAt: number
}

export interface PetEligibleModelDto {
  modelId: string
  characterId: string
  characterName: string
  title: string
  artVersionNumber: number
  sourceKind: 'binder' | 'external_import'
  releasedAt: number
  previewAssetId: string | null
  available: boolean
}

export interface PetListResponse {
  items: PetDto[]
}

export interface PetEligibleModelListResponse {
  items: PetEligibleModelDto[]
}

export interface PetLaunchDto {
  id: string
  petId: string
  artifactId: string
  bindingId: string
  status: 'pending' | 'committed' | 'failed' | 'expired'
  errorCode: string | null
  expiresAt: number
  createdAt: number
  finishedAt: number | null
}

export interface PetLaunchStartResult {
  launchId: string
  expiresAt: number
}

export type PetModelUpdateStartResult =
  | { kind: 'applied'; pet: PetDto }
  | { kind: 'launch'; launchId: string; expiresAt: number }

export interface StartPetChatResult {
  sessionId: string
  runId: string
  model: { connectionId: string; modelId: string }
}

export interface PetMemoryDto {
  id: string
  spaceId: string
  kind: 'fact' | 'preference' | 'event' | 'summary'
  content: string
  sourceKind: 'chat' | 'user' | 'task'
  sourceRef: string | null
  status: 'pending' | 'active' | 'superseded' | 'deleted'
  importance: number
  confidence: number | null
  supersedesId: string | null
  previousContent?: string | null
  expiresAt: number | null
  tombstonedAt: number | null
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface PetMemoryListResult {
  items: PetMemoryDto[]
  nextCursor: string | null
}

export interface ExternalTaskDto {
  id: string
  source: 'claude' | 'codex'
  externalRunId: string
  eventId: string
  projectLabel: string
  activityLabel: string | null
  status: 'working' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  startedAt: number
  updatedAt: number
  durationMs: number
  completedAt: number | null
  expiresInMs: number | null
  rowVersion: number
}

export type ExternalTaskSourceStatus =
  | 'unsupported'
  | 'not_installed'
  | 'pending_trust'
  | 'installed'
  | 'active'
  | 'error'

export type ExternalTaskSourceConfigState =
  | 'unsupported'
  | 'not_installed'
  | 'pending_trust'
  | 'installed'
  | 'error'

export interface ExternalTaskSourceHealth {
  source: 'claude' | 'codex'
  status: ExternalTaskSourceStatus
  available: boolean
  reasonCode: string | null
  lastSyncAt: number | null
}

export interface ExternalTaskListResult {
  available: boolean
  items: ExternalTaskDto[]
  sources: ExternalTaskSourceHealth[]
}

export interface ExternalTaskSourceDto {
  source: 'claude' | 'codex'
  enabled: boolean
  installationId: string | null
  configState: ExternalTaskSourceConfigState
  reasonCode: string | null
  status: ExternalTaskSourceStatus
  available: boolean
  lastSyncAt: number | null
  rowVersion: number
  updatedAt: number
}

export interface ExternalTaskSourceListResult {
  items: ExternalTaskSourceDto[]
}

export interface IngestExternalTaskResult {
  accepted: boolean
  deduplicated: boolean
  completedTransition: boolean
}

export interface PetMonitorSettings {
  petId: string
  statusBarEnabled: boolean
  completeAlertEnabled: boolean
  rowVersion: number
  updatedAt: number
}

export interface PetRuntimeDto {
  petId: string
  artifactId: string
  artifactHash: string
  bindingId: string
  personaVersionId: string
  personaName: string
  personaSummary: string | null
  modelUrl: string
  window: PetDto['window']
  motionMap: Record<string, string>
  modelError: { code: string } | null
  updateAvailable: boolean
}

export const responseTypeNames = [
  'HealthResponse',
  'SseEvent',
  'CharacterDto',
  'CharacterListResponse',
  'CharacterBriefVersion',
  'CharacterBriefVersionListResponse',
  'ArtProjectDto',
  'ProjectTreeDto',
  'CharacterLineageDto',
  'ForkResultDto',
  'ForkLinkMutationDto',
  'PromptInputResult',
  'PromptInputSubmissionDto',
  'PromptDraftDto',
  'PromptCommitResult',
  'PromptWorkspaceDto',
  'PromptVersionSummary',
  'PromptVersionListResponse',
  'PromptVersionDto',
  'PromptSyncConflict',
  'PromptSyncResultDto',
  'PromptReverseResultDto',
  'PromptReverseResultListResponse',
  'PromptReverseApplyResult',
  'PromptSuggestionDto',
  'PromptSuggestionAcceptResult',
  'GenerationDto',
  'GenerationCandidateDto',
  'GenerationListResponse',
  'ArtVersionDto',
  'ArtVersionListDto',
  'ArtVersionMutationDto',
  'Live2DProjectDto',
  'Live2DProjectListResponse',
  'Live2DProjectVersionDto',
  'Live2DProjectVersionListResponse',
  'Live2DDocumentDto',
  'Live2DDocumentListResponse',
  'ModelBuildDto',
  'ModelBuildListResponse',
  'ModelBuildStartResult',
  'ModelImportStartResult',
  'ModelPreviewResponse',
  'Live2DEditOperationDto',
  'Live2DEditOperationListResponse',
  'Live2DEditRunDto',
  'Live2DEditRunListResponse',
  'Live2DFacialExpressionResultListResponse',
  'Live2DFacialPartsViewResponse',
  'Live2DBoardPromptStartResult',
  'Live2DBoardGenerationStartResult',
  'Live2DBoardSourceUploadResult',
  'Live2DAuditDecisionDto',
  'Live2DAuditDto',
  'Live2DAuditStartResult',
  'Live2DAuditListResponse',
  'Live2DPreparationPlanStartResult',
  'Live2DReadyArtRunStartResult',
  'Live2DReadyArtRunsStartResult',
  'Live2DReadyArtUploadResult',
  'Live2DLayerImportStartResult',
  'Live2DSeeThroughRunStartResult',
  'Live2DSeeThroughModesResponse',
  'Live2DLayerRunSummaryDto',
  'Live2DLayerRunListResponse',
  'Live2DLayerAgentRunStartResult',
  'Live2DRigCapabilities',
  'Live2DRigAgentRunStartResult',
  'JobDto',
  'JobEventDto',
  'JobEventListResponse',
  'ProviderConnectionDto',
  'ProviderModelProfile',
  'ProviderProbeDto',
  'ProviderModelListDto',
  'ProviderListResponse',
  'AssetDto',
  'CharacterBackupDto',
  'CharacterBackupListResponse',
  'FileGrantCatalog',
  'AssistantToolStatuses',
  'PendingToolReviews',
  'WebSettings',
  'WebSourceListResponse',
  'UserTaskDto',
  'UserTaskListResponse',
  'UserTaskNoticeResponse',
  'AgentRunResponse',
  'AgentChildRunListResponse',
  'AgentEventResponse',
  'AgentEventListResponse',
  'AgentDefinitionDebugDto',
  'AgentDefinitionDebugListResponse',
  'AgentSessionResponse',
  'AgentSessionSummaryResponse',
  'AgentSessionSummaryListResponse',
  'AgentRunStartResult',
  'AgentRuntimeCapabilitiesResponse',
  'AgentApprovalResponse',
  'AgentPendingApprovalResponse',
  'SkillApprovalResponse',
  'PetExtensionItemDto',
  'PetExtensionGroupsResponse',
  'PetExtensionMutationResponse',
  'CustomToolListResponse',
  'CustomToolPreviewResponse',
  'CustomToolCommitResponse',
  'McpImportPreviewResponse',
  'McpImportCommitResponse',
  'SkillPreviewResponse',
  'SkillInstallResponse',
  'SkillListResponse',
  'AgentListResponse',
  'ExternalAgentResponse',
  'PermissionPolicyListResponse',
  'PermissionPolicyResponse',
  'AboutResponse',
  'PetModelImportResult',
  'PetDto',
  'PetEligibleModelDto',
  'PetListResponse',
  'PetEligibleModelListResponse',
  'PetLaunchDto',
  'PetLaunchStartResult',
  'PetModelUpdateStartResult',
  'StartPetChatResult',
  'PetMemoryDto',
  'PetMemoryListResult',
  'ExternalTaskDto',
  'ExternalTaskSourceHealth',
  'ExternalTaskListResult',
  'ExternalTaskSourceDto',
  'ExternalTaskSourceListResult',
  'IngestExternalTaskResult',
  'PetMonitorSettings',
  'PetRuntimeDto',
  'ProblemDetails',
  'PromptSpecV2',
  'PromptReference',
  'PromptRequirement',
  'PromptOperation',
  'ProviderCapabilities',
  'GenerationRequestDisplay',
  'ReferencePlan'
] as const

export type ResponseTypeName = (typeof responseTypeNames)[number]
