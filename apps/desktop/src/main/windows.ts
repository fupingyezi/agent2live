import { BrowserWindow } from 'electron'
import { join } from 'node:path'

const preload = join(__dirname, '../preload/index.js')

let studio: BrowserWindow | null = null

function loadStudioRenderer(win: BrowserWindow): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) void win.loadURL(`${devUrl}/studio/index.html`)
  else void win.loadFile(join(__dirname, '../renderer/studio/index.html'))
}

export function createStudioWindow(): BrowserWindow {
  if (studio && !studio.isDestroyed()) return studio
  studio = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 620,
    show: false,
    title: 'agent2live Studio',
    backgroundColor: '#F8FAF9',
    webPreferences: {
      preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  studio.once('ready-to-show', () => studio?.show())
  studio.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  studio.webContents.on('will-navigate', (event, url) => {
    if (url !== studio?.webContents.getURL()) event.preventDefault()
  })
  loadStudioRenderer(studio)
  return studio
}

export function getStudioWindow(): BrowserWindow | null {
  return studio
}

export function showStudioWindow(): void {
  const window = createStudioWindow()
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}
