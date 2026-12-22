/** Main、preload 与 renderer 共用的 IPC 频道和桥接契约。 */
export { IPC_CHANNELS } from './ipc-contracts'
export type {
  Agent2LiveBridge,
  IpcChannel,
  OpenPetOptions,
  PetHookSourceStatus,
  PetHookStatusResult,
  PetPanelRequest,
  PetWindowBounds,
  PetWindowBoundsInput,
  PetWindowFlip,
  PetWindowOffset,
  PetWindowState
} from './ipc-contracts'

/** 桌宠窗口顶部菜单预留区与基准尺寸换算。 */
export {
  PET_WINDOW_MENU_ZONE,
  PET_WINDOW_PANEL_STACK_HEIGHT,
  PET_WINDOW_PANEL_ZONE,
  PET_WINDOW_PANEL_ZONE_WIDTH,
  PET_WINDOW_STACK_WIDTH,
  PET_WINDOW_TOP_RESERVE,
  petWindowBaseSize
} from './pet-window-layout'
