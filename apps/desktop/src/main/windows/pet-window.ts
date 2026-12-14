import { BrowserWindow, screen, type BrowserWindowConstructorOptions, type Rectangle } from 'electron'
import { join } from 'node:path'
import { petWindowConfigSchema, type PetWindowConfig } from '@agent2live/contracts'
import {
  IPC_CHANNELS,
  type OpenPetOptions,
  type PetPanelRequest,
  type PetWindowBoundsInput,
  type PetWindowState
} from '@desktop/shared'
import {
  collapseToBase,
  expandForPanel,
  initialPetBounds,
  moveWithinWorkArea,
  resizeToModelBounds,
  type PetWindowRect
} from './pet-window-geometry'

const preload = join(__dirname, '../preload/index.js')
const BOOTSTRAP_BOUNDS: PetWindowRect = { x: 0, y: 0, width: 1, height: 1 }
const MAX_WINDOW_COORDINATE = 1_000_000
const MAX_PANEL_SIZE = 4096
const PET_TRANSPARENT = true

export interface PetWindowDisplay {
  id: number
  workArea: PetWindowRect
}

export interface PetBrowserWindow {
  webContents: {
    id: number
    setWindowOpenHandler(handler: () => { action: 'deny' }): void
    on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): void
    send(channel: string, ...args: unknown[]): void
    getURL(): string
  }
  on(event: 'closed', listener: () => void): void
  once(event: 'ready-to-show', listener: () => void): void
  showInactive(): void
  hide(): void
  setBounds(bounds: PetWindowRect): void
  getBounds(): PetWindowRect
  setAlwaysOnTop(flag: boolean, level: 'floating'): void
  setVisibleOnAllWorkspaces(visible: boolean, options: { visibleOnFullScreen: boolean }): void
  setIgnoreMouseEvents(ignore: boolean, options: { forward: true }): void
  isDestroyed(): boolean
  isVisible(): boolean
  isAlwaysOnTop(): boolean
  isFocused(): boolean
  focus(): void
  destroy(): void
}

export interface PetWindowRuntime {
  createWindow(options: BrowserWindowConstructorOptions): PetBrowserWindow
  loadPage(window: PetBrowserWindow, query: string): void
  getPrimaryDisplay(): PetWindowDisplay
  getAllDisplays(): readonly PetWindowDisplay[]
  getDisplayMatching(bounds: Rectangle): PetWindowDisplay
}

function queryForLaunch(options: OpenPetOptions | undefined): string {
  const params = new URLSearchParams()
  if (options?.launchId !== undefined) params.set('launchId', options.launchId)
  // Legacy runtime E2E owns an explicit model injection; production never reads a model path from env.
  const e2eModelUrl = process.env.AGENT2LIVE_MODEL_URL
  if (process.env.AGENT2LIVE_E2E === '1' && e2eModelUrl !== undefined) {
    params.set('model', e2eModelUrl)
  }
  const query = params.toString()
  return query.length === 0 ? '' : `?${query}`
}

function loadRenderer(window: PetBrowserWindow, query: string): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const target = window as BrowserWindow
  if (devUrl) void target.loadURL(`${devUrl}/pet/index.html${query}`)
  else {
    const queryValues = Object.fromEntries(new URLSearchParams(query))
    void target.loadFile(join(__dirname, '../renderer/pet/index.html'), {
      ...(Object.keys(queryValues).length === 0 ? {} : { query: queryValues })
    })
  }
}

function defaultRuntime(): PetWindowRuntime {
  return {
    createWindow: (options) => new BrowserWindow(options),
    loadPage: loadRenderer,
    getPrimaryDisplay: () => screen.getPrimaryDisplay(),
    getAllDisplays: () => screen.getAllDisplays(),
    getDisplayMatching: (bounds) => screen.getDisplayMatching(bounds)
  }
}

function invalidRequest(): Error {
  return new Error('REQUEST_INVALID')
}

function assertDelta(value: number): void {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_WINDOW_COORDINATE) throw invalidRequest()
}

function parsePanel(value: PetPanelRequest | null | undefined): PetPanelRequest | null | undefined {
  if (value === null || value === undefined) return value
  if (
    typeof value !== 'object' ||
    !Number.isFinite(value.width) ||
    !Number.isFinite(value.height) ||
    value.width <= 0 ||
    value.height <= 0 ||
    value.width > MAX_PANEL_SIZE ||
    value.height > MAX_PANEL_SIZE ||
    (value.side !== 'left' && value.side !== 'right' && value.side !== 'above')
  ) {
    throw invalidRequest()
  }
  return { width: value.width, height: value.height, side: value.side }
}

function displayBounds(display: PetWindowDisplay): PetWindowRect {
  return {
    x: display.workArea.x,
    y: display.workArea.y,
    width: display.workArea.width,
    height: display.workArea.height
  }
}

function zeroBounds(): PetWindowRect {
  return { x: 0, y: 0, width: 0, height: 0 }
}

export class PetWindowController {
  private window: PetBrowserWindow | null = null
  private clickThrough = true
  private initialized = false
  private displayId: number | null = null
  private base: PetWindowRect | null = null
  private panel: PetPanelRequest | null = null

  constructor(private readonly runtime: PetWindowRuntime = defaultRuntime()) {}

  getWindow(): PetBrowserWindow | null {
    return this.window !== null && !this.window.isDestroyed() ? this.window : null
  }

