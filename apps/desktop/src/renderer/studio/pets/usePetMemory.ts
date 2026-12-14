import { useCallback, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PatchPetMemoryInput } from '@agent2live/contracts'
import {
  deletePetMemory,
  getPet,
  listPetMemories,
  patchPetMemory,
  petKeys,
  type PetMemoryListFilter
} from './api'

export type PetMemoryFilterState = Omit<PetMemoryListFilter, 'limit'>

const EMPTY_FILTER: PetMemoryFilterState = {}

/** 桌宠记忆页的筛选、分页与固定/编辑/删除动作。 */
export function usePetMemory(id: string) {
  const queryClient = useQueryClient()
  const [filter, setFilterState] = useState<PetMemoryFilterState>(EMPTY_FILTER)
  const petQuery = useQuery({
    queryKey: petKeys.detail(id),
    queryFn: ({ signal }) => getPet(id, signal),
    enabled: id.length > 0
  })
  const listQuery = useQuery({
    queryKey: [...petKeys.detail(id), 'memories', filter],
    queryFn: ({ signal }) => listPetMemories(id, { ...filter, limit: 50 }, signal),
    enabled: id.length > 0
  })
  const invalidate = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: [...petKeys.detail(id), 'memories'] })
  }, [id, queryClient])
  const patch = useMutation({
    mutationFn: ({
      memoryId,
      input,
      rowVersion
    }: {
      memoryId: string
      input: PatchPetMemoryInput
      rowVersion: number
    }) => patchPetMemory(memoryId, input, rowVersion),
    onSuccess: () => void invalidate()
  })
  const remove = useMutation({
    mutationFn: ({ memoryId, rowVersion }: { memoryId: string; rowVersion: number }) =>
      deletePetMemory(memoryId, rowVersion),
    onSuccess: () => void invalidate()
  })
  const setFilter = useCallback((next: Partial<PetMemoryFilterState>) => {
    setFilterState((current) => ({ ...current, ...next }))
  }, [])

  return {
    petQuery,
    pet: petQuery.data,
    filter,
    setFilter,
    listQuery,
    items: listQuery.data?.items ?? [],
    nextCursor: listQuery.data?.nextCursor ?? null,
    patch,
    remove,
    busy: patch.isPending || remove.isPending,
    error:
      listQuery.error instanceof Error
        ? listQuery.error.message
        : patch.error instanceof Error
          ? patch.error.message
          : remove.error instanceof Error
            ? remove.error.message
            : null
  }
}
