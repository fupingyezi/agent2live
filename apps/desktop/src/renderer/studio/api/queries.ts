import { ApiClient, newIdempotencyKey } from './client'
import type { AgentApprovalDecision, AgentAskUserAnswers, CreateAgentRunRequest } from '@agent2live/contracts'
import type { ProviderModelsPreviewInput } from '@agent2live/contracts/provider-catalog'
import type {
  CreateProviderConnectionInput,
  PromptInputMultipartMetadata,
  ProviderProbeInput,
  UpdateProviderConnectionInput
} from '@agent2live/contracts/api'
import type {
  ArtProjectDto,
  AgentRunDto,
  ArtVersionDto,
  ArtVersionListDto,
  ArtVersionMutationDto,
  AgentApprovalDto,
  AssetDto,
  CharacterBackupDto,
  CharacterDto,
  CharacterLineageDto,
  CreateArtProjectInput,
  CreateCharacterInput,
  CreateForkInput,
  ForkLinkMutationDto,
  ForkResultDto,
  GenerationDto,
  ItemsResponse,
  JobDto,
  JobEventDto,
  MaterialRole,
  PromptDraftDto,
  PromptRequirement,
  PromptReverseResultDto,
  PromptSuggestionDto,
  PromptSpecV2,
  PromptSyncInput,
  PromptSyncResultDto,
  PromptVersionDto,
  PromptVersionSummaryDto,
  PromptWorkspaceDto,
  ProviderConnectionDto,
  ProviderModelProfile,
  ProviderProbeDto,
  SubmitPromptInputResult
} from './types'
import { streamAgentRun } from './agent-run-events'
import type { AgentRunEventEnvelope } from './agent-run-events'

function getLocalServiceInfo(): ReturnType<NonNullable<Window['agent2live']>['getLocalServiceInfo']> {
  const bridge = window.agent2live
  if (!bridge) return Promise.reject(new Error('agent2live preload bridge is unavailable'))
  return bridge.getLocalServiceInfo()
}

export const api = new ApiClient({ getLocalServiceInfo })

