import type {
  ExternalTaskSource,
  ExternalTaskSourceStatus,
  FileGrantTarget,
  LocalServiceInfo
} from '@agent2live/contracts'
import type { PetWindowConfig } from '@agent2live/contracts'

/**
 * 渲染进程与 Electron 主进程之间的 IPC 通道名与消息类型。
 * 通道名按前缀分组（window、cubism、local-service、secrets），两端都从此常量引用，避免字符串漂移。
 */
export const IPC_CHANNELS = {
  openWebSource: 'web:open-source',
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
  claimToolReview: 'window:claim-tool-review',
  petLaunchChanged: 'window:pet-launch-changed',
  selectCubismCore: 'cubism:select-core',
  selectFileDirectory: 'files:select-directory',
  getLocalServiceInfo: 'local-service:get-info',
  petHookStatus: 'pet-hook:status',
  petHookInstall: 'pet-hook:install',
  petHookUninstall: 'pet-hook:uninstall',
  petHookChanged: 'pet-hook:changed',
  secretStore: 'secrets:store',
  secretHas: 'secrets:has',
  secretDelete: 'secrets:delete'
} as const

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]

/** 桌宠窗口在屏幕上的像素位置与尺寸。 */
export interface PetWindowBounds {
  x: number
  y: number
  width: number
  height: number
}

/** 内容相对窗口左上角的偏移，用于对齐画布与窗口框。 */
export interface PetWindowOffset {
  x: number
  y: number
}

/**
 * 桌宠布局翻转：horizontal 把侧栏翻到画布另一侧，vertical 把顶部浮层翻到画布下方。
 */
export interface PetWindowFlip {
  horizontal: boolean
  vertical: boolean
}

/**
 * 桌宠窗口的完整状态：可见性、穿透、置顶与透明标志，加上所在显示器、边界和基准偏移。
 * 每次 IPC 写操作都返回该状态，渲染进程据此同步本地视图。
 */
export interface PetWindowState {
  visible: boolean
  clickThrough: boolean
  alwaysOnTop: boolean
  transparent: boolean
  focused: boolean
  displayId: number
  bounds: PetWindowBounds
  baseOffset: PetWindowOffset
  /**
   * 布局翻转状态：贴顶拖拽触发竖向翻转，左侧空间不足触发横向翻转。
   */
  flipped: PetWindowFlip
}

export interface OpenPetOptions {
  launchId?: string
}

/** 桌宠窗口侧栏面板预留尺寸。 */
export interface PetPanelRequest {
  width: number
  height: number
}

/** 重设桌宠窗口边界的输入：面板展开时一并纳入尺寸计算。 */
export interface PetWindowBoundsInput {
  width: number
  height: number
  config: PetWindowConfig
  panel?: PetPanelRequest | null
}

/** 单个来源的安装与观测状态摘要，只含受限原因码，不含路径或凭证。 */
export interface PetHookSourceStatus {
  source: ExternalTaskSource
  status: ExternalTaskSourceStatus
  reasonCode: string | null
}

/** 两个来源的 Hook 监听状态。 */
export interface PetHookStatusResult {
  sources: PetHookSourceStatus[]
}

/** preload 暴露给渲染进程的桥接接口。
 * onPetLaunch 与 onPetWindowChanged 返回取消订阅函数；secrets 一组只传引用与标签，明文不经过渲染进程持久化。
 */
export interface Agent2LiveBridge {
  openWebSource(runId: string, sourceId: string): Promise<void>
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
  claimToolReview(candidates: string[]): Promise<string | null>
  onPetLaunch(listener: (launchId: string | null) => void): () => void
  onPetWindowChanged(listener: (config: PetWindowConfig) => void): () => void
  cubismCoreUrl: string
  selectCubismCore(): Promise<{ imported: boolean }>
  selectFileDirectory(target: FileGrantTarget): Promise<'granted' | 'cancelled' | 'failed'>
  getLocalServiceInfo(): Promise<LocalServiceInfo>
  petHooks: {
    status(): Promise<PetHookStatusResult>
    install(source: ExternalTaskSource): Promise<PetHookStatusResult>
    uninstall(source: ExternalTaskSource): Promise<PetHookStatusResult>
  }
  onPetHookChanged(listener: (status: PetHookStatusResult) => void): () => void
  secrets: {
    store(input: { label: string; value: string }): Promise<{ secretRef: string }>
    has(secretRef: string): Promise<boolean>
    delete(secretRef: string): Promise<{ ok: true }>
  }
}
