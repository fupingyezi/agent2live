import type { LocalServiceInfo } from '@agent2live/contracts'
import type { PetWindowConfig } from '@agent2live/contracts'

export const IPC_CHANNELS = {
  getWindowState: 'window:get-state',
  getPetWindowState: 'window:get-pet-state',
  setClickThrough: 'window:set-click-through',
  setPetInteractive: 'window:set-pet-interactive',
  setPetBounds: 'window:set-pet-bounds',
  syncPetWindow: 'window:sync-pet-window',
  petWindowChanged: 'window:pet-window-changed',
  movePetBy: 'window:move-pet-by',
  openPet: 'window:open-pet',
  closePet: 'window:close-pet',
  showStudio: 'window:show-studio',
  petLaunchChanged: 'window:pet-launch-changed',
  selectCubismCore: 'cubism:select-core',
  getLocalServiceInfo: 'local-service:get-info',
  secretStore: 'secrets:store',
  secretHas: 'secrets:has',
  secretDelete: 'secrets:delete'
} as const

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]

export interface PetWindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface PetWindowOffset {
  x: number
  y: number
}

export interface PetWindowState {
  visible: boolean
  clickThrough: boolean
  alwaysOnTop: boolean
  transparent: boolean
  focused: boolean
  displayId: number
  bounds: PetWindowBounds
  baseOffset: PetWindowOffset
}

export interface OpenPetOptions {
  launchId?: string
}

export interface PetPanelRequest {
  width: number
  height: number
  side: 'left' | 'right' | 'above'
}

export interface PetWindowBoundsInput {
  width: number
  height: number
  config: PetWindowConfig
  panel?: PetPanelRequest | null
}

export interface Agent2LiveBridge {
  getWindowState(): Promise<PetWindowState>
  setClickThrough(enabled: boolean): Promise<PetWindowState>
  getPetWindowState(): Promise<PetWindowState>
  setPetInteractive(enabled: boolean): Promise<PetWindowState>
  syncPetWindow(config: PetWindowConfig): Promise<PetWindowState>
  setPetBounds(input: PetWindowBoundsInput): Promise<PetWindowState>
  movePetBy(dx: number, dy: number): Promise<PetWindowState>
  openPet(options?: OpenPetOptions): Promise<PetWindowState>
  closePet(): Promise<void>
  showStudio(): Promise<void>
  onPetLaunch(listener: (launchId: string | null) => void): () => void
  onPetWindowChanged(listener: (config: PetWindowConfig) => void): () => void
  cubismCoreUrl: string
  selectCubismCore(): Promise<{ imported: boolean }>
  getLocalServiceInfo(): Promise<LocalServiceInfo>
  secrets: {
    store(input: { label: string; value: string }): Promise<{ secretRef: string }>
    has(secretRef: string): Promise<boolean>
    delete(secretRef: string): Promise<{ ok: true }>
  }
}
