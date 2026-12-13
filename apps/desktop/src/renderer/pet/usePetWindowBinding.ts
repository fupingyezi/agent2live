import { useCallback, useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto, PetWindowConfig } from '@agent2live/contracts'
import type { Live2DMetrics } from '@agent2live/live2d-runtime'
import { commitPetLaunch, failPetLaunch } from './api'
import type { PetRuntimeLoader } from './usePetRuntime'

const RECOVERY_BOUNDS = { width: 320, height: 112 }

const DEFAULT_WINDOW: PetWindowConfig = {
  x: 0,
  y: 0,
  displayId: -1,
  scale: 1,
  clickThrough: false
}

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : 'PET_MODEL_LOAD_FAILED'
  return /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'PET_MODEL_LOAD_FAILED'
}

function describeError(error: unknown): void {
  console.error('[agent2live] pet model failed', error)
}

async function showRecoveryBounds(config: PetWindowConfig): Promise<void> {
  try {
    await window.agent2live.setPetBounds({ ...RECOVERY_BOUNDS, config })
    if (!config.clickThrough) await window.agent2live.setPetInteractive(true)
  } catch (error) {
    describeError(error)
  }
}

export interface PetWindowBinding {
  hasPreviousFrame: boolean
  error: unknown | null
  metrics(metrics: Live2DMetrics): void
  ready(): Promise<void>
  failed(error: unknown): void
  retry(): void
}

export function usePetWindowBinding(
  loader: Pick<PetRuntimeLoader, 'launchId' | 'runtime' | 'error' | 'retry'>
): PetWindowBinding {
  const [error, setError] = useState<unknown | null>(loader.error)
  const hasPreviousFrameRef = useRef(false)
  const lastLoaderErrorRef = useRef<unknown | null>(null)
  const runtimeRef = useRef(loader.runtime)
  const launchIdRef = useRef(loader.launchId)
  runtimeRef.current = loader.runtime
  launchIdRef.current = loader.launchId

  const failed = useCallback((reason: unknown) => {
    describeError(reason)
    setError(reason)
    if (!hasPreviousFrameRef.current) {
      void showRecoveryBounds(runtimeRef.current?.window ?? DEFAULT_WINDOW)
    }
    const currentLaunchId = launchIdRef.current
    if (currentLaunchId !== null) {
      void failPetLaunch(currentLaunchId, safeErrorCode(reason)).catch(describeError)
    }
  }, [])

  const metrics = useCallback(
    (next: Live2DMetrics) => {
      const runtime = runtimeRef.current
      if (runtime === null) return
      void window.agent2live
        .setPetBounds({
          width: next.viewport.width,
          height: next.viewport.height,
          config: runtime.window
        })
        .then(() => window.agent2live.setPetInteractive(!runtime.window.clickThrough))
        .catch(failed)
    },
    [failed]
  )

  const ready = useCallback(async () => {
    const runtime = runtimeRef.current
    if (runtime === null) return
    try {
      const currentLaunchId = launchIdRef.current
      if (currentLaunchId !== null) await commitPetLaunch(currentLaunchId, runtime.artifactHash)
      hasPreviousFrameRef.current = true
      setError(null)
    } catch (reason) {
      failed(reason)
    }
  }, [failed])

  useEffect(() => {
    if (loader.error === null || loader.error === lastLoaderErrorRef.current) return
    lastLoaderErrorRef.current = loader.error
    failed(loader.error)
  }, [failed, loader.error])

  const retry = useCallback(() => {
    setError(null)
    loader.retry()
  }, [loader])

  return {
    hasPreviousFrame: hasPreviousFrameRef.current,
    error,
    metrics,
    ready,
    failed,
    retry
  }
}
