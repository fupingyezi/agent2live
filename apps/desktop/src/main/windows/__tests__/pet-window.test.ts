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

describe('PetWindowController flip layout', () => {
  it('reports the unflipped layout before the window receives bounds', () => {
    const { runtime } = fakeRuntime()
    const controller = new PetWindowController(runtime)

    expect(controller.getState().flipped).toEqual({ horizontal: false, vertical: false })
    controller.open()
    expect(controller.getState().flipped).toEqual({ horizontal: false, vertical: false })
  })

  it('restores a saved window position with the unflipped layout', () => {
    const { runtime } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()

    const state = controller.setBounds({
      width: 320,
      height: 480,
      config: { ...config, displayId: 1, x: 200, y: 300 }
    })

    expect(state.flipped).toEqual({ horizontal: false, vertical: false })
    expect(state.bounds).toEqual({ x: 200, y: 300, width: 320, height: 480 })
  })

  it('resets the flip layout when a restored window moves to another display', () => {
    const { runtime } = fakeRuntime()
    const secondary = { id: 2, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } }
    runtime.getAllDisplays = vi.fn(() => [{ id: 1, workArea: primaryWorkArea }, secondary])
    const controller = new PetWindowController(runtime)
    controller.open()
    controller.setBounds({ width: 320, height: 480, config: { ...config, x: 900, y: 200 } })
    controller.moveBy(0, -1000)
    expect(controller.getState().flipped.vertical).toBe(true)

    const state = controller.setBounds({
      width: 320,
      height: 480,
      config: { ...config, displayId: 2, x: 1700, y: 400 }
    })

    expect(state.displayId).toBe(2)
    expect(state.bounds).toEqual({ x: 1700, y: 400, width: 320, height: 480 })
    expect(state.flipped).toEqual({ horizontal: false, vertical: false })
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
      bounds: { x: 100, y: 200, width: 320, height: 480 },
      flipped: { horizontal: false, vertical: false }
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

  it('flips vertically when dragged to the top so the model can reach the edge', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()
    controller.setBounds({ width: 320, height: 480, config })

    const state = controller.moveBy(0, -1000)

    // 翻转后窗口顶贴工作区顶（y=0），立绘贴窗口顶，baseOffset 归零。
    expect(state.flipped).toEqual({ horizontal: false, vertical: true })
    expect(state.bounds.y).toBe(0)
    expect(state.baseOffset.y).toBe(0)
    expect(window.setBounds).toHaveBeenLastCalledWith({
      x: 100,
      y: 0,
      width: 320,
      height: 480
    })
  })

  it('flips back vertically after the model is dragged far from the top', () => {
    const { runtime } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()
    controller.setBounds({ width: 320, height: 480, config })
    controller.moveBy(0, -1000)

    const state = controller.moveBy(0, 400)

    // 下拖超过预留高度加滞回后翻回正常态，立绘重新贴宠物区底部。
    expect(state.flipped.vertical).toBe(false)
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

describe('PetWindowController panel layout', () => {
  it('expands to the side panel zone and collapses back to the model bounds', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()
    controller.setBounds({ width: 320, height: 480, config })

    const expanded = controller.setBounds({
      width: 320,
      height: 480,
      config,
      panel: { width: 450, height: 636 }
    })

    expect(expanded.flipped).toEqual({ horizontal: true, vertical: false })
    expect(expanded.bounds).toEqual({ x: 0, y: 44, width: 870, height: 636 })
    expect(expanded.baseOffset).toEqual({ x: 100, y: 156 })
    expect(window.setBounds).toHaveBeenLastCalledWith(expanded.bounds)

    const collapsed = controller.setBounds({ width: 320, height: 480, config, panel: null })
    expect(collapsed.flipped).toEqual({ horizontal: false, vertical: false })
    expect(collapsed.bounds).toEqual({ x: 100, y: 200, width: 320, height: 480 })
    expect(collapsed.baseOffset).toEqual({ x: 0, y: 0 })
  })

  it('keeps the side panel on the left when there is room and flips it right near the edge', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    const placed = { ...config, x: 900, y: 200 }
    controller.open()
    controller.setBounds({ width: 320, height: 480, config: placed })
    controller.setBounds({ width: 320, height: 480, config: placed, panel: { width: 450, height: 636 } })

    expect(window.getBounds()).toEqual({ x: 450, y: 44, width: 770, height: 636 })

    const state = controller.moveBy(-900, 0)

    expect(state.flipped).toEqual({ horizontal: true, vertical: false })
    expect(state.bounds).toEqual({ x: 0, y: 44, width: 770, height: 636 })
    expect(state.baseOffset.x).toBe(0)
  })

  it('drags by the model bounds so an expanded panel does not block the model from reaching the edge', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    const placed = { ...config, x: 900, y: 200 }
    controller.open()
    controller.setBounds({ width: 320, height: 480, config: placed })
    controller.setBounds({ width: 320, height: 480, config: placed, panel: { width: 450, height: 636 } })

    // 侧栏展开在左后窗口顶边在 y=44，模型区在 y=200（偏移 156）。
    expect(window.getBounds()).toEqual({ x: 450, y: 44, width: 770, height: 636 })

    const state = controller.moveBy(0, -1000)

    // 模型贴到工作区顶部 y=0；竖向翻转把顶部浮层翻到下方，窗口保持顶边不动向下扩展。
    expect(state.flipped).toEqual({ horizontal: false, vertical: true })
    expect(state.bounds.y).toBe(0)
    expect(state.bounds.height).toBe(480)
    expect(state.baseOffset).toEqual({ x: 450, y: 0 })
    // 选屏依据模型矩形，而非含预留区的窗口矩形。
    expect(runtime.getDisplayMatching).toHaveBeenLastCalledWith({ x: 900, y: 200, width: 320, height: 480 })
  })
})

describe('PetWindowController bounds reapply', () => {
  it('keeps the vertical flip and canvas position when the same bounds are re-applied', () => {
    const { runtime, window } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    const placed = { ...config, x: 900, y: 200 }
    const panel = { width: 450, height: 636 }
    controller.open()
    controller.setBounds({ width: 320, height: 480, config: placed, panel })
    controller.moveBy(0, -101)
    const flipped = controller.getState()
    expect(flipped.flipped).toEqual({ horizontal: false, vertical: true })
    expect(flipped.bounds.y).toBe(0)
    expect(flipped.bounds.height).toBe(899)

    const reapplied = controller.setBounds({ width: 320, height: 480, config: placed, panel })

    expect(reapplied.flipped).toEqual({ horizontal: false, vertical: true })
    expect(reapplied.bounds).toEqual(flipped.bounds)
    expect(reapplied.baseOffset).toEqual(flipped.baseOffset)
    expect(window.getBounds()).toEqual(flipped.bounds)
  })
})

describe('PetWindowController panel validation', () => {
  it('rejects non-positive or oversized panel requests', () => {
    const { runtime } = fakeRuntime()
    const controller = new PetWindowController(runtime)
    controller.open()

    expect(() =>
      controller.setBounds({
        width: 320,
        height: 480,
        config,
        panel: { width: 0, height: 636 }
      })
    ).toThrow('REQUEST_INVALID')
    expect(() =>
      controller.setBounds({
        width: 320,
        height: 480,
        config,
        panel: { width: 450, height: 4097 }
      })
    ).toThrow('REQUEST_INVALID')
  })
})
