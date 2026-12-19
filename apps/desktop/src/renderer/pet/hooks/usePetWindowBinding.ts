import { useCallback, useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto, PetWindowConfig } from '@agent2live/contracts'
import type { Live2DMetrics } from '@agent2live/live2d-runtime'
import { petWindowBaseSize, PET_WINDOW_PANEL_ZONE, type PetWindowFlip } from '@desktop/shared'
import { commitPetLaunch, failPetLaunch } from '../api'
import { flippedFromState } from '../pet-window-layout'
import type { PetRuntimeLoader } from './usePetRuntime'

const RECOVERY_BOUNDS = { width: 320, height: 112 }

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : 'PET_MODEL_LOAD_FAILED'
  return /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'PET_MODEL_LOAD_FAILED'
}

function describeError(error: unknown): void {
  console.error('[agent2live] pet model failed', error)
}

function fallbackWindowConfig(): PetWindowConfig {
  const availableWidth = window.screen.availWidth || window.innerWidth || 1440
  const availableHeight = window.screen.availHeight || window.innerHeight || 900
  return {
    x: Math.max(0, availableWidth - RECOVERY_BOUNDS.width - 20),
    y: Math.max(0, availableHeight - RECOVERY_BOUNDS.height - 20),
    displayId: -1,
    scale: 1,
    clickThrough: false
  }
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
  metrics(metrics: Live2DMetrics): Promise<PetWindowFlip>
  ready(idleReady: boolean): Promise<void>
  failed(error: unknown): void
  retry(): void
}

export function usePetWindowBinding(
  loader: Pick<
    PetRuntimeLoader,
    'launchId' | 'runtime' | 'error' | 'retry' | 'markModelReady' | 'restoreAfterLoadFailure'
  >
): PetWindowBinding {
  const [error, setError] = useState<unknown | null>(loader.error)
  const hasPreviousFrameRef = useRef(false)
  const lastLoaderErrorRef = useRef<unknown | null>(null)
  const runtimeRef = useRef(loader.runtime)
  const launchIdRef = useRef(loader.launchId)
  const loaderRef = useRef(loader)
  runtimeRef.current = loader.runtime
  launchIdRef.current = loader.launchId
  loaderRef.current = loader

  const failed = useCallback((reason: unknown) => {
    describeError(reason)
    setError(reason)
    if (!hasPreviousFrameRef.current) {
      void showRecoveryBounds(runtimeRef.current?.window ?? fallbackWindowConfig())
    }
    const currentLaunchId = launchIdRef.current
    if (currentLaunchId !== null) {
      void failPetLaunch(currentLaunchId, safeErrorCode(reason)).catch(describeError)
    }
    loaderRef.current.restoreAfterLoadFailure()
  }, [])

  const metrics = useCallback(async (next: Live2DMetrics): Promise<PetWindowFlip> => {
    const runtime = runtimeRef.current
    if (runtime === null) throw new Error('PET_RUNTIME_UNAVAILABLE')
    const state = await window.agent2live.setPetBounds({
      ...petWindowBaseSize(next.viewport),
      config: runtime.window,
      panel: PET_WINDOW_PANEL_ZONE
    })
    await window.agent2live.setPetInteractive(!runtime.window.clickThrough)
    return flippedFromState(state)
  }, [])

  const ready = useCallback(async (idleReady: boolean) => {
    const runtime = runtimeRef.current
    if (runtime === null) throw new Error('PET_RUNTIME_UNAVAILABLE')
    const currentLaunchId = launchIdRef.current
    if (currentLaunchId !== null) {
      await commitPetLaunch(currentLaunchId, runtime.artifactHash, idleReady)
    }
    hasPreviousFrameRef.current = true
    loaderRef.current.markModelReady()
    setError(null)
  }, [])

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
