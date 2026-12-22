import { app, BrowserWindow, dialog, protocol } from 'electron'
import { join } from 'node:path'
import { createStudioWindow } from './windows/studio-window'
import { getPetWindowController } from './windows/pet-window'
import { registerPetHookIpc, registerSecretIpc, registerWindowIpc } from './ipc'
import { registerModelProtocol } from './live2d/model-protocol'
import { registerCoreProtocol } from './live2d/core-protocol'
import { registerAppSchemes } from './live2d/app-schemes'
import { cleanupDraftSecrets } from './secrets/secret-vault'
import { getSidecarInfo, startSidecar, stopSidecar, watchSidecarForDev } from './sidecar/lifecycle'
import { startPetWindow } from './windows/pet-restore'
import { initPetHookMonitor } from './pet/hook-monitor'

app.setName('agent2live')
if (process.env.AGENT2LIVE_DATA_DIR) {
  app.setPath('userData', process.env.AGENT2LIVE_DATA_DIR)
}

// End-to-end runs must not touch the developer's real keychain-backed vault file.
if (process.env.AGENT2LIVE_E2E === '1' && process.env.AGENT2LIVE_DATA_DIR) {
  app.setPath('userData', join(process.env.AGENT2LIVE_DATA_DIR, 'electron-user-data'))
}

// Custom schemes must be registered as privileged before the app becomes ready.
registerAppSchemes((schemes) => protocol.registerSchemesAsPrivileged(schemes))

function modelRoot(): string | null {
  return process.env.AGENT2LIVE_MODEL_ROOT ?? null
}

function shouldForceOpenPet(): boolean {
  return process.env.AGENT2LIVE_OPEN_PET === '1'
}

function openPetAtStartup(): void {
  void startPetWindow({
    force: shouldForceOpenPet(),
    info: getSidecarInfo(),
    open: () => getPetWindowController().open()
  })
}

async function bootstrap(): Promise<void> {
  cleanupDraftSecrets()
  registerModelProtocol(modelRoot)
  registerCoreProtocol(app.getPath('userData'))
  registerWindowIpc()
  registerSecretIpc()
  registerPetHookIpc()
  initPetHookMonitor()
  if (process.env.AGENT2LIVE_SKIP_SIDECAR !== '1') {
    try {
      await startSidecar()
      watchSidecarForDev()
    } catch (error) {
      console.error('sidecar failed to start', error)
      if (!process.env.AGENT2LIVE_E2E) {
        dialog.showErrorBox('agent2live 本地服务启动失败', String(error))
      }
    }
  }
  createStudioWindow()
  openPetAtStartup()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createStudioWindow()
      openPetAtStartup()
    }
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const studio = BrowserWindow.getAllWindows().find((win) => win.getTitle().includes('Studio'))
    if (studio) {
      if (studio.isMinimized()) studio.restore()
      studio.show()
      studio.focus()
    }
  })

  app
    .whenReady()
    .then(bootstrap)
    .catch((error: unknown) => {
      console.error('bootstrap failed', error)
    })

  app.on('will-quit', () => {
    getPetWindowController().destroy()
    stopSidecar()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
