import { useCallback, useEffect, useMemo, useRef } from 'react'
import {
  createLive2DMotionController,
  type Live2DMotionController,
  type Live2DMotionIntent,
  type LoadedLive2D
} from '@agent2live/live2d-runtime'

export interface PetMotionActions {
  (): void
  thinking(): void
  speaking(): void
  complete(): void
}

export function usePetMotion(model: LoadedLive2D | null): PetMotionActions {
  const controllerRef = useRef<Live2DMotionController | null>(null)

  useEffect(() => {
    if (model === null) {
      controllerRef.current = null
      return
    }
    const controller = createLive2DMotionController(
      { playExperience: (id) => model.playExperience(id) },
      model.motionCapabilities()
    )
    controllerRef.current = controller
    void controller.play('idle')
    return () => {
      controller.destroy()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [model])

  const play = useCallback((intent: Live2DMotionIntent): void => {
    void controllerRef.current?.play(intent).catch((error: unknown) => {
      console.warn('[agent2live] pet feedback failed', error)
    })
  }, [])

  return useMemo(
    () =>
      Object.assign(() => play('click'), {
        thinking: () => play('thinking'),
        speaking: () => play('speaking'),
        complete: () => play('complete')
      }),
    [play]
  )
}
