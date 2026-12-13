import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS, type Agent2LiveBridge } from '@desktop/shared'

const bridge: Agent2LiveBridge = {
  getWindowState: () => ipcRenderer.invoke(IPC_CHANNELS.getWindowState),
  setClickThrough: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setClickThrough, enabled),
  getPetWindowState: () => ipcRenderer.invoke(IPC_CHANNELS.getPetWindowState),
  setPetInteractive: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setPetInteractive, enabled),
  setPetBounds: (input) => ipcRenderer.invoke(IPC_CHANNELS.setPetBounds, input),
  movePetBy: (dx, dy) => ipcRenderer.invoke(IPC_CHANNELS.movePetBy, dx, dy),
  openPet: (options) => ipcRenderer.invoke(IPC_CHANNELS.openPet, options),
  showStudio: () => ipcRenderer.invoke(IPC_CHANNELS.showStudio),
  onPetLaunch: (listener) => {
    const handle = (_event: Electron.IpcRendererEvent, value: unknown): void => {
      listener(typeof value === 'string' ? value : null)
    }
    ipcRenderer.on(IPC_CHANNELS.petLaunchChanged, handle)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.petLaunchChanged, handle)
  },
  cubismCoreUrl: 'agent2live-core://core/live2dcubismcore.min.js',
  selectCubismCore: () => ipcRenderer.invoke(IPC_CHANNELS.selectCubismCore),
  getLocalServiceInfo: () => ipcRenderer.invoke(IPC_CHANNELS.getLocalServiceInfo),
  secrets: {
    store: (input) => ipcRenderer.invoke(IPC_CHANNELS.secretStore, input),
    has: (secretRef) => ipcRenderer.invoke(IPC_CHANNELS.secretHas, { secretRef }),
    delete: (secretRef) => ipcRenderer.invoke(IPC_CHANNELS.secretDelete, { secretRef })
  }
}

contextBridge.exposeInMainWorld('agent2live', bridge)