  open(options?: OpenPetOptions): PetWindowState {
    const existing = this.getWindow()
    if (existing !== null) {
      if (options?.launchId !== undefined) {
        existing.webContents.send(IPC_CHANNELS.petLaunchChanged, options.launchId)
      }
      return this.getState()
    }

    const window = this.runtime.createWindow({
      ...BOOTSTRAP_BOUNDS,
      show: false,
      frame: false,
      transparent: PET_TRANSPARENT,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      hasShadow: false,
      resizable: false,
      fullscreenable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      title: 'agent2live Pet',
      webPreferences: {
        preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    this.window = window
    this.clickThrough = true
    this.initialized = false
    this.displayId = null
    this.base = null
    this.panel = null
    window.setAlwaysOnTop(true, 'floating')
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    window.setIgnoreMouseEvents(true, { forward: true })
    if (process.env.AGENT2LIVE_E2E === '1') {
      window.once('ready-to-show', () => window.showInactive())
    }
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event, url) => {
      if (url !== window.webContents.getURL()) event.preventDefault()
    })
    window.on('closed', () => {
      if (this.window === window) {
        this.window = null
        this.clickThrough = true
        this.initialized = false
        this.displayId = null
        this.base = null
        this.panel = null
      }
    })
    this.runtime.loadPage(window, queryForLaunch(options))
    return this.getState()
  }

  setBounds(input: PetWindowBoundsInput): PetWindowState {
    if (typeof input !== 'object' || input === null) throw invalidRequest()
    if (
      !Number.isFinite(input.width) ||
      !Number.isFinite(input.height) ||
      input.width <= 0 ||
      input.height <= 0 ||
      input.width > MAX_WINDOW_COORDINATE ||
      input.height > MAX_WINDOW_COORDINATE
    ) {
      throw invalidRequest()
    }
    const parsed = petWindowConfigSchema.safeParse(input.config)
    if (!parsed.success) throw invalidRequest()
    const window = this.requireWindow()
    const config = parsed.data
    const display =
      this.runtime.getAllDisplays().find((candidate) => candidate.id === config.displayId) ??
      this.runtime.getPrimaryDisplay()
    const workArea = displayBounds(display)
    const baseSize = { width: input.width, height: input.height }
    const resetLayout = !this.initialized || this.displayId !== display.id
    const base = resetLayout
      ? initialPetBounds({ ...config, scale: 1 }, workArea, baseSize)
      : resizeToModelBounds(this.base ?? window.getBounds(), baseSize, workArea)
    const panel = parsePanel(input.panel)
    if (panel !== undefined) this.panel = panel
    const current = window.getBounds()
    const next =
      panel === null
        ? collapseToBase(current, base, workArea)
        : this.panel === null
          ? base
          : expandForPanel(current, base, this.panel, workArea)
    window.setBounds(next)
    this.base = base
    this.initialized = true
    this.displayId = display.id
    window.showInactive()
    return this.getState()
  }

  moveBy(dx: number, dy: number): PetWindowState {
    assertDelta(dx)
    assertDelta(dy)
    const window = this.requireWindow()
    const current = window.getBounds()
    const workArea = displayBounds(this.runtime.getDisplayMatching(current))
    const next = moveWithinWorkArea(
      { x: current.x, y: current.y },
      { width: current.width, height: current.height },
      { x: dx, y: dy },
      workArea
    )
    window.setBounds({ ...next, width: current.width, height: current.height })
    if (this.base !== null) {
      this.base = {
        ...this.base,
        x: this.base.x + next.x - current.x,
        y: this.base.y + next.y - current.y
      }
    }
    return this.getState()
  }

  setInteractive(enabled: boolean): PetWindowState {
    if (typeof enabled !== 'boolean') throw invalidRequest()
    const window = this.requireWindow()
    this.clickThrough = !enabled
    window.setIgnoreMouseEvents(!enabled, { forward: true })
    return this.getState()
  }

  syncWindow(config: PetWindowConfig): PetWindowState {
    const window = this.getWindow()
    if (window === null) return this.getState()
    this.clickThrough = config.clickThrough
    window.setIgnoreMouseEvents(config.clickThrough, { forward: true })
    window.webContents.send(IPC_CHANNELS.petWindowChanged, config)
    return this.getState()
  }

  getState(): PetWindowState {
    const window = this.getWindow()
    const bounds = window === null ? zeroBounds() : window.getBounds()
    const baseOffset =
      window === null || this.base === null
        ? { x: 0, y: 0 }
        : { x: this.base.x - bounds.x, y: this.base.y - bounds.y }
    return {
      visible: window !== null && window.isVisible(),
      clickThrough: window === null ? true : this.clickThrough,
      alwaysOnTop: window !== null && window.isAlwaysOnTop(),
      transparent: window !== null && PET_TRANSPARENT,
      focused: window !== null && window.isFocused(),
      displayId: this.displayId ?? -1,
      bounds,
      baseOffset
    }
  }

  destroy(): void {
    const window = this.getWindow()
    this.window = null
    this.base = null
    this.panel = null
    window?.destroy()
  }

  private requireWindow(): PetBrowserWindow {
    const window = this.getWindow()
    if (window === null) throw new Error('PET_WINDOW_NOT_READY')
    return window
  }
}

let controller: PetWindowController | null = null

export function getPetWindowController(): PetWindowController {
  controller ??= new PetWindowController()
  return controller
}
