import { useCallback, useEffect, useRef } from 'react'
import {
  createLive2DMotionController,
  type Live2DMotionController,
  type LoadedLive2D
} from '@agent2live/live2d-runtime'

export function usePetMotion(model: LoadedLive2D | null): () => void {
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

  return useCallback(() => {
    void controllerRef.current?.play('click').catch((error: unknown) => {
      console.warn('[agent2live] pet feedback failed', error)
    })
  }, [])
}
