import { app, BrowserWindow, dialog, protocol } from 'electron'
import { join } from 'node:path'
import { createStudioWindow } from './windows'
import { getPetWindowController } from './pet-window'
import { registerSecretIpc, registerWindowIpc } from './ipc'
import { registerModelProtocol } from './model-protocol'
import { registerCoreProtocol } from './core-protocol'
import { registerAppSchemes } from './app-schemes'
import { cleanupDraftSecrets } from './secrets'
import { startSidecar, stopSidecar, watchSidecarForDev } from './sidecar'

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

function shouldOpenPet(): boolean {
  return process.env.AGENT2LIVE_OPEN_PET === '1'
}

async function bootstrap(): Promise<void> {
  cleanupDraftSecrets()
  registerModelProtocol(modelRoot)
  registerCoreProtocol(app.getPath('userData'))
  registerWindowIpc()
  registerSecretIpc()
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
  if (shouldOpenPet()) getPetWindowController().open()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createStudioWindow()
      if (shouldOpenPet()) getPetWindowController().open()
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
