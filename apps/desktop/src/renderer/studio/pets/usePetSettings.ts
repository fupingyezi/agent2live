import { useEffect, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { PetRuntimeDto, UpdatePetInput } from '@agent2live/contracts'
import {
  deactivatePet,
  getPet,
  getPetRuntime,
  listPets,
  patchPet,
  petKeys,
  startPetLaunch,
  type PetDto
} from './api'

export function usePetSettings(id: string) {
  const queries = usePetSettingsQueries(id)
  const actions = usePetSettingsActions(id, queries.pet)
  return { ...queries, ...actions }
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
  const pet = petQuery.data
  const current = petsQuery.data?.find((candidate) => candidate.enabled && candidate.id !== id) ?? null
  return { petQuery, petsQuery, runtimeQuery, pet, current }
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

function usePetSettingsActions(id: string, pet: ReturnType<typeof usePetSettingsQueries>['pet']) {
  const queryClient = useQueryClient()
  const [scale, setScale] = useState(1)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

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

  return {
    scale,
    setScale,
    name,
    setName,
    busy,
    error,
    notice,
    confirmOpen,
    setConfirmOpen,
    savePet,
    enable,
    disable
  }
}
