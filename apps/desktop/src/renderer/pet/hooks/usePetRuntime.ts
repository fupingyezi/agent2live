import { useCallback, useEffect, useState } from 'react'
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
}

function usePetUpdateStream(petId: string | undefined, refresh: () => void): void {
  useEffect(() => {
    if (petId === undefined) return
    const stream = new ServerEventStream({
      getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo(),
      onEvent: (event) => {
        if (event.type === 'pet.updated' && event.scope.kind === 'pet' && event.scope.id === petId) {
          refresh()
        }
      }
    })
    stream.start()
    return () => stream.stop()
  }, [petId, refresh])
}

export function usePetRuntime(): PetRuntimeLoader {
  const [launchId, setLaunchId] = useState<string | null>(launchFromLocation)
  const [runtime, setRuntime] = useState<PetRuntimeDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown | null>(null)
  const [refreshToken, setRefreshToken] = useState(0)
  const [reloadKey, setReloadKey] = useState(0)
  // 事件流只刷新运行时快照；模型重载由显式重试或模型/缩放参数变化触发，窗口位置保存不重载模型。
  const refreshRuntime = useCallback(() => {
    setRefreshToken((value) => value + 1)
  }, [])

  useEffect(
    () =>
      window.agent2live.onPetLaunch((next) => {
        setLaunchId(next)
      }),
    []
  )

  useEffect(
    () =>
      window.agent2live.onPetWindowChanged((windowConfig) => {
        setRuntime((current) => (current === null ? current : { ...current, window: windowConfig }))
      }),
    []
  )

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void getPetRuntime(launchId, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        setRuntime(next)
        setLoading(false)
        setError(next.modelError === null ? null : new Error(next.modelError.code))
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setLoading(false)
        setError(reason)
      })
    return () => controller.abort()
  }, [launchId, refreshToken])

  usePetUpdateStream(runtime?.petId, refreshRuntime)

  const retry = useCallback(() => {
    setError(null)
    setLoading(true)
    setReloadKey((value) => value + 1)
    if (runtime !== null && launchId !== null) {
      void startPetLaunch(runtime.petId)
        .then((started) => {
          setLaunchId(started.launchId)
        })
        .catch((reason: unknown) => {
          setLoading(false)
          setError(reason)
        })
      return
    }
    setRefreshToken((value) => value + 1)
  }, [launchId, runtime])

  return { launchId, runtime, loading, error, reloadKey, retry }
}