export function withSignal(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

export async function listCharacters(signal?: AbortSignal): Promise<CharacterDto[]> {
  const response = await api.request<ItemsResponse<CharacterDto>>('/api/v1/characters', withSignal(signal))
  return response.items
}

export function getCharacter(characterId: string, signal?: AbortSignal): Promise<CharacterDto> {
  return api.request<CharacterDto>(
    `/api/v1/characters/${encodeURIComponent(characterId)}`,
    withSignal(signal)
  )
}

export function createCharacter(
  input: CreateCharacterInput,
  idempotencyKey = newIdempotencyKey()
): Promise<CharacterDto> {
  return api.request<CharacterDto>('/api/v1/characters', {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

export function deleteCharacter(characterId: string, rowVersion: number): Promise<void> {
  return api.request<void>(`/api/v1/characters/${encodeURIComponent(characterId)}`, {
    method: 'DELETE',
    ifMatch: rowVersion
  })
}

export function updateCharacter(
  characterId: string,
  input: { title?: string; summary?: string | null },
  ifMatch: number
): Promise<CharacterDto> {
  return api.request<CharacterDto>(`/api/v1/characters/${encodeURIComponent(characterId)}`, {
    method: 'PATCH',
    body: input,
    ifMatch
  })
}

export async function getCharacterLineage(
  characterId: string,
  signal?: AbortSignal
): Promise<CharacterLineageDto> {
  return api.request<CharacterLineageDto>(
    `/api/v1/art-projects/tree?characterId=${encodeURIComponent(characterId)}`,
    withSignal(signal)
  )
}

export function createArtProject(
  characterId: string,
  input: CreateArtProjectInput,
  idempotencyKey = newIdempotencyKey()
): Promise<ArtProjectDto> {
  return api.request<ArtProjectDto>(`/api/v1/characters/${encodeURIComponent(characterId)}/art-projects`, {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

export function getArtProject(projectId: string, signal?: AbortSignal): Promise<ArtProjectDto> {
  return api.request<ArtProjectDto>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}`,
    withSignal(signal)
  )
}

export function getJob(jobId: string, signal?: AbortSignal): Promise<JobDto> {
  return api.request<JobDto>(`/api/v1/jobs/${encodeURIComponent(jobId)}`, withSignal(signal))
}

export async function listJobEvents(jobId: string, after = 0, signal?: AbortSignal): Promise<JobEventDto[]> {
  const response = await api.request<ItemsResponse<JobEventDto>>(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/events?after=${encodeURIComponent(String(after))}`,
    withSignal(signal)
  )
  return response.items
}

export function getAssetContent(assetId: string, signal?: AbortSignal): Promise<Blob> {
  return api.requestBlob(`/api/v1/assets/${encodeURIComponent(assetId)}/content`, withSignal(signal))
}

export async function listProviders(signal?: AbortSignal): Promise<ProviderConnectionDto[]> {
  const response = await api.request<ItemsResponse<ProviderConnectionDto>>(
    '/api/v1/providers',
    withSignal(signal)
  )
  return response.items
}

export function getPromptWorkspace(projectId: string, signal?: AbortSignal): Promise<PromptWorkspaceDto> {
  return api.request<PromptWorkspaceDto>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt`,
    withSignal(signal)
  )
}

export function createPromptDraft(
  projectId: string,
  from:
    | 'active_version'
    | 'empty'
    | {
        from: 'version'
        versionId: string
      },
  idempotencyKey = newIdempotencyKey()
): Promise<PromptDraftDto> {
  return api.request<PromptDraftDto>(`/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt-drafts`, {
    method: 'POST',
    body: typeof from === 'string' ? { from } : from,
    idempotencyKey
  })
}

export function savePromptDraft(
  projectId: string,
  draftId: string,
  state: PromptSpecV2,
  ifMatch: number
): Promise<PromptDraftDto> {
  return api.request<PromptDraftDto>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt-drafts/${encodeURIComponent(draftId)}`,
    { method: 'PATCH', body: { state }, ifMatch }
  )
}

export function commitPromptDraft(
  projectId: string,
  draftId: string,
  ifMatch: number,
  acknowledgeUncoveredRequirements: boolean,
  idempotencyKey = newIdempotencyKey()
): Promise<{ version: PromptVersionDto; artProject: ArtProjectDto }> {
  return api.request<{ version: PromptVersionDto; artProject: ArtProjectDto }>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt-drafts/${encodeURIComponent(draftId)}/commit`,
    {
      method: 'POST',
      body: { acknowledgeUncoveredRequirements },
      ifMatch,
      idempotencyKey
    }
  )
}

export async function submitPromptInput(
  projectId: string,
  metadata: Omit<PromptInputMultipartMetadata, 'materials'> & {
    materials: PromptInputMultipartMetadata['materials']
  },
  files: Map<string, File>,
  ifMatch: number | null
): Promise<SubmitPromptInputResult> {
  const form = new FormData()
  form.set('metadata', JSON.stringify(metadata))
  for (const [field, file] of files) form.set(field, file)
  return api.request<SubmitPromptInputResult>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt-inputs`,
    {
      method: 'POST',
      body: form,
      ifMatch
    }
  )
}

export async function listPromptVersions(
  projectId: string,
  signal?: AbortSignal
): Promise<PromptVersionSummaryDto[]> {
  const response = await api.request<ItemsResponse<PromptVersionSummaryDto>>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt-versions`,
    withSignal(signal)
  )
  return response.items
}

export function getPromptVersion(
  projectId: string,
  versionId: string,
  signal?: AbortSignal
): Promise<PromptVersionDto> {
  return api.request<PromptVersionDto>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt-versions/${encodeURIComponent(versionId)}`,
    withSignal(signal)
  )
}

export function createArtworkAgentRun(input: CreateAgentRunRequest): Promise<{ runId: string }> {
  return api.request<{ runId: string }>('/api/v1/agent-runs', {
    method: 'POST',
    body: input,
    idempotencyKey: input.idempotencyKey
  })
}

export function getAgentRun(runId: string, signal?: AbortSignal): Promise<AgentRunDto> {
  return api.request<AgentRunDto>(`/api/v1/agent-runs/${encodeURIComponent(runId)}`, withSignal(signal))
}

/** 运行历史独立于 SSE 先加载；SSE 只从最后一条历史记录之后续流。 */
export async function getAgentRunHistory(
  runId: string,
  after = 0,
  signal?: AbortSignal
): Promise<AgentRunEventEnvelope[]> {
  const response = await api.request<{ items: AgentRunEventEnvelope[] }>(
    `/api/v1/agent-runs/${encodeURIComponent(runId)}/events/history?after=${String(after)}`,
    withSignal(signal)
  )
  return response.items
}

export function getPendingAgentApproval(
  runId: string,
  signal?: AbortSignal
): Promise<AgentApprovalDto | null> {
  return api.request<AgentApprovalDto | null>(
    `/api/v1/agent-runs/${encodeURIComponent(runId)}/approvals/pending`,
    withSignal(signal)
  )
}

export function interruptAgentRun(runId: string): Promise<void> {
  return api.request<void>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/interrupt`, {
    method: 'POST'
  })
}

export function resumeAgentRun(runId: string): Promise<{ runId: string }> {
  return api.request<{ runId: string }>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST'
  })
}

export function steerAgentRun(runId: string, input: { text: string }): Promise<void> {
  return api.request<void>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/steer`, {
    method: 'POST',
    body: input
  })
}

export function answerAgentRun(runId: string, input: AgentAskUserAnswers): Promise<void> {
  return api.request<void>(`/api/v1/agent-runs/${encodeURIComponent(runId)}/answers`, {
    method: 'POST',
    body: input
  })
}

export function decideAgentApproval(
  approvalId: string,
  decision: AgentApprovalDecision
): Promise<{ proofId: string }> {
  return api.request<{ proofId: string }>(
    `/api/v1/agent-approvals/${encodeURIComponent(approvalId)}/decide`,
    { method: 'POST', body: decision }
  )
}

/** 查询是事实来源，SSE 只负责等待终态；断线续读由共享订阅器处理。 */
export async function waitForAgentRun(runId: string, signal?: AbortSignal): Promise<AgentRunDto> {
  let terminalStatus: AgentRunDto['status'] | null = null
  await streamAgentRun(
    runId,
    0,
    (item) => {
      if (item.kind === 'finished') terminalStatus = item.status
    },
    signal ?? new AbortController().signal
  )
  const run = await getAgentRun(runId, signal)
  if (terminalStatus !== 'completed' || run.status !== 'completed') {
    throw new Error(
      `AgentRun ${runId} ended in ${terminalStatus ?? run.status}${run.errorCode ? ` (${run.errorCode})` : ''}`
    )
  }
  return run
}

export function getPromptReverseResultByAgentRun(
  runId: string,
  signal?: AbortSignal
): Promise<PromptReverseResultDto> {
  return api.request<PromptReverseResultDto>(
    `/api/v1/prompt-reverse-results/by-agent-run/${encodeURIComponent(runId)}`,
    withSignal(signal)
  )
}

export function getPromptSuggestionByAgentRun(
  runId: string,
  signal?: AbortSignal
): Promise<PromptSuggestionDto> {
  return api.request<PromptSuggestionDto>(
    `/api/v1/prompt-suggestions/by-agent-run/${encodeURIComponent(runId)}`,
    withSignal(signal)
  )
}

export function getPromptSyncResultByAgentRun(
  runId: string,
  signal?: AbortSignal
): Promise<PromptSyncResultDto> {
  return api.request<PromptSyncResultDto>(
    `/api/v1/prompt-sync-results/by-agent-run/${encodeURIComponent(runId)}`,
    withSignal(signal)
  )
}

export function getGenerationByAgentRun(runId: string, signal?: AbortSignal): Promise<GenerationDto> {
  return api.request<GenerationDto>(
    `/api/v1/generations/by-agent-run/${encodeURIComponent(runId)}`,
    withSignal(signal)
  )
}

export function requestPromptReverse(
  projectId: string,
  input: { providerConnectionId: string; modelId?: string },
  idempotencyKey = newIdempotencyKey()
): Promise<{ runId: string }> {
  return createArtworkAgentRun({
    definitionId: 'artwork.prompt.reverse',
    definitionVersion: '1.0.0',
    scope: { kind: 'artProject', id: projectId },
    context: { operation: 'prompt.reverse' },
    provider: {
      connectionId: input.providerConnectionId,
      modelId: input.modelId ?? 'mock-chat'
    },
    idempotencyKey
  })
}

export function requestPromptSync(
  projectId: string,
  draftId: string,
  input: PromptSyncInput,
  ifMatch: number,
  idempotencyKey = newIdempotencyKey()
): Promise<{ runId: string }> {
  return createArtworkAgentRun({
    definitionId: 'artwork.prompt.sync',
    definitionVersion: '1.0.0',
    scope: { kind: 'artProject', id: projectId },
    context: {
      operation: 'prompt.sync',
      draftId,
      expectedDraftRowVersion: ifMatch,
      source: input.source,
      mode: input.mode,
      state: input.state
    },
    provider: {
      connectionId: input.providerConnectionId,
      modelId: input.modelId ?? 'mock-chat'
    },
    idempotencyKey
  })
}

export async function listPromptReverseResults(
  projectId: string,
  signal?: AbortSignal
): Promise<PromptReverseResultDto[]> {
  const response = await api.request<{ items: PromptReverseResultDto[] }>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/prompt-reverse-results`,
    withSignal(signal)
  )
  return response.items
}

export function getPromptReverseResult(
  resultId: string,
  signal?: AbortSignal
): Promise<PromptReverseResultDto> {
  return api.request<PromptReverseResultDto>(
    `/api/v1/prompt-reverse-results/${encodeURIComponent(resultId)}`,
    withSignal(signal)
  )
}

export function applyPromptReverseResult(
  resultId: string,
  expectedDraftRowVersion: number,
  blockIds?: string[]
): Promise<{ result: PromptReverseResultDto; draft: PromptDraftDto }> {
  return api.request(`/api/v1/prompt-reverse-results/${encodeURIComponent(resultId)}/apply`, {
    method: 'POST',
    body: blockIds === undefined ? {} : { blockIds },
    ifMatch: expectedDraftRowVersion
  })
}

export function discardPromptReverseResult(resultId: string): Promise<PromptReverseResultDto> {
  return api.request(`/api/v1/prompt-reverse-results/${encodeURIComponent(resultId)}/discard`, {
    method: 'POST',
    body: {}
  })
}

export function requestPromptSuggestionFromDraft(
  projectId: string,
  draftId: string,
  input: { providerConnectionId: string; intent: string; modelId?: string },
  idempotencyKey = newIdempotencyKey()
): Promise<{ runId: string }> {
  return createArtworkAgentRun({
    definitionId: 'artwork.prompt.suggestion',
    definitionVersion: '1.0.0',
    scope: { kind: 'artProject', id: projectId },
    context: {
      operation: 'prompt.suggestion',
      base: { kind: 'draft', draftId },
      intent: input.intent
    },
    provider: {
      connectionId: input.providerConnectionId,
      modelId: input.modelId ?? 'mock-chat'
    },
    idempotencyKey
  })
}

export function requestPromptSuggestionFromVersion(
  projectId: string,
  versionId: string,
  input: { providerConnectionId: string; intent: string; modelId?: string },
  idempotencyKey = newIdempotencyKey()
): Promise<{ runId: string }> {
  return createArtworkAgentRun({
    definitionId: 'artwork.prompt.suggestion',
    definitionVersion: '1.0.0',
    scope: { kind: 'artProject', id: projectId },
    context: {
      operation: 'prompt.suggestion',
      base: { kind: 'version', versionId },
      intent: input.intent
    },
    provider: {
      connectionId: input.providerConnectionId,
      modelId: input.modelId ?? 'mock-chat'
    },
    idempotencyKey
  })
}

export function getPromptSuggestion(
  suggestionId: string,
  signal?: AbortSignal
): Promise<PromptSuggestionDto> {
  return api.request<PromptSuggestionDto>(
    `/api/v1/prompt-suggestions/${encodeURIComponent(suggestionId)}`,
    withSignal(signal)
  )
}

export function acceptPromptSuggestion(
  suggestionId: string,
  expectedDraftRowVersion: number | null,
  operationIndexes?: number[]
): Promise<{ suggestion: PromptSuggestionDto; draft: PromptDraftDto }> {
  return api.request(`/api/v1/prompt-suggestions/${encodeURIComponent(suggestionId)}/accept`, {
    method: 'POST',
    body: {
      expectedDraftRowVersion,
      ...(operationIndexes === undefined ? {} : { operationIndexes })
    }
  })
}

export function rejectPromptSuggestion(suggestionId: string): Promise<PromptSuggestionDto> {
  return api.request(`/api/v1/prompt-suggestions/${encodeURIComponent(suggestionId)}/reject`, {
    method: 'POST',
    body: {}
  })
}

export async function listArtVersions(projectId: string, signal?: AbortSignal): Promise<ArtVersionDto[]> {
  const response = await api.request<ArtVersionListDto>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/art-versions`,
    withSignal(signal)
  )
  return response.items
}

