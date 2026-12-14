import type {
  ExternalTaskDto,
  ExternalTaskSourceHealth,
  PatchPetMonitorSettingsInput,
  PetDto,
  PetLaunchDto,
  PetLaunchStartResult,
  PetMonitorSettings as ContractPetMonitorSettings,
  PetRuntimeDto,
  PetWindowConfig,
  StartPetChatInput,
  StartPetChatResult,
  UpdatePetInput,
  WithIsoTimestamps
} from '@agent2live/contracts'
import { ApiClient, ApiError, newIdempotencyKey } from '@renderer/shared'

const api = new ApiClient({
  getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo()
})

export function getPetRuntime(launchId: string | null, signal?: AbortSignal): Promise<PetRuntimeDto> {
  const path =
    launchId === null ? '/api/v1/pets/active/runtime' : `/api/v1/pet-launches/${encodeURIComponent(launchId)}`
  return api.request<PetRuntimeDto>(path, signal === undefined ? {} : { signal })
}

export function getPet(id: string, signal?: AbortSignal): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}`, signal === undefined ? {} : { signal })
}

export function updatePet(id: string, input: UpdatePetInput, rowVersion: number): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pets/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export function commitPetLaunch(launchId: string, artifactHash: string, idleReady: boolean): Promise<PetDto> {
  return api.request<PetDto>(`/api/v1/pet-launches/${encodeURIComponent(launchId)}/commit`, {
    method: 'POST',
    body: { artifactHash, idleReady }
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

export function startPetChatRun(id: string, input: StartPetChatInput): Promise<StartPetChatResult> {
  return api.request<StartPetChatResult>(`/api/v1/pets/${encodeURIComponent(id)}/chat-runs`, {
    method: 'POST',
    body: input,
    idempotencyKey: newIdempotencyKey()
  })
}

export type PetTaskDto = WithIsoTimestamps<ExternalTaskDto>
export type PetTaskSourceHealth = Omit<ExternalTaskSourceHealth, 'lastSyncAt'> & {
  lastSyncAt: string | null
}
export interface PetTaskListResult {
  available: boolean
  items: PetTaskDto[]
  sources: PetTaskSourceHealth[]
}
export type PetMonitorSettings = WithIsoTimestamps<ContractPetMonitorSettings>

export function getPetTasks(petId: string, signal?: AbortSignal): Promise<PetTaskListResult> {
  return api.request<PetTaskListResult>(
    `/api/v1/pets/${encodeURIComponent(petId)}/tasks`,
    signal === undefined ? {} : { signal }
  )
}

export function getPetMonitorSettings(petId: string, signal?: AbortSignal): Promise<PetMonitorSettings> {
  return api.request<PetMonitorSettings>(
    `/api/v1/pets/${encodeURIComponent(petId)}/monitor-settings`,
    signal === undefined ? {} : { signal }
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

export interface PetWindowPosition {
  x: number
  y: number
  displayId?: number
}

interface PetWindowSaveDeps {
  getPet: typeof getPet
  updatePet: typeof updatePet
}

export async function savePetWindow(
  petId: string,
  position: PetWindowPosition,
  deps: PetWindowSaveDeps = { getPet, updatePet }
): Promise<PetDto> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await deps.getPet(petId)
    const window: PetWindowConfig = {
      ...current.window,
      x: position.x,
      y: position.y,
      displayId: position.displayId ?? current.window.displayId
    }
    try {
      return await deps.updatePet(petId, { window }, current.rowVersion)
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'ROW_VERSION_CONFLICT' || attempt === 1) {
        throw error
      }
    }
  }
  throw new Error('PET_WINDOW_SAVE_FAILED')
}
