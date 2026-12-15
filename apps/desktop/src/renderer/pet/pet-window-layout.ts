import type { PetWindowFlip, PetWindowOffset, PetWindowState } from '@desktop/shared'

/** 从窗口状态读取模型基准偏移；旧状态或异常值按未展开处理。 */
export function baseOffsetFromState(state: PetWindowState | null | undefined): PetWindowOffset {
  const offset = state?.baseOffset
  if (offset === undefined || !Number.isFinite(offset.x) || !Number.isFinite(offset.y)) {
    return { x: 0, y: 0 }
  }
  return { x: offset.x, y: offset.y }
}

/** 从窗口状态读取翻转布局；旧状态缺省按未翻转处理。 */
export function flippedFromState(state: PetWindowState | null | undefined): PetWindowFlip {
  const flipped = state?.flipped
  return {
    horizontal: flipped?.horizontal === true,
    vertical: flipped?.vertical === true
  }
}
