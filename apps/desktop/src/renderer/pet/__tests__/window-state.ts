import type { PetWindowState } from '@desktop/shared'

/** 构造完整桌宠窗口状态；未指定翻转时使用正常初始未翻转布局。 */
export function petWindowState(overrides: Partial<PetWindowState> = {}): PetWindowState {
  return {
    visible: true,
    clickThrough: true,
    alwaysOnTop: true,
    transparent: true,
    focused: false,
    displayId: 1,
    bounds: { x: 100, y: 200, width: 320, height: 480 },
    baseOffset: { x: 0, y: 0 },
    flipped: { horizontal: false, vertical: false },
    ...overrides
  }
}
