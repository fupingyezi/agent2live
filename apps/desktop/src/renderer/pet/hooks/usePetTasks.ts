import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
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
const EXPIRY_MIN_DELAY_MS = 250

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

function withoutCompletion(completions: PetTaskCompletion[], id: string): PetTaskCompletion[] {
  return completions.filter((item) => item.id !== id)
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
  return { id: `${source}:${externalRunId}`, source, externalRunId, projectLabel }
}

function useTaskEventStream(
  petId: string,
  queryClient: QueryClient,
  onCompletion: (completion: PetTaskCompletion) => void
): void {
  useEffect(() => {
    if (petId.length === 0) return
    let openAt = Date.now()
    const stream = new ServerEventStream({
      getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo(),
      onStatus: (status) => {
        if (status !== 'open') return
        openAt = Date.now()
        void queryClient.invalidateQueries({ queryKey: petTaskKeys.tasks(petId) })
        void queryClient.invalidateQueries({ queryKey: petTaskKeys.settings(petId) })
      },
      onEvent: (event) => {
        if (!event.type.startsWith('pet.task.') || event.scope?.id !== petId) return
        void queryClient.invalidateQueries({ queryKey: petTaskKeys.tasks(petId) })
        if (event.type === 'pet.task.monitor_settings.updated') {
          void queryClient.invalidateQueries({ queryKey: petTaskKeys.settings(petId) })
          return
        }
        if (event.createdAt < openAt) return
        const completion = completionOf(event, petId)
        if (completion !== null) onCompletion(completion)
      }
    })
    stream.start()
    return () => stream.stop()
  }, [petId, queryClient, onCompletion])
}

function useTaskExpiryRefresh(
  petId: string,
  queryClient: QueryClient,
  items: PetTaskDto[] | undefined,
  dataUpdatedAt: number
): void {
  useEffect(() => {
    if (petId.length === 0 || items === undefined) return
    const deadlines = items
      .filter((item) => item.expiresInMs !== null)
      .map((item) => dataUpdatedAt + (item.expiresInMs ?? 0))
    if (deadlines.length === 0) return
    const nearest = Math.min(...deadlines)
    const delay = Math.max(EXPIRY_MIN_DELAY_MS, nearest - Date.now() + 50)
    const timer = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: petTaskKeys.tasks(petId) })
    }, delay)
    return () => clearTimeout(timer)
  }, [petId, queryClient, items, dataUpdatedAt])
}

function useResumeRefresh(petId: string, queryClient: QueryClient): void {
  useEffect(() => {
    if (petId.length === 0) return
    const refreshOnResume = (): void => {
      if (document.visibilityState === 'hidden') return
      void queryClient.invalidateQueries({ queryKey: petTaskKeys.tasks(petId) })
    }
    document.addEventListener('visibilitychange', refreshOnResume)
    window.addEventListener('focus', refreshOnResume)
    return () => {
      document.removeEventListener('visibilitychange', refreshOnResume)
      window.removeEventListener('focus', refreshOnResume)
    }
  }, [petId, queryClient])
}

/** 桌宠任务投影：事件驱动刷新、到期重查与按轮次去重的完成提醒。 */
export function usePetTasks(petId: string) {
  const queryClient = useQueryClient()
  const [completions, setCompletions] = useState<PetTaskCompletion[]>([])
  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const seenCompletions = useRef<Set<string>>(new Set())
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
    seenCompletions.current = new Set()
    setCompletions([])
    return () => {
      for (const timer of timers.current) clearTimeout(timer)
      timers.current.clear()
    }
  }, [petId])

  const handleCompletion = useCallback((completion: PetTaskCompletion): void => {
    if (seenCompletions.current.has(completion.id)) return
    seenCompletions.current.add(completion.id)
    setCompletions((current) => [...current, completion])
    const timer = setTimeout(() => {
      setCompletions((current) => withoutCompletion(current, completion.id))
      timers.current.delete(timer)
    }, COMPLETION_VISIBLE_MS)
    timers.current.add(timer)
  }, [])

  useTaskEventStream(petId, queryClient, handleCompletion)
  useTaskExpiryRefresh(petId, queryClient, tasksQuery.data?.items, tasksQuery.dataUpdatedAt)
  useResumeRefresh(petId, queryClient)

  const dismissCompletion = useCallback((id: string) => {
    setCompletions((current) => withoutCompletion(current, id))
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
