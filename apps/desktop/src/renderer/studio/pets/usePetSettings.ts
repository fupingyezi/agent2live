import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { PetRuntimeDto, UpdatePetInput } from '@agent2live/contracts'
import { getPet, getPetRuntime, listPets, patchPet, petKeys, startPetLaunch } from './api'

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

  const savePet = async (input: UpdatePetInput): Promise<void> => {
    if (pet === undefined) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await patchPet(pet.id, input, pet.rowVersion)
      queryClient.setQueryData(petKeys.detail(id), updated)
      await refresh()
      if (input.window !== undefined) {
        try {
          await window.agent2live.syncPetWindow(input.window)
        } catch {
          setNotice('设置已保存，桌宠窗口同步将在下次启动时生效。')
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '桌宠设置保存失败')
    } finally {
      setBusy(false)
    }
  }

  const enable = async (): Promise<void> => {
    if (pet === undefined) return
    setBusy(true)
    setError(null)
    try {
      const launch = await startPetLaunch(pet.id)
      await window.agent2live.openPet({ launchId: launch.launchId })
      setConfirmOpen(false)
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '桌宠启用失败')
    } finally {
      setBusy(false)
    }
  }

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
    enable
  }
}
