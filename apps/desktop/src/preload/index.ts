import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS, type Agent2LiveBridge } from '@desktop/shared'

const bridge: Agent2LiveBridge = {
  getWindowState: () => ipcRenderer.invoke(IPC_CHANNELS.getWindowState),
  setClickThrough: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setClickThrough, enabled),
  getPetWindowState: () => ipcRenderer.invoke(IPC_CHANNELS.getPetWindowState),
  setPetInteractive: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setPetInteractive, enabled),
  syncPetWindow: (config) => ipcRenderer.invoke(IPC_CHANNELS.syncPetWindow, config),
  setPetBounds: (input) => ipcRenderer.invoke(IPC_CHANNELS.setPetBounds, input),
  movePetBy: (dx, dy) => ipcRenderer.invoke(IPC_CHANNELS.movePetBy, dx, dy),
  openPet: (options) => ipcRenderer.invoke(IPC_CHANNELS.openPet, options),
  closePet: () => ipcRenderer.invoke(IPC_CHANNELS.closePet),
  showStudio: () => ipcRenderer.invoke(IPC_CHANNELS.showStudio),
  claimToolReview: (candidates) => ipcRenderer.invoke(IPC_CHANNELS.claimToolReview, candidates),
  onPetLaunch: (listener) => {
    const handle = (_event: Electron.IpcRendererEvent, value: unknown): void => {
      listener(typeof value === 'string' ? value : null)
    }
    ipcRenderer.on(IPC_CHANNELS.petLaunchChanged, handle)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.petLaunchChanged, handle)
  },
  onPetWindowChanged: (listener) => {
    const handle = (_event: Electron.IpcRendererEvent, value: unknown): void => {
      if (typeof value === 'object' && value !== null) listener(value as Parameters<typeof listener>[0])
    }
    ipcRenderer.on(IPC_CHANNELS.petWindowChanged, handle)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.petWindowChanged, handle)
  },
  cubismCoreUrl: 'agent2live-core://core/live2dcubismcore.min.js',
  selectCubismCore: () => ipcRenderer.invoke(IPC_CHANNELS.selectCubismCore),
  openWebSource: (runId, sourceId) => ipcRenderer.invoke(IPC_CHANNELS.openWebSource, runId, sourceId),
  selectFileDirectory: (target) => ipcRenderer.invoke(IPC_CHANNELS.selectFileDirectory, target),
  getLocalServiceInfo: () => ipcRenderer.invoke(IPC_CHANNELS.getLocalServiceInfo),
  petHooks: {
    status: () => ipcRenderer.invoke(IPC_CHANNELS.petHookStatus),
    install: (source) => ipcRenderer.invoke(IPC_CHANNELS.petHookInstall, source),
    uninstall: (source) => ipcRenderer.invoke(IPC_CHANNELS.petHookUninstall, source)
  },
  onPetHookChanged: (listener) => {
    const handle = (_event: Electron.IpcRendererEvent, value: unknown): void => {
      if (typeof value === 'object' && value !== null) listener(value as Parameters<typeof listener>[0])
    }
    ipcRenderer.on(IPC_CHANNELS.petHookChanged, handle)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.petHookChanged, handle)
  },
  secrets: {
    store: (input) => ipcRenderer.invoke(IPC_CHANNELS.secretStore, input),
    has: (secretRef) => ipcRenderer.invoke(IPC_CHANNELS.secretHas, { secretRef }),
    delete: (secretRef) => ipcRenderer.invoke(IPC_CHANNELS.secretDelete, { secretRef })
  }
}

contextBridge.exposeInMainWorld('agent2live', bridge)
