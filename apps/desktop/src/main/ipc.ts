import { app, dialog, ipcMain, shell } from 'electron'
import { resolveWebSource } from './web-source'
import { readFile } from 'node:fs/promises'
import { IPC_CHANNELS, type PetWindowBoundsInput } from '@desktop/shared'
import { externalTaskSourceSchema, isId, petWindowConfigSchema } from '@agent2live/contracts'
import { getStudioWindow, showStudioWindow } from './windows/studio-window'
import { getSidecarInfo, grantSelectedDirectory } from './sidecar/lifecycle'
import { fileGrantTargetSchema } from '@agent2live/contracts'
import { secretRefSchema, secretStoreSchema } from './secrets/schema'
import { getSecretVault } from './secrets/secret-vault'
import { storeCubismCore } from './live2d/cubism-core'
import { getPetWindowController } from './windows/pet-window'
import { ToolReviewOwnership } from './windows/tool-review-ownership'
import { installPetHook, refreshPetHookStatus, uninstallPetHook } from './pet/hook-monitor'

function openPetOptions(value: unknown): { launchId?: string } {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object') throw new Error('REQUEST_INVALID')
  const launchId = (value as { launchId?: unknown }).launchId
  if (launchId === undefined) return {}
  if (typeof launchId !== 'string' || !isId('petLaunch', launchId)) {
    throw new Error('REQUEST_INVALID')
  }
  return { launchId }
}

function assertPetSender(senderId: number): void {
  const pet = getPetWindowController().getWindow()
  if (pet === null || pet.webContents.id !== senderId) {
    throw new Error('window is not allowed to call pet IPC')
  }
}

function assertStudioSender(senderId: number): void {
  const studio = getStudioWindow()
  if (!studio || studio.isDestroyed() || studio.webContents.id !== senderId) {
    throw new Error('FORBIDDEN')
  }
}

function registerFilePicker(): void {
  ipcMain.handle(IPC_CHANNELS.selectFileDirectory, async (event, raw: unknown) => {
    assertStudioSender(event.sender.id)
    const studio = getStudioWindow()
    if (!studio) throw new Error('FORBIDDEN')
    const target = fileGrantTargetSchema.parse(raw)
    const title =
      target.definitionId === 'artwork.prompt.suggestion'
        ? '授权所选项目的提示词助手读取目录'
        : target.definitionId === 'pet.direct_chat'
          ? '授权所选桌宠会话读取目录'
          : '授权所选调试会话读取目录'
    const result = await dialog.showOpenDialog(studio, {
      title,
      buttonLabel: '允许读取',
      properties: ['openDirectory']
    })
    const directory = result.filePaths[0]
    if (result.canceled || !directory) return 'cancelled'
    assertStudioSender(event.sender.id)
    return (await grantSelectedDirectory(directory, target)) ? 'granted' : 'failed'
  })
}

const reviewOwnership = new ToolReviewOwnership()

function registerToolReviewOwnership(): void {
  ipcMain.handle(IPC_CHANNELS.claimToolReview, (event, candidates: unknown) => {
    const studio = getStudioWindow()
    const pet = getPetWindowController().getWindow()
    const sender = event.sender.id
    if (pet?.webContents.id !== sender) assertStudioSender(sender)
    if (
      !Array.isArray(candidates) ||
      candidates.length > 128 ||
      candidates.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)
    ) {
      throw new Error('REQUEST_INVALID')
    }
    const visible = []
    if (studio && !studio.isDestroyed() && studio.isVisible() && !studio.isMinimized()) {
      visible.push(studio.webContents.id)
    }
    if (pet?.isVisible()) visible.push(pet.webContents.id)
    return reviewOwnership.claim(sender, candidates, visible)
  })
}

