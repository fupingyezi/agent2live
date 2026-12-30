import type {
  CreatePetInput,
  ListPetMemoriesQuery,
  PatchPetMonitorSettingsInput,
  PetMonitorSettings as ContractPetMonitorSettings,
  PetDto as ContractPetDto,
  PetEligibleModelDto as ContractPetEligibleModelDto,
  PatchPetMemoryInput,
  PetLaunchStartResult,
  PetMemoryDto as ContractPetMemoryDto,
  PetModelImportResult,
  PetModelUpdateStartResult,
  PetRuntimeDto,
  StartPetChatInput,
  StartPetChatResult,
  UpdatePetInput,
  WithIsoTimestamps
} from '@agent2live/contracts'
import { api, newIdempotencyKey, queryKeys, withSignal } from '@studio/api'

export type PetDto = WithIsoTimestamps<ContractPetDto>
export type PetEligibleModelDto = WithIsoTimestamps<ContractPetEligibleModelDto>
export type PetMemoryDto = WithIsoTimestamps<ContractPetMemoryDto>
export type PetMonitorSettings = WithIsoTimestamps<ContractPetMonitorSettings>

export type PetMemoryListFilter = Pick<
  ListPetMemoriesQuery,
  'kind' | 'status' | 'sourceKind' | 'search' | 'cursor' | 'limit'
>

export interface PetMemoryListResult {
  items: PetMemoryDto[]
  nextCursor: string | null
}

export const petKeys = {
  list: queryKeys.pets,
  detail: queryKeys.pet,
  eligibleModels: queryKeys.petEligibleModels
} as const

export async function listPets(signal?: AbortSignal): Promise<PetDto[]> {
  const response = await api.request<{ items: PetDto[] }>('/api/v1/pets', withSignal(signal))
  return response.items
}

export function getPet(id: string, signal?: AbortSignal): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}`, withSignal(signal))
}

export function getPetRuntime(id: string, signal?: AbortSignal): Promise<PetRuntimeDto> {
  return api.request<PetRuntimeDto>(`/api/v1/pets/${encodeURIComponent(id)}/runtime`, withSignal(signal))
}

export function getPetMonitorSettings(petId: string, signal?: AbortSignal): Promise<PetMonitorSettings> {
  return api.request<PetMonitorSettings>(
    `/api/v1/pets/${encodeURIComponent(petId)}/monitor-settings`,
    withSignal(signal)
  )
}

export function patchPetMonitorSettings(
  petId: string,
  input: PatchPetMonitorSettingsInput,
  rowVersion: number
): Promise<PetMonitorSettings> {
  return api.request<PetMonitorSettings>(`/api/v1/pets/${encodeURIComponent(petId)}/monitor-settings`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export async function listPetMemories(
  petId: string,
  filter: PetMemoryListFilter,
  signal?: AbortSignal
): Promise<PetMemoryListResult> {
  const query = new URLSearchParams()
  if (filter.kind !== undefined) query.set('kind', filter.kind)
  if (filter.status !== undefined) query.set('status', filter.status)
  if (filter.sourceKind !== undefined) query.set('sourceKind', filter.sourceKind)
  if (filter.search !== undefined && filter.search.trim().length > 0)
    query.set('search', filter.search.trim())
  if (filter.cursor !== undefined) query.set('cursor', filter.cursor)
  query.set('limit', String(filter.limit ?? 50))
  return api.request<PetMemoryListResult>(
    `/api/v1/pets/${encodeURIComponent(petId)}/memories?${query.toString()}`,
    withSignal(signal)
  )
}

export function patchPetMemory(
  id: string,
  input: PatchPetMemoryInput,
  rowVersion: number
): Promise<PetMemoryDto> {
  return api.request<PetMemoryDto>(`/api/v1/pet-memories/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export function deletePetMemory(id: string, rowVersion: number): Promise<void> {
  return api.request<void>(`/api/v1/pet-memories/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ifMatch: rowVersion
  })
}

export function patchPet(id: string, input: UpdatePetInput, rowVersion: number): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export function startPetChatRun(id: string, input: StartPetChatInput): Promise<StartPetChatResult> {
  return api.request<StartPetChatResult>(`/api/v1/pets/${encodeURIComponent(id)}/chat-runs`, {
    method: 'POST',
    body: input,
    idempotencyKey: newIdempotencyKey()
  })
}

export async function listEligibleModels(signal?: AbortSignal): Promise<PetEligibleModelDto[]> {
  const response = await api.request<{ items: PetEligibleModelDto[] }>(
    '/api/v1/pet-models/eligible',
    withSignal(signal)
  )
  return response.items
}

export function createPet(input: CreatePetInput): Promise<PetDto> {
  return api.request<PetDto>('/api/v1/pets', {
    method: 'POST',
    body: input,
    idempotencyKey: newIdempotencyKey()
  })
}

export function importPetModel(file: File): Promise<PetModelImportResult> {
  const form = new FormData()
  form.set('file', file)
  return api.request<PetModelImportResult>('/api/v1/pet-model-imports', {
    method: 'POST',
    body: form,
    idempotencyKey: newIdempotencyKey()
  })
}

export function startPetLaunch(petId: string): Promise<PetLaunchStartResult> {
  return api.request<PetLaunchStartResult>(`/api/v1/pets/${encodeURIComponent(petId)}/launches`, {
    method: 'POST',
    idempotencyKey: newIdempotencyKey()
  })
}

export function startPetModelUpdate(petId: string): Promise<WithIsoTimestamps<PetModelUpdateStartResult>> {
  return api.request<WithIsoTimestamps<PetModelUpdateStartResult>>(
    `/api/v1/pets/${encodeURIComponent(petId)}/update`,
    { method: 'POST' }
  )
}

export function deactivatePet(id: string, rowVersion: number): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}/deactivate`, {
    method: 'POST',
    ifMatch: rowVersion
  })
}
