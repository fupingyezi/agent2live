import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { UpdatePetInput } from '@agent2live/contracts'
import { getPet, getPetLaunchRuntime, listPets, patchPet, petKeys, startPetLaunch } from './api'

export interface PetRuntimePreview {
  launchId: string
  runtime: Awaited<ReturnType<typeof getPetLaunchRuntime>>
}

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
  const runtimeQuery = useQuery<PetRuntimePreview>({
    queryKey: [...petKeys.detail(id), 'preview-runtime'],
    queryFn: async () => {
      const launch = await startPetLaunch(id)
      return { launchId: launch.launchId, runtime: await getPetLaunchRuntime(launch.launchId) }
    },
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
    try {
      const updated = await patchPet(pet.id, input, pet.rowVersion)
      queryClient.setQueryData(petKeys.detail(id), updated)
      await refresh()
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
    confirmOpen,
    setConfirmOpen,
    savePet,
    enable
  }
}
