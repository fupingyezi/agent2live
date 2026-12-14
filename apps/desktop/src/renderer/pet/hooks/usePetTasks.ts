import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PatchPetMonitorSettingsInput } from '@agent2live/contracts'
import { ServerEventStream, type ServerEvent } from '@renderer/shared'
import {
  getPetMonitorSettings,
  getPetTasks,
  patchPetMonitorSettings,
  type PetMonitorSettings,
  type PetTaskDto
} from '../api'

const COMPLETION_VISIBLE_MS = 5000

export const petTaskKeys = {
  tasks: (petId: string) => ['pet-tasks', petId] as const,
  settings: (petId: string) => ['pet-monitor-settings', petId] as const
}

export interface PetTaskCompletion {
  id: string
  source: string
  externalRunId: string
  projectLabel: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function completionOf(event: ServerEvent, petId: string): PetTaskCompletion | null {
  if (event.type !== 'pet.task.completed' || event.scope?.id !== petId) return null
  if (!isRecord(event.payload)) return null
  const source = event.payload['source']
  const externalRunId = event.payload['externalRunId']
  const projectLabel = event.payload['projectLabel']
  if (typeof source !== 'string' || typeof externalRunId !== 'string' || typeof projectLabel !== 'string') {
    return null
  }
  return { id: `${source}:${externalRunId}:${event.seq}`, source, externalRunId, projectLabel }
}

/** 桌宠任务投影：事件驱动刷新，不在空闲状态轮询。 */
export function usePetTasks(petId: string) {
  const queryClient = useQueryClient()
  const [completions, setCompletions] = useState<PetTaskCompletion[]>([])
  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const tasksQuery = useQuery({
    queryKey: petTaskKeys.tasks(petId),
    queryFn: ({ signal }) => getPetTasks(petId, signal),
    enabled: petId.length > 0
  })
  const settingsQuery = useQuery({
    queryKey: petTaskKeys.settings(petId),
    queryFn: ({ signal }) => getPetMonitorSettings(petId, signal),
    enabled: petId.length > 0
  })
  const patch = useMutation({
    mutationFn: (input: PatchPetMonitorSettingsInput) => {
      const current = settingsQuery.data
      if (current === undefined) throw new Error('monitor settings are not loaded')
      return patchPetMonitorSettings(petId, input, current.rowVersion)
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: petTaskKeys.settings(petId) })
  })

  useEffect(() => {
    if (petId.length === 0) return
    const stream = new ServerEventStream({
      getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo(),
      onEvent: (event) => {
        if (!event.type.startsWith('pet.task.') || event.scope?.id !== petId) return
        void queryClient.invalidateQueries({ queryKey: petTaskKeys.tasks(petId) })
        const completion = completionOf(event, petId)
        if (completion === null) return
        setCompletions((current) => [...current, completion])
        const timer = setTimeout(() => {
          setCompletions((current) => current.filter((item) => item.id !== completion.id))
          timers.current.delete(timer)
        }, COMPLETION_VISIBLE_MS)
        timers.current.add(timer)
      }
    })
    stream.start()
    return () => {
      stream.stop()
      for (const timer of timers.current) clearTimeout(timer)
      timers.current.clear()
    }
  }, [petId, queryClient])

  const dismissCompletion = useCallback((id: string) => {
    setCompletions((current) => current.filter((item) => item.id !== id))
  }, [])

  const refresh = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: petTaskKeys.tasks(petId) })
  }, [petId, queryClient])

  return {
    available: tasksQuery.data?.available ?? false,
    items: (tasksQuery.data?.items ?? []) as PetTaskDto[],
    sources: tasksQuery.data?.sources ?? [],
    settings: (settingsQuery.data ?? null) as PetMonitorSettings | null,
    completions,
    dismissCompletion,
    refresh,
    patch,
    busy: patch.isPending,
    error:
      tasksQuery.error instanceof Error
        ? tasksQuery.error.message
        : settingsQuery.error instanceof Error
          ? settingsQuery.error.message
          : patch.error instanceof Error
            ? patch.error.message
            : null
  }
}
