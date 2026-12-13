import type { Agent2LiveBridge } from '@desktop/shared'
import type { Live2DProbe } from '@agent2live/live2d-runtime'

declare global {
  interface Window {
    agent2live: Agent2LiveBridge
    __agent2liveProbe?: Live2DProbe
    __agent2liveTest?: {
      pause(): void
      resume(): void
      hitTest(x: number, y: number): boolean
    }
  }
}

export {}
