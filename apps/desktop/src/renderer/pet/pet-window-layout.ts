import type { Live2DMetrics } from '@agent2live/live2d-runtime'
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

/** 悬停入口顶边相对模型头顶锚点的偏移：按钮行高度与头顶间距之和。 */
export const PET_OVERLAY_MENU_OFFSET = PET_HOVER_MENU_HEIGHT + PET_OVERLAY_HEAD_GAP

/** 竖向翻转后模型底部在顶部浮层区坐标中的位置；浮层区起点为画布下沿，模型底部在其上方时为负值。 */
export function flippedModelBottom(metrics: Pick<Live2DMetrics, 'bottom' | 'viewport'>): number {
  return metrics.bottom - metrics.viewport.height
}

export interface PetOverlayStackInput {
  barVisible: boolean
  bubbleVisible: boolean
  menuVisible: boolean
}

export interface PetOverlayOffsets {
  /** 正常朝向下距模型头顶的距离；元素按底边对齐。 */
  barBottom: number | null
  bubbleBottom: number | null
  /** 竖向翻转后距模型底部的距离；元素按顶边对齐。 */
  barTop: number | null
  bubbleTop: number | null
}

/** 浮层按悬停入口、完成提醒、任务状态条的顺序从模型边缘向外叠放；竖向翻转后镜像到模型底部下方。 */
export function petOverlayOffsets(input: PetOverlayStackInput): PetOverlayOffsets {
  let offset = PET_OVERLAY_HEAD_GAP
  if (input.menuVisible) offset += PET_HOVER_MENU_HEIGHT + PET_OVERLAY_GAP
  const bubble = input.bubbleVisible ? offset : null
  if (input.bubbleVisible) offset += PET_COMPLETE_BUBBLE_HEIGHT + PET_OVERLAY_GAP
  const bar = input.barVisible ? offset : null
  return { barBottom: bar, bubbleBottom: bubble, barTop: bar, bubbleTop: bubble }
}
