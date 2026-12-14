import { useEffect } from 'react'
import type { LoadedLive2D } from '@agent2live/live2d-runtime'

/** 自动化运行时固定动画帧并暴露真实模型命中检测，生产普通窗口不注册该对象。 */
export function usePetTestControls(model: LoadedLive2D | null): void {
  useEffect(() => {
    if (!navigator.webdriver || model === null) return
    window.__agent2liveTest = {
      pause() {
        model.app.ticker.stop()
        model.app.renderer.render(model.app.stage)
      },
      resume() {
        model.app.ticker.start()
      },
      hitTest: (x, y) => {
        const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="pet-canvas"]')
        const rect = canvas?.getBoundingClientRect()
        return model.hitTest(x - (rect?.left ?? 0), y - (rect?.top ?? 0))
      }
    }
    return () => {
      delete window.__agent2liveTest
    }
  }, [model])
}
