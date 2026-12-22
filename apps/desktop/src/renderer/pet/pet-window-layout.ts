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

/** 头顶浮层与模型头顶之间的基础间距。 */
export const PET_OVERLAY_HEAD_GAP = 12

/** 头顶浮层之间的垂直间距。 */
export const PET_OVERLAY_GAP = 8

/** 悬停入口按钮行高度，与样式中的按钮高度一致。 */
export const PET_HOVER_MENU_HEIGHT = 32

/** 完成提醒气泡高度，与样式中的固定高度一致。 */
export const PET_COMPLETE_BUBBLE_HEIGHT = 53

/** 竖向翻转后悬停入口相对顶部浮层区起点的偏移。 */
export const PET_OVERLAY_MENU_OFFSET = 44

export interface PetOverlayStackInput {
  barVisible: boolean
  bubbleVisible: boolean
  menuVisible: boolean
}

export interface PetOverlayOffsets {
  /** 正常朝向下距模型头顶的距离；元素按底边对齐。 */
  barBottom: number | null
  bubbleBottom: number | null
  /** 竖向翻转后距顶部浮层区起点的距离；元素按顶边对齐。 */
  barTop: number | null
  bubbleTop: number | null
}

/** 头顶浮层从模型头顶向外依次叠放：悬停入口、完成提醒、任务状态条。 */
export function petOverlayOffsets(input: PetOverlayStackInput): PetOverlayOffsets {
  let above = PET_OVERLAY_HEAD_GAP
  if (input.menuVisible) above += PET_HOVER_MENU_HEIGHT + PET_OVERLAY_GAP
  const bubbleBottom = input.bubbleVisible ? above : null
  if (input.bubbleVisible) above += PET_COMPLETE_BUBBLE_HEIGHT + PET_OVERLAY_GAP
  const barBottom = input.barVisible ? above : null

  let below = PET_OVERLAY_HEAD_GAP
  if (input.menuVisible) {
    below = Math.max(below, PET_OVERLAY_MENU_OFFSET + PET_HOVER_MENU_HEIGHT + PET_OVERLAY_GAP)
  }
  const bubbleTop = input.bubbleVisible ? below : null
  if (input.bubbleVisible) below += PET_COMPLETE_BUBBLE_HEIGHT + PET_OVERLAY_GAP
  const barTop = input.barVisible ? below : null
  return { barBottom, bubbleBottom, barTop, bubbleTop }
}
