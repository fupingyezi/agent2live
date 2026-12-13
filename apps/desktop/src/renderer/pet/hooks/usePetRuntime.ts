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
  const [retryToken, setRetryToken] = useState(0)
  const refreshRuntime = useCallback(() => {
    setRetryToken((value) => value + 1)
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
  }, [launchId, retryToken])

  usePetUpdateStream(runtime?.petId, refreshRuntime)

  const retry = useCallback(() => {
    setError(null)
    if (runtime !== null && launchId !== null) {
      setLoading(true)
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
    if (runtime !== null) {
      setLoading(true)
      setRetryToken((value) => value + 1)
      return
    }
    setLoading(true)
    setRetryToken((value) => value + 1)
  }, [launchId, runtime])

  return { launchId, runtime, loading, error, reloadKey: retryToken, retry }
}
