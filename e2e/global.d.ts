import type { Agent2LiveBridge } from '../apps/desktop/src/shared/ipc-contracts'
import type { Live2DProbe } from '../packages/live2d-runtime/src/probe'

declare global {
  interface Window {
    agent2live: Agent2LiveBridge
    __agent2liveProbe?: Live2DProbe
  }
}

export {}
