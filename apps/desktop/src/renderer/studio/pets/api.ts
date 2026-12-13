import type { PetDto as ContractPetDto, UpdatePetInput, WithIsoTimestamps } from '@agent2live/contracts'
import { api, queryKeys, withSignal } from '@studio/api'

export type PetDto = WithIsoTimestamps<ContractPetDto>

export const petKeys = {
  list: queryKeys.pets,
  detail: queryKeys.pet,
  eligibleModels: queryKeys.petEligibleModels
} as const

export async function listPets(signal?: AbortSignal): Promise<PetDto[]> {
  const response = await api.request<{ items: PetDto[] }>('/api/v1/pets', withSignal(signal))
  return response.items
}

export function patchPet(id: string, input: UpdatePetInput, rowVersion: number): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}