export function registerWindowIpc(): void {
  registerToolReviewOwnership()
  ipcMain.handle(IPC_CHANNELS.openWebSource, async (event, runId: unknown, sourceId: unknown) => {
    assertStudioSender(event.sender.id)
    const url = await resolveWebSource(getSidecarInfo(), runId, sourceId)
    await shell.openExternal(url)
  })
  ipcMain.handle(IPC_CHANNELS.getWindowState, (event) => {
    assertPetSender(event.sender.id)
    return getPetWindowController().getState()
  })
  ipcMain.handle(IPC_CHANNELS.getPetWindowState, (event) => {
    assertPetSender(event.sender.id)
    return getPetWindowController().getState()
  })
  ipcMain.handle(IPC_CHANNELS.setClickThrough, (event, value: unknown) => {
    assertPetSender(event.sender.id)
    if (typeof value !== 'boolean') throw new Error('click-through value must be boolean')
    return getPetWindowController().setInteractive(!value)
  })
  ipcMain.handle(IPC_CHANNELS.setPetInteractive, (event, value: unknown) => {
    assertPetSender(event.sender.id)
    if (typeof value !== 'boolean') throw new Error('REQUEST_INVALID')
    return getPetWindowController().setInteractive(value)
  })
  ipcMain.handle(IPC_CHANNELS.setPetBounds, (event, value: unknown) => {
    assertPetSender(event.sender.id)
    return getPetWindowController().setBounds(value as PetWindowBoundsInput)
  })
  ipcMain.handle(IPC_CHANNELS.syncPetWindow, (event, value: unknown) => {
    assertStudioSender(event.sender.id)
    const config = petWindowConfigSchema.parse(value)
    const controller = getPetWindowController()
    return controller.syncWindow(config)
  })
  ipcMain.handle(IPC_CHANNELS.movePetBy, (event, dx: unknown, dy: unknown) => {
    assertPetSender(event.sender.id)
    if (typeof dx !== 'number' || typeof dy !== 'number') throw new Error('REQUEST_INVALID')
    return getPetWindowController().moveBy(dx, dy)
  })
  ipcMain.handle(IPC_CHANNELS.openPet, (event, value: unknown) => {
    assertStudioSender(event.sender.id)
    return getPetWindowController().open(openPetOptions(value))
  })
  ipcMain.handle(IPC_CHANNELS.closePet, (event) => {
    assertStudioSender(event.sender.id)
    getPetWindowController().destroy()
  })
  ipcMain.handle(IPC_CHANNELS.showStudio, (event) => {
    assertPetSender(event.sender.id)
    showStudioWindow()
  })
  registerFilePicker()
  ipcMain.handle(IPC_CHANNELS.selectCubismCore, async (event) => {
    assertStudioSender(event.sender.id)
    const studio = getStudioWindow()
    const result =
      studio === null
        ? await dialog.showOpenDialog({
            properties: ['openFile'],
            filters: [{ name: 'Cubism Core', extensions: ['js'] }]
          })
        : await dialog.showOpenDialog(studio, {
            properties: ['openFile'],
            filters: [{ name: 'Cubism Core', extensions: ['js'] }]
          })
    const file = result.filePaths[0]
    if (result.canceled || file === undefined) return { imported: false }
    storeCubismCore(app.getPath('userData'), await readFile(file))
    return { imported: true }
  })
  ipcMain.handle(IPC_CHANNELS.getLocalServiceInfo, () => {
    const info = getSidecarInfo()
    if (!info) throw new Error('local service is not ready')
    return info
  })
}

export function registerSecretIpc(): void {
  ipcMain.handle(IPC_CHANNELS.secretStore, (event, raw: unknown) => {
    assertStudioSender(event.sender.id)
    const input = secretStoreSchema.parse(raw)
    return getSecretVault().put(input.label, input.value)
  })
  ipcMain.handle(IPC_CHANNELS.secretHas, (event, raw: unknown) => {
    assertStudioSender(event.sender.id)
    return getSecretVault().has(secretRefSchema.parse(raw).secretRef)
  })
  ipcMain.handle(IPC_CHANNELS.secretDelete, (event, raw: unknown) => {
    assertStudioSender(event.sender.id)
    getSecretVault().delete(secretRefSchema.parse(raw).secretRef)
    return { ok: true }
  })
}

export function registerPetHookIpc(): void {
  ipcMain.handle(IPC_CHANNELS.petHookStatus, async (event) => {
    assertStudioSender(event.sender.id)
    return refreshPetHookStatus()
  })
  ipcMain.handle(IPC_CHANNELS.petHookInstall, async (event, raw: unknown) => {
    assertStudioSender(event.sender.id)
    const source = externalTaskSourceSchema.parse(raw)
    return installPetHook(source)
  })
  ipcMain.handle(IPC_CHANNELS.petHookUninstall, async (event, raw: unknown) => {
    assertStudioSender(event.sender.id)
    const source = externalTaskSourceSchema.parse(raw)
    return uninstallPetHook(source)
  })
}
