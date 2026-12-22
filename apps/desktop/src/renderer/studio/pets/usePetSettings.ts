import { useEffect, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { PatchPetMonitorSettingsInput, PetRuntimeDto, UpdatePetInput } from '@agent2live/contracts'
import {
  deactivatePet,
  getPet,
  getPetMonitorSettings,
  getPetRuntime,
  listPets,
  patchPet,
  patchPetMonitorSettings,
  petKeys,
  startPetLaunch,
  startPetModelUpdate,
  type PetDto,
  type PetMonitorSettings
} from './api'

export function usePetSettings(id: string) {
  const queries = usePetSettingsQueries(id)
  const actions = usePetSettingsActions(id, queries.pet, queries.monitorSettingsQuery.data ?? null)
  return {
    ...queries,
    ...actions,
    monitorSettings: queries.monitorSettingsQuery.data ?? null
  }
}

function usePetSettingsQueries(id: string) {
  const petQuery = useQuery({
    queryKey: petKeys.detail(id),
    queryFn: ({ signal }) => getPet(id, signal),
    enabled: id.length > 0
  })
  const petsQuery = useQuery({
    queryKey: petKeys.list,
    queryFn: ({ signal }) => listPets(signal)
  })
  const runtimeQuery = useQuery<PetRuntimeDto>({
    queryKey: [...petKeys.detail(id), 'preview-runtime'],
    queryFn: ({ signal }) => getPetRuntime(id, signal),
    enabled: id.length > 0
  })
  const monitorSettingsQuery = useQuery({
    queryKey: ['pet-monitor-settings', id],
    queryFn: ({ signal }) => getPetMonitorSettings(id, signal),
    enabled: id.length > 0
  })
  const pet = petQuery.data
  const current = petsQuery.data?.find((candidate) => candidate.enabled && candidate.id !== id) ?? null
  return { petQuery, petsQuery, runtimeQuery, monitorSettingsQuery, pet, current }
}

interface PetActivationContext {
  id: string
  pet: PetDto
  queryClient: QueryClient
  refresh(): Promise<void>
  setBusy(value: boolean): void
  setError(value: string | null): void
  setNotice(value: string | null): void
  setConfirmOpen(value: boolean): void
}

async function enablePetWindow(context: PetActivationContext): Promise<void> {
  const { pet } = context
  context.setBusy(true)
  context.setError(null)
  try {
    const launch = await startPetLaunch(pet.id)
    await window.agent2live.openPet({ launchId: launch.launchId })
    context.setConfirmOpen(false)
    await context.refresh()
  } catch (reason) {
    context.setError(reason instanceof Error ? reason.message : '桌宠启用失败')
  } finally {
    context.setBusy(false)
  }
}

async function deactivatePetWindow(context: PetActivationContext): Promise<void> {
  const { id, pet, queryClient } = context
  context.setBusy(true)
  context.setError(null)
  context.setNotice(null)
  try {
    const updated = await deactivatePet(pet.id, pet.rowVersion)
    queryClient.setQueryData(petKeys.detail(id), updated)
    context.setConfirmOpen(false)
    try {
      await window.agent2live.closePet()
    } catch {
      context.setNotice('已取消启用，桌宠窗口未能自动关闭。')
    }
    await context.refresh()
  } catch (reason) {
    context.setError(reason instanceof Error ? reason.message : '桌宠取消失败')
  } finally {
    context.setBusy(false)
  }
}

async function savePetWindow(context: PetActivationContext, input: UpdatePetInput): Promise<void> {
  const { id, pet, queryClient } = context
  context.setBusy(true)
  context.setError(null)
  context.setNotice(null)
  try {
    const updated = await patchPet(pet.id, input, pet.rowVersion)
    queryClient.setQueryData(petKeys.detail(id), updated)
    await context.refresh()
    if (input.window !== undefined) {
      try {
        await window.agent2live.syncPetWindow(input.window)
      } catch {
        context.setNotice('设置已保存，桌宠窗口同步将在下次启动时生效。')
      }
    }
  } catch (reason) {
    context.setError(reason instanceof Error ? reason.message : '桌宠设置保存失败')
  } finally {
    context.setBusy(false)
  }
}

function useMonitorSettingsSave(
  id: string,
  monitorSettings: PetMonitorSettings | null,
  setError: (value: string | null) => void
): { monitorBusy: boolean; saveMonitorSettings(input: PatchPetMonitorSettingsInput): Promise<void> } {
  const queryClient = useQueryClient()
  const [monitorBusy, setMonitorBusy] = useState(false)
  const saveMonitorSettings = async (input: PatchPetMonitorSettingsInput): Promise<void> => {
    if (monitorSettings === null || monitorBusy) return
    setMonitorBusy(true)
    setError(null)
    try {
      await patchPetMonitorSettings(id, input, monitorSettings.rowVersion)
      await queryClient.invalidateQueries({ queryKey: ['pet-monitor-settings', id] })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '任务监控设置保存失败')
    } finally {
      setMonitorBusy(false)
    }
  }
  return { monitorBusy, saveMonitorSettings }
}

function usePetSettingsActions(
  id: string,
  pet: ReturnType<typeof usePetSettingsQueries>['pet'],
  monitorSettings: PetMonitorSettings | null
) {
  const queryClient = useQueryClient()
  const [scale, setScale] = useState(1)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [updateBusy, setUpdateBusy] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const { monitorBusy, saveMonitorSettings } = useMonitorSettingsSave(id, monitorSettings, setError)

  useEffect(() => {
    setScale(pet?.window.scale ?? 1)
    setName(pet?.name ?? '')
  }, [pet])

  const refresh = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: petKeys.list }),
      queryClient.invalidateQueries({ queryKey: petKeys.detail(id) })
    ])
  }

  const activation: PetActivationContext | null =
    pet === undefined ? null : { id, pet, queryClient, refresh, setBusy, setError, setNotice, setConfirmOpen }

  const savePet = (input: UpdatePetInput): Promise<void> =>
    activation === null ? Promise.resolve() : savePetWindow(activation, input)

  const enable = (): Promise<void> => (activation === null ? Promise.resolve() : enablePetWindow(activation))

  const disable = (): Promise<void> =>
    activation === null ? Promise.resolve() : deactivatePetWindow(activation)

  const updateModel = async (): Promise<void> => {
    if (pet === undefined || updateBusy) return
    setUpdateBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await startPetModelUpdate(id)
      if (result.kind === 'applied') {
        queryClient.setQueryData(petKeys.detail(id), result.pet)
      } else {
        await window.agent2live.openPet({ launchId: result.launchId })
      }
      await queryClient.invalidateQueries({ queryKey: petKeys.detail(id) })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '桌宠模型更新失败')
    } finally {
      setUpdateBusy(false)
    }
  }

  return {
    scale,
    setScale,
    name,
    setName,
    busy,
    updateBusy,
    monitorBusy,
    error,
    notice,
    confirmOpen,
    setConfirmOpen,
    savePet,
    enable,
    disable,
    updateModel,
    saveMonitorSettings
  }
}
