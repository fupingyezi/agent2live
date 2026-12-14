/** Main、preload 与 renderer 共用的 IPC 频道和桥接契约。 */
export { IPC_CHANNELS } from './ipc-contracts'
export type {
  Agent2LiveBridge,
  IpcChannel,
  OpenPetOptions,
  PetPanelRequest,
  PetWindowBounds,
  PetWindowBoundsInput,
  PetWindowState
} from './ipc-contracts'