export function uploadAsset(file: File): Promise<AssetDto> {
  const form = new FormData()
  form.set('file', file)
  return api.request<AssetDto>('/api/v1/assets', { method: 'POST', body: form })
}

export function createManualArtVersion(
  projectId: string,
  assetId: string,
  expectedProjectRowVersion: number,
  idempotencyKey = newIdempotencyKey()
): Promise<ArtVersionMutationDto> {
  return api.request(`/api/v1/art-projects/${encodeURIComponent(projectId)}/art-versions/manual`, {
    method: 'POST',
    body: { assetId },
    ifMatch: expectedProjectRowVersion,
    idempotencyKey
  })
}

export function createGeneration(
  projectId: string,
  input: {
    promptVersionId: string
    baseArtVersionId?: string | null
    providerConnectionId: string
    modelId?: string
    count: number
    size?: string
    seed?: number | null
    includeBaseArtworkReference?: boolean
  },
  idempotencyKey = newIdempotencyKey()
): Promise<{ runId: string }> {
  return api.request<{ runId: string }>(`/api/v1/art-projects/${encodeURIComponent(projectId)}/generations`, {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

export function getGeneration(generationId: string, signal?: AbortSignal): Promise<GenerationDto> {
  return api.request<GenerationDto>(
    `/api/v1/generations/${encodeURIComponent(generationId)}`,
    withSignal(signal)
  )
}

export async function listGenerations(
  projectId: string,
  limit = 20,
  signal?: AbortSignal
): Promise<GenerationDto[]> {
  const response = await api.request<{ items: GenerationDto[] }>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/generations?limit=${limit}`,
    withSignal(signal)
  )
  return response.items
}

export function discardGeneration(
  generationId: string,
  idempotencyKey = newIdempotencyKey()
): Promise<GenerationDto> {
  return api.request<GenerationDto>(`/api/v1/generations/${encodeURIComponent(generationId)}/discard`, {
    method: 'POST',
    body: {},
    idempotencyKey
  })
}

export function acceptGenerationCandidate(
  candidateId: string,
  expectedActiveArtVersionId: string | null,
  idempotencyKey = newIdempotencyKey()
): Promise<ArtVersionMutationDto> {
  return api.request<ArtVersionMutationDto>(
    `/api/v1/generation-candidates/${encodeURIComponent(candidateId)}/accept`,
    { method: 'POST', body: { expectedActiveArtVersionId }, idempotencyKey }
  )
}

export function activateArtVersion(
  projectId: string,
  versionId: string,
  reason: 'switch' | 'rollback',
  ifMatch: number,
  idempotencyKey = newIdempotencyKey()
): Promise<ArtVersionMutationDto> {
  return api.request<ArtVersionMutationDto>(
    `/api/v1/art-projects/${encodeURIComponent(projectId)}/art-versions/${encodeURIComponent(versionId)}/activate`,
    { method: 'POST', body: { reason }, ifMatch, idempotencyKey }
  )
}

export function createForkFromPromptVersion(
  versionId: string,
  input: CreateForkInput,
  idempotencyKey = newIdempotencyKey()
): Promise<ForkResultDto> {
  return api.request<ForkResultDto>(`/api/v1/prompt-versions/${encodeURIComponent(versionId)}/forks`, {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

export function createForkFromArtVersion(
  versionId: string,
  input: CreateForkInput,
  idempotencyKey = newIdempotencyKey()
): Promise<ForkResultDto> {
  return api.request<ForkResultDto>(`/api/v1/art-versions/${encodeURIComponent(versionId)}/forks`, {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

export function updateForkLink(
  projectId: string,
  input: { branchLabel?: string; detach?: true },
  idempotencyKey = newIdempotencyKey()
): Promise<ForkLinkMutationDto> {
  return api.request<ForkLinkMutationDto>(`/api/v1/art-projects/${encodeURIComponent(projectId)}/fork-link`, {
    method: 'PATCH',
    body: input,
    idempotencyKey
  })
}

export function detachProject(
  projectId: string,
  idempotencyKey = newIdempotencyKey()
): Promise<ForkLinkMutationDto> {
  return updateForkLink(projectId, { detach: true }, idempotencyKey)
}

export function flattenLineage(roots: CharacterLineageDto['roots']): ArtProjectDto[] {
  const projects: ArtProjectDto[] = []
  const seen = new Set<string>()
  const visit = (node: CharacterLineageDto['roots'][number]): void => {
    if (seen.has(node.artProject.id)) return
    seen.add(node.artProject.id)
    projects.push(node.artProject)
    for (const child of node.children) visit(child)
  }
  for (const root of roots) visit(root)
  return projects
}

export function isTerminalJobStatus(status: JobDto['status']): boolean {
  return ['succeeded', 'failed', 'cancelled', 'unknown_outcome'].includes(status)
}

export function getProvider(providerId: string, signal?: AbortSignal): Promise<ProviderConnectionDto> {
  return api.request<ProviderConnectionDto>(
    `/api/v1/providers/${encodeURIComponent(providerId)}`,
    withSignal(signal)
  )
}

export function createProvider(
  input: CreateProviderConnectionInput,
  idempotencyKey = newIdempotencyKey()
): Promise<ProviderConnectionDto> {
  return api.request<ProviderConnectionDto>('/api/v1/providers', {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

export function updateProvider(
  providerId: string,
  input: UpdateProviderConnectionInput,
  rowVersion: number
): Promise<ProviderConnectionDto> {
  return api.request<ProviderConnectionDto>(`/api/v1/providers/${encodeURIComponent(providerId)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export async function previewProviderModels(
  input: ProviderModelsPreviewInput
): Promise<ProviderModelProfile[]> {
  const response = await api.request<{ items: ProviderModelProfile[] }>('/api/v1/provider-models', {
    method: 'POST',
    body: input
  })
  return response.items
}

export function refreshProviderModels(
  connectionId: string,
  rowVersion: number
): Promise<ProviderConnectionDto> {
  return api.request<ProviderConnectionDto>(
    `/api/v1/providers/${encodeURIComponent(connectionId)}/models/refresh`,
    { method: 'POST', ifMatch: rowVersion }
  )
}

export function testProviderConnection(
  providerId: string,
  input: ProviderProbeInput,
  signal?: AbortSignal
): Promise<ProviderProbeDto> {
  return api.request<ProviderProbeDto>(`/api/v1/providers/${encodeURIComponent(providerId)}/test`, {
    method: 'POST',
    body: input,
    ...withSignal(signal)
  })
}

export async function listBackups(characterId: string, signal?: AbortSignal): Promise<CharacterBackupDto[]> {
  const response = await api.request<ItemsResponse<CharacterBackupDto>>(
    `/api/v1/characters/${encodeURIComponent(characterId)}/backups`,
    withSignal(signal)
  )
  return response.items
}

export function getBackup(backupId: string, signal?: AbortSignal): Promise<CharacterBackupDto> {
  return api.request<CharacterBackupDto>(
    `/api/v1/backups/${encodeURIComponent(backupId)}`,
    withSignal(signal)
  )
}

export function createBackup(
  characterId: string,
  idempotencyKey = newIdempotencyKey()
): Promise<CharacterBackupDto> {
  return api.request<CharacterBackupDto>(`/api/v1/characters/${encodeURIComponent(characterId)}/backups`, {
    method: 'POST',
    body: {},
    idempotencyKey
  })
}

export function downloadBackup(backupId: string, signal?: AbortSignal): Promise<Blob> {
  return api.requestBlob(`/api/v1/backups/${encodeURIComponent(backupId)}/download`, {
    ...withSignal(signal),
    accept: 'application/zip'
  })
}
