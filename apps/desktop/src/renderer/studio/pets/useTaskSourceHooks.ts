import { useCallback, useEffect, useState } from 'react'
import type { ExternalTaskSource } from '@agent2live/contracts'
import type { PetHookSourceStatus } from '@desktop/shared'

const DEFAULT_STATUSES: PetHookSourceStatus[] = [
  { source: 'claude', status: 'not_installed', reasonCode: null },
  { source: 'codex', status: 'not_installed', reasonCode: null }
]

export interface TaskSourceHooksState {
  statuses: PetHookSourceStatus[]
  busySource: ExternalTaskSource | null
  error: string | null
  install(source: ExternalTaskSource): Promise<void>
  uninstall(source: ExternalTaskSource): Promise<void>
  refresh(): Promise<void>
}

function normalizeStatuses(result: { sources: PetHookSourceStatus[] }): PetHookSourceStatus[] {
  const bySource = new Map(result.sources.map((item) => [item.source, item]))
  return DEFAULT_STATUSES.map((fallback) => bySource.get(fallback.source) ?? fallback)
}

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message.length > 0 ? reason.message : fallback
}

/** 通过 main 的受限 IPC 管理两个 CLI 的 Hook 安装状态，状态变更由主进程推送。 */
export function useTaskSourceHooks(): TaskSourceHooksState {
  const [statuses, setStatuses] = useState<PetHookSourceStatus[]>(DEFAULT_STATUSES)
  const [busySource, setBusySource] = useState<ExternalTaskSource | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const bridge = window.agent2live?.petHooks
    if (typeof bridge?.status === 'function') {
      void bridge
        .status()
        .then((result) => {
          if (active) setStatuses(normalizeStatuses(result))
        })
        .catch((reason: unknown) => {
          if (active) setError(errorText(reason, '读取监听状态失败'))
        })
    }
    const subscribe = window.agent2live?.onPetHookChanged
    if (typeof subscribe !== 'function') {
      return () => {
        active = false
      }
    }
    const unsubscribe = subscribe((result) => {
      if (active) setStatuses(normalizeStatuses(result))
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    const bridge = window.agent2live?.petHooks
    if (typeof bridge?.status !== 'function') return
    try {
      setStatuses(normalizeStatuses(await bridge.status()))
    } catch (reason) {
      setError(errorText(reason, '读取监听状态失败'))
    }
  }, [])

  const run = useCallback(
    async (
      source: ExternalTaskSource,
      action: (bridge: NonNullable<Window['agent2live']['petHooks']>) => Promise<{
        sources: PetHookSourceStatus[]
      }>
    ): Promise<void> => {
      const bridge = window.agent2live?.petHooks
      if (typeof bridge?.install !== 'function' || typeof bridge?.uninstall !== 'function') return
      setBusySource(source)
      setError(null)
      try {
        setStatuses(normalizeStatuses(await action(bridge)))
      } catch (reason) {
        setError(errorText(reason, '操作失败'))
        await refresh()
      } finally {
        setBusySource(null)
      }
    },
    [refresh]
  )

  const install = useCallback(
    (source: ExternalTaskSource): Promise<void> => run(source, (bridge) => bridge.install(source)),
    [run]
  )
  const uninstall = useCallback(
    (source: ExternalTaskSource): Promise<void> => run(source, (bridge) => bridge.uninstall(source)),
    [run]
  )

  return { statuses, busySource, error, install, uninstall, refresh }
}
