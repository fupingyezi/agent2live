import { useCallback, useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import { ServerEventStream } from '@renderer/shared'
import { getPetRuntime, startPetLaunch } from '../api'

function launchFromLocation(): string | null {
  return new URLSearchParams(window.location.search).get('launchId')
}

export interface PetRuntimeLoader {
  launchId: string | null
  runtime: PetRuntimeDto | null
  loading: boolean
  error: unknown | null
  reloadKey: number
  retry(): void
  markModelReady(): void
  restoreAfterLoadFailure(): boolean
}

interface ConfirmedRuntime {
  runtime: PetRuntimeDto
  launchId: string | null
}

interface RuntimeSnapshotUpdate {
  runtime(next: PetRuntimeDto): void
  loading(value: boolean): void
  error(reason: unknown | null): void
}

interface RuntimeRetryUpdate {
  error(reason: unknown | null): void
  loading(value: boolean): void
  reload(): void
  launch(next: string): void
  refresh(): void
}

function usePetUpdateStream(petId: string | undefined, refresh: () => void): void {
  useEffect(() => {
    if (petId === undefined) return
    const stream = new ServerEventStream({
      getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo(),
      onEvent: (event) => {
        if (
          (event.type === 'pet.updated' || event.type === 'pet.model.updated') &&
          event.scope.kind === 'pet' &&
          event.scope.id === petId
        ) {
          refresh()
        }
      }
    })
    stream.start()
    return () => stream.stop()
  }, [petId, refresh])
}

/** 记住最后一次成功装载的运行时；同模型更新失败时用它回退，切换其他桌宠时不回退。 */
function useRuntimeRollback() {
  const confirmedRef = useRef<ConfirmedRuntime | null>(null)
  const pendingRef = useRef<ConfirmedRuntime | null>(null)
  const rememberLaunch = useCallback((nextLaunchId: string | null) => {
    const confirmed = confirmedRef.current
    if (nextLaunchId !== null && confirmed !== null && nextLaunchId !== confirmed.launchId) {
      pendingRef.current = confirmed
    }
  }, [])
  const keepForPet = useCallback((petId: string) => {
    const pending = pendingRef.current
    if (pending !== null && pending.runtime.petId !== petId) pendingRef.current = null
  }, [])
  const markReady = useCallback((runtime: PetRuntimeDto, launchId: string | null) => {
    confirmedRef.current = { runtime, launchId }
    pendingRef.current = null
  }, [])
  const takePending = useCallback((): ConfirmedRuntime | null => {
    const pending = pendingRef.current
    pendingRef.current = null
    return pending
  }, [])
  return { rememberLaunch, keepForPet, markReady, takePending }
}

function useRuntimeSnapshot(
  launchId: string | null,
  refreshToken: number,
  keepForPet: (petId: string) => void,
  update: RuntimeSnapshotUpdate
): void {
  const updateRef = useRef(update)
  updateRef.current = update
  useEffect(() => {
    const controller = new AbortController()
    updateRef.current.loading(true)
    updateRef.current.error(null)
    void getPetRuntime(launchId, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        keepForPet(next.petId)
        updateRef.current.runtime(next)
        updateRef.current.loading(false)
        updateRef.current.error(next.modelError === null ? null : new Error(next.modelError.code))
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        updateRef.current.loading(false)
        updateRef.current.error(reason)
      })
    return () => controller.abort()
  }, [launchId, refreshToken, keepForPet])
}

function useRuntimeRetry(
  runtime: PetRuntimeDto | null,
  launchId: string | null,
  update: RuntimeRetryUpdate
): () => void {
  const updateRef = useRef(update)
  updateRef.current = update
  return useCallback(() => {
    updateRef.current.error(null)
    updateRef.current.loading(true)
    updateRef.current.reload()
    if (runtime !== null && launchId !== null) {
      void startPetLaunch(runtime.petId)
        .then((started) => {
          updateRef.current.launch(started.launchId)
        })
        .catch((reason: unknown) => {
          updateRef.current.loading(false)
          updateRef.current.error(reason)
        })
      return
    }
    updateRef.current.refresh()
  }, [launchId, runtime])
}

export function usePetRuntime(): PetRuntimeLoader {
  const [launchId, setLaunchId] = useState<string | null>(launchFromLocation)
  const [runtime, setRuntime] = useState<PetRuntimeDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown | null>(null)
  const [refreshToken, setRefreshToken] = useState(0)
  const [reloadKey, setReloadKey] = useState(0)
  const { rememberLaunch, keepForPet, markReady, takePending } = useRuntimeRollback()
  const runtimeRef = useRef(runtime)
  const launchIdRef = useRef(launchId)
  runtimeRef.current = runtime
  launchIdRef.current = launchId
  // 事件流只刷新运行时快照；模型重载由显式重试或模型/缩放参数变化触发，窗口位置保存不重载模型。
  const refreshRuntime = useCallback(() => {
    setRefreshToken((value) => value + 1)
  }, [])

  useEffect(
    () =>
      window.agent2live.onPetLaunch((next) => {
        rememberLaunch(next)
        setLaunchId(next)
      }),
    [rememberLaunch]
  )

  useEffect(
    () =>
      window.agent2live.onPetWindowChanged((windowConfig) => {
        setRuntime((current) => (current === null ? current : { ...current, window: windowConfig }))
      }),
    []
  )

  useRuntimeSnapshot(launchId, refreshToken, keepForPet, {
    runtime: setRuntime,
    loading: setLoading,
    error: setError
  })
  usePetUpdateStream(runtime?.petId, refreshRuntime)

  const markModelReady = useCallback(() => {
    if (runtimeRef.current !== null) markReady(runtimeRef.current, launchIdRef.current)
  }, [markReady])

  const restoreAfterLoadFailure = useCallback((): boolean => {
    const previous = takePending()
    if (previous === null) return false
    setRuntime(previous.runtime)
    setLaunchId(previous.launchId)
    setLoading(false)
    setError(null)
    return true
  }, [takePending])

  const retry = useRuntimeRetry(runtime, launchId, {
    error: setError,
    loading: setLoading,
    reload: () => setReloadKey((value) => value + 1),
    launch: setLaunchId,
    refresh: () => setRefreshToken((value) => value + 1)
  })

  return {
    launchId,
    runtime,
    loading,
    error,
    reloadKey,
    retry,
    markModelReady,
    restoreAfterLoadFailure
  }
}
