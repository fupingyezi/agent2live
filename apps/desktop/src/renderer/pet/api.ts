import type { PetDto, PetLaunchDto, PetLaunchStartResult, PetRuntimeDto } from '@agent2live/contracts'
import { ApiClient } from '@renderer/shared'

const api = new ApiClient({
  getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo()
})

export function getPetRuntime(launchId: string | null, signal?: AbortSignal): Promise<PetRuntimeDto> {
  const path =
    launchId === null ? '/api/v1/pets/active/runtime' : `/api/v1/pet-launches/${encodeURIComponent(launchId)}`
  return api.request<PetRuntimeDto>(path, signal === undefined ? {} : { signal })
}

export function commitPetLaunch(launchId: string, artifactHash: string): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pet-launches/${encodeURIComponent(launchId)}/commit`, {
    method: 'POST',
    body: { artifactHash, idleReady: true }
  })
}

export function startPetLaunch(petId: string): Promise<PetLaunchStartResult> {
  return api.request<PetLaunchStartResult>(`/api/v1/pets/${encodeURIComponent(petId)}/launches`, {
    method: 'POST'
  })
}

export function failPetLaunch(launchId: string, errorCode: string): Promise<PetLaunchDto> {
  return api.request<PetLaunchDto>(`/api/v1/pet-launches/${encodeURIComponent(launchId)}/fail`, {
    method: 'POST',
    body: { errorCode }
  })
}
