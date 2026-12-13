import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { listPets, petKeys, startPetLaunch, type PetDto } from './api'

export type CreatePetMode = 'live2d' | 'import'

export function usePetsPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const queryClient = useQueryClient()
  const [pendingEnable, setPendingEnable] = useState<PetDto | null>(null)
  const [launchBusy, setLaunchBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const query = useQuery({
    queryKey: petKeys.list,
    queryFn: ({ signal }) => listPets(signal)
  })
  const rawCreateMode = searchParams.get('create')
  const createMode: CreatePetMode | null =
    rawCreateMode === 'live2d' || rawCreateMode === 'import' ? rawCreateMode : null
  const pets = [...(query.data ?? [])].sort((left, right) => {
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1
    const leftStarted = left.lastStartedAt ? Date.parse(left.lastStartedAt) : 0
    const rightStarted = right.lastStartedAt ? Date.parse(right.lastStartedAt) : 0
    if (leftStarted !== rightStarted) return rightStarted - leftStarted
    return Date.parse(left.createdAt) - Date.parse(right.createdAt)
  })
  const current = pets.find((pet) => pet.enabled) ?? null

  const openCreate = (mode: CreatePetMode): void => {
    setError(null)
    navigate(`/pets?create=${mode}`)
  }

  const closeCreate = (): void => {
    navigate('/pets', { replace: true })
  }

  const confirmEnable = async (): Promise<void> => {
    if (pendingEnable === null) return
    setLaunchBusy(true)
    setError(null)
    try {
      const launch = await startPetLaunch(pendingEnable.id)
      await window.agent2live.openPet({ launchId: launch.launchId })
      setPendingEnable(null)
      await queryClient.invalidateQueries({ queryKey: petKeys.list })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '桌宠启用失败，请重试')
    } finally {
      setLaunchBusy(false)
    }
  }

  return {
    query,
    pets,
    current,
    createMode,
    pendingEnable,
    setPendingEnable,
    launchBusy,
    error,
    openCreate,
    closeCreate,
    confirmEnable
  }
}
