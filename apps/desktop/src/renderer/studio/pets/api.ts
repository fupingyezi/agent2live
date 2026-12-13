import type {
  CreatePetInput,
  PetDto as ContractPetDto,
  PetEligibleModelDto as ContractPetEligibleModelDto,
  PetLaunchStartResult,
  PetModelImportResult,
  PetRuntimeDto,
  UpdatePetInput,
  WithIsoTimestamps
} from '@agent2live/contracts'
import { api, newIdempotencyKey, queryKeys, withSignal } from '@studio/api'

export type PetDto = WithIsoTimestamps<ContractPetDto>
export type PetEligibleModelDto = WithIsoTimestamps<ContractPetEligibleModelDto>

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

export function patchPet(id: string, input: UpdatePetInput, rowVersion: number): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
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

export function deactivatePet(id: string, rowVersion: number): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}/deactivate`, {
    method: 'POST',
    ifMatch: rowVersion
  })
}
