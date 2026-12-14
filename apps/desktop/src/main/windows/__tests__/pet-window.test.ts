import { describe, expect, it, vi } from 'vitest'
import type { PetWindowConfig } from '@agent2live/contracts'
import { PetWindowController, type PetWindowRuntime } from '../pet-window'

const primaryWorkArea = { x: 0, y: 0, width: 1440, height: 900 }

const config: PetWindowConfig = {
  x: 100,
  y: 200,
  displayId: 1,
  scale: 1,
  clickThrough: false
}

function fakeWindow() {
  let bounds = { x: 0, y: 0, width: 1, height: 1 }
  return {
    webContents: {
      id: 42,
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      send: vi.fn(),
      getURL: vi.fn(() => 'file:///pet/index.html')
    },
    on: vi.fn(),
    once: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    setBounds: vi.fn((next: typeof bounds) => {
      bounds = { ...next }
    }),
    getBounds: vi.fn(() => bounds),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isAlwaysOnTop: vi.fn(() => true),
    isFocused: vi.fn(() => false),
    focus: vi.fn(),
    destroy: vi.fn()
  }
}

function fakeRuntime() {
  const window = fakeWindow()
  const runtime: PetWindowRuntime = {
    createWindow: vi.fn(() => window),
    loadPage: vi.fn(),
    getPrimaryDisplay: vi.fn(() => ({ id: 1, workArea: primaryWorkArea })),
    getAllDisplays: vi.fn(() => [{ id: 1, workArea: primaryWorkArea }]),
    getDisplayMatching: vi.fn(() => ({ id: 1, workArea: primaryWorkArea }))
  }
  return { runtime, window }
}

describe('PetWindowController', () => {
  it('rejects pet window commands with non-finite or out-of-range numbers', () => {
    const { runtime } = fakeRuntime()
    const controller = new PetWindowController(runtime)

    expect(() => controller.moveBy(Number.NaN, 2)).toThrow('REQUEST_INVALID')
    expect(() => controller.setBounds({ width: 0, height: 20, config })).toThrow('REQUEST_INVALID')
    expect(() => controller.moveBy(1_000_001, 0)).toThrow('REQUEST_INVALID')
  })

  it('creates one hidden transparent pet window and loads only the launch id', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)

    controller.open({ launchId: 'plt_01J00000000000000000000000' })

    expect(runtime.createWindow).toHaveBeenCalledTimes(1)
    expect(vi.mocked(runtime.createWindow).mock.calls[0]?.[0]).toMatchObject({
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      hasShadow: false,
      skipTaskbar: true
    })
    expect(runtime.loadPage).toHaveBeenCalledWith(window, '?launchId=plt_01J00000000000000000000000')
    expect(window.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true })
    expect(window.showInactive).not.toHaveBeenCalled()
  })
})

describe('PetWindowController state', () => {
  it('applies base bounds on the configured display and shows the window', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()

    const state = controller.setBounds({ width: 320, height: 480, config })

    expect(window.setBounds).toHaveBeenCalledWith({
      x: 100,
      y: 200,
      width: 320,
      height: 480
    })
    expect(window.showInactive).toHaveBeenCalledTimes(1)
    expect(state).toMatchObject({
      visible: true,
      clickThrough: true,
      bounds: { x: 100, y: 200, width: 320, height: 480 }
    })
  })

  it('does not apply persisted scale twice to already-scaled model bounds', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()

    controller.setBounds({
      width: 480,
      height: 720,
      config: { ...config, scale: 1.5 }
    })

    expect(window.setBounds).toHaveBeenCalledWith({
      x: 100,
      y: 180,
      width: 480,
      height: 720
    })
  })

  it('falls back to the primary display when a saved display disappeared', () => {
    const { runtime, window } = fakeRuntime()
    runtime.getAllDisplays = vi.fn(() => [])
    const controller = new PetWindowController(runtime)
    controller.open()

    controller.setBounds({
      width: 320,
      height: 480,
      config: { ...config, displayId: 999 }
    })

    expect(window.setBounds).toHaveBeenCalledWith({
      x: 100,
      y: 200,
      width: 320,
      height: 480
    })
  })
})

describe('PetWindowController interaction', () => {
  it('treats window setting sync as a no-op when no pet window exists', () => {
    const { runtime } = fakeRuntime()
    const controller = new PetWindowController(runtime)

    expect(controller.syncWindow({ ...config, scale: 1.5 })).toMatchObject({
      visible: false,
      clickThrough: true
    })
  })

  it('moves by a bounded delta and reports the resulting bounds', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()
    controller.setBounds({ width: 320, height: 480, config })

    const state = controller.moveBy(40, -30)

    expect(window.setBounds).toHaveBeenLastCalledWith({
      x: 140,
      y: 170,
      width: 320,
      height: 480
    })
    expect(state.bounds).toEqual({ x: 140, y: 170, width: 320, height: 480 })
  })

  it('switches click-through and forwards launch changes to an existing window', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()
    controller.setBounds({ width: 320, height: 480, config })

    expect(controller.setInteractive(true).clickThrough).toBe(false)
    expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    expect(controller.setInteractive(false).clickThrough).toBe(true)
    expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    controller.open({ launchId: 'plt_01J00000000000000000000000' })
    expect(runtime.createWindow).toHaveBeenCalledTimes(1)
    expect(window.webContents.send).toHaveBeenCalledWith(
      'window:pet-launch-changed',
      'plt_01J00000000000000000000000'
    )
  })
})

describe('PetWindowController panel geometry', () => {
  it('expands above the model and collapses back to the model bounds', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()
    controller.setBounds({ width: 320, height: 480, config })

    const expanded = controller.setBounds({
      width: 320,
      height: 480,
      config,
      panel: { width: 450, height: 636, side: 'above' }
    })

    expect(expanded.bounds).toEqual({ x: 0, y: 44, width: 450, height: 636 })
    expect(expanded.baseOffset).toEqual({ x: 100, y: 156 })
    expect(window.setBounds).toHaveBeenLastCalledWith(expanded.bounds)

    const collapsed = controller.setBounds({ width: 320, height: 480, config, panel: null })
    expect(collapsed.bounds).toEqual({ x: 100, y: 200, width: 320, height: 480 })
    expect(collapsed.baseOffset).toEqual({ x: 0, y: 0 })
  })

  it('rejects non-positive or oversized panel requests', () => {
    const { runtime } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()

    expect(() =>
      controller.setBounds({
        width: 320,
        height: 480,
        config,
        panel: { width: 0, height: 636, side: 'above' }
      })
    ).toThrow('REQUEST_INVALID')
    expect(() =>
      controller.setBounds({
        width: 320,
        height: 480,
        config,
        panel: { width: 450, height: 4097, side: 'above' }
      })
    ).toThrow('REQUEST_INVALID')
  })
})
