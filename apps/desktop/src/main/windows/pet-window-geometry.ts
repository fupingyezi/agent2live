import type { PetWindowConfig } from '@agent2live/contracts'
import { PET_WINDOW_TOP_RESERVE, type PetPanelRequest, type PetWindowFlip } from '@desktop/shared'

export type { PetPanelRequest, PetWindowFlip } from '@desktop/shared'

export interface PetWindowPoint {
  x: number
  y: number
}

export interface PetWindowSize {
  width: number
  height: number
}

export interface PetWindowRect extends PetWindowPoint, PetWindowSize {}

export const PET_WINDOW_EDGE_MARGIN = 20

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function roundedSize(size: PetWindowSize, workArea: PetWindowRect): PetWindowSize {
  return {
    width: clamp(Math.round(size.width), 1, workArea.width),
    height: clamp(Math.round(size.height), 1, workArea.height)
  }
}

function clampPosition(
  position: PetWindowPoint,
  size: PetWindowSize,
  workArea: PetWindowRect
): PetWindowPoint {
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - size.width)
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - size.height)
  return {
    x: clamp(Math.round(position.x), workArea.x, maxX),
    y: clamp(Math.round(position.y), workArea.y, maxY)
  }
}

function intersects(rect: PetWindowRect, workArea: PetWindowRect): boolean {
  return (
    rect.x < workArea.x + workArea.width &&
    rect.x + rect.width > workArea.x &&
    rect.y < workArea.y + workArea.height &&
    rect.y + rect.height > workArea.y
  )
}

function clampRect(rect: PetWindowRect, workArea: PetWindowRect): PetWindowRect {
  const size = roundedSize(rect, workArea)
  const position = clampPosition(rect, size, workArea)
  return { ...position, ...size }
}

/** 恢复可见位置；显示器消失时回退到当前工作区右下角。 */
export function initialPetBounds(
  config: PetWindowConfig,
  workArea: PetWindowRect,
  baseSize: PetWindowSize
): PetWindowRect {
  const size = roundedSize(
    {
      width: baseSize.width * config.scale,
      height: baseSize.height * config.scale
    },
    workArea
  )
  const initialized = !(config.displayId < 0 && config.x === 0 && config.y === 0)
  const saved = { x: config.x, y: config.y, ...size }
  if (initialized && intersects(saved, workArea)) return clampRect(saved, workArea)

  return clampRect(
    {
      x: workArea.x + workArea.width - size.width - PET_WINDOW_EDGE_MARGIN,
      y: workArea.y + workArea.height - size.height - PET_WINDOW_EDGE_MARGIN,
      ...size
    },
    workArea
  )
}

/** 模型重新测量时保持窗口右下角不动：宠物贴右下，面板区固定向左扩展。 */
export function resizeToModelBounds(
  current: PetWindowRect,
  baseSize: PetWindowSize,
  workArea: PetWindowRect
): PetWindowRect {
  const size = roundedSize(baseSize, workArea)
  return clampRect(
    {
      x: current.x + current.width - size.width,
      y: current.y + current.height - size.height,
      ...size
    },
    workArea
  )
}

/**
 * 由基准宠物区计算窗口边界：横向翻转把侧栏放到右侧，竖向翻转把顶部浮层放到下方。
 * 基准区位置保持不动，以保证画布屏幕坐标在翻转前后一致；只按工作区裁掉扩展侧的尺寸。
 */
export function layoutPetWindow(
  base: PetWindowRect,
  panel: PetPanelRequest | null,
  flipped: PetWindowFlip,
  workArea: PetWindowRect
): PetWindowRect {
  const sideWidth = panel === null ? 0 : Math.max(0, Math.round(panel.width))
  const requestedHeight = panel === null ? base.height : Math.max(base.height, Math.round(panel.height))

  let x: number
  let width: number
  if (flipped.horizontal) {
    x = base.x
    const available = workArea.x + workArea.width - x
    width = Math.min(base.width + sideWidth, Math.max(base.width, available))
  } else {
    x = Math.max(workArea.x, base.x - sideWidth)
    width = Math.max(base.width, base.x + base.width - x)
  }

  let y: number
  let height: number
  if (flipped.vertical) {
    y = base.y
    const available = workArea.y + workArea.height - y
    height = Math.min(requestedHeight, Math.max(base.height - PET_WINDOW_TOP_RESERVE, available))
  } else {
    const bottom = base.y + base.height
    height = Math.min(requestedHeight, Math.max(base.height, bottom - workArea.y))
    y = bottom - height
  }

  return { x, y, width, height }
}

/** 由基准位置能同时容纳顶部浮层与侧栏的翻转状态；左或上空间不足时对应轴翻转。 */
export function resolveFlip(
  base: PetWindowRect,
  panel: PetPanelRequest | null,
  workArea: PetWindowRect
): PetWindowFlip {
  const clamped = clampRect(base, workArea)
  const sideWidth = panel === null ? 0 : Math.max(0, Math.round(panel.width))
  const requestedHeight = panel === null ? clamped.height : Math.max(clamped.height, Math.round(panel.height))
  const extraAbove = requestedHeight - clamped.height
  return {
    horizontal: sideWidth > 0 && clamped.x - sideWidth < workArea.x,
    vertical: clamped.y - extraAbove < workArea.y
  }
}

/** 收起时回到模型基准边界，而不是从已展开窗口逐项反推。 */
export function collapseToBase(
  _current: PetWindowRect,
  base: PetWindowRect,
  workArea: PetWindowRect
): PetWindowRect {
  return clampRect(base, workArea)
}

/** 拖拽按增量更新并夹在当前显示器工作区内。 */
export function moveWithinWorkArea(
  position: PetWindowPoint,
  size: PetWindowSize,
  delta: PetWindowPoint,
  workArea: PetWindowRect
): PetWindowPoint {
  return clampPosition(
    {
      x: position.x + delta.x,
      y: position.y + delta.y
    },
    roundedSize(size, workArea),
    workArea
  )
}

/** 翻转恢复的滞回距离：离开边界超过该距离才翻回，避免阈值附近抖动。 */
export const PET_FLIP_HYSTERESIS = 24

export interface PetMoveResult {
  bounds: PetWindowRect
  base: PetWindowRect
  flipped: PetWindowFlip
}

/** 根据正常态窗口相对工作区的越界情况决定翻转；已翻转时越过滞回距离才恢复。 */
export function adjustFlip(
  flipped: PetWindowFlip,
  normalWindowTop: number,
  normalWindowLeft: number,
  sideWidth: number,
  workArea: PetWindowRect
): PetWindowFlip {
  const next = { ...flipped }
  if (!flipped.vertical && normalWindowTop < workArea.y) next.vertical = true
  if (flipped.vertical && normalWindowTop - workArea.y >= PET_FLIP_HYSTERESIS) next.vertical = false
  if (sideWidth <= 0) {
    next.horizontal = false
  } else {
    if (!flipped.horizontal && normalWindowLeft < workArea.x) next.horizontal = true
    if (flipped.horizontal && normalWindowLeft - workArea.x >= PET_FLIP_HYSTERESIS) {
      next.horizontal = false
    }
  }
  return next
}

function resizeFlippedBase(
  current: PetWindowRect,
  baseSize: PetWindowSize,
  workArea: PetWindowRect
): PetWindowRect {
  const size = roundedSize(baseSize, workArea)
  const canvasHeight = Math.max(1, size.height - PET_WINDOW_TOP_RESERVE)
  const x = clamp(
    Math.round(current.x + current.width - size.width),
    workArea.x,
    Math.max(workArea.x, workArea.x + workArea.width - size.width)
  )
  const canvasTop = clamp(
    Math.round(current.y),
    workArea.y,
    Math.max(workArea.y, workArea.y + workArea.height - canvasHeight)
  )
  return { x, y: canvasTop, width: size.width, height: size.height }
}

export interface PetResizeResult {
  base: PetWindowRect
  flipped: PetWindowFlip
}

/** 尺寸变化时保持画布锚点并重算翻转：正常态保住底边，竖向翻转保住顶边。 */
export function resizePetWindow(
  current: PetWindowRect,
  flipped: PetWindowFlip,
  baseSize: PetWindowSize,
  panel: PetPanelRequest | null,
  workArea: PetWindowRect
): PetResizeResult {
  const base = flipped.vertical
    ? resizeFlippedBase(current, baseSize, workArea)
    : resizeToModelBounds(current, baseSize, workArea)
  const canvasTop = base.y + (flipped.vertical ? 0 : PET_WINDOW_TOP_RESERVE)
  const sideWidth = panel === null ? 0 : Math.max(0, Math.round(panel.width))
  const requestedHeight = panel === null ? base.height : Math.max(base.height, Math.round(panel.height))
  const nextFlipped = adjustFlip(
    flipped,
    canvasTop - PET_WINDOW_TOP_RESERVE - (requestedHeight - base.height),
    base.x - sideWidth,
    sideWidth,
    workArea
  )
  if (nextFlipped.vertical === flipped.vertical) return { base, flipped: nextFlipped }
  return {
    base: { ...base, y: canvasTop - (nextFlipped.vertical ? 0 : PET_WINDOW_TOP_RESERVE) },
    flipped: nextFlipped
  }
}

/**
 * 拖拽按画布矩形夹取，并在顶边或左侧空间不足时翻转对应轴。
 *
 * 基准区 base 含顶部浮层与画布两段，画布高度 = base.height - 顶部预留。
 * 正常态画布贴 base 底、顶边窗口随顶部浮层；竖向翻转后画布贴 base 顶、浮层翻到下方。
 * 横向翻转把侧栏从 base 左侧换到右侧，使画布贴工作区左沿时侧栏仍在屏幕内。
 * 翻转只改变窗口与 base 的拼接方式，画布屏幕位置保持不变。
 */
export function movePetWindow(
  base: PetWindowRect,
  panel: PetPanelRequest | null,
  flipped: PetWindowFlip,
  delta: PetWindowPoint,
  workArea: PetWindowRect
): PetMoveResult {
  const canvasHeight = Math.max(1, base.height - PET_WINDOW_TOP_RESERVE)
  const canvasTop = base.y + (flipped.vertical ? 0 : PET_WINDOW_TOP_RESERVE)
  const nextCanvasTop = clamp(
    Math.round(canvasTop + delta.y),
    workArea.y,
    Math.max(workArea.y, workArea.y + workArea.height - canvasHeight)
  )
  const nextBaseLeft = clamp(
    Math.round(base.x + delta.x),
    workArea.x,
    Math.max(workArea.x, workArea.x + workArea.width - base.width)
  )

  const sideWidth = panel === null ? 0 : Math.max(0, Math.round(panel.width))
  const requestedHeight = panel === null ? base.height : Math.max(base.height, Math.round(panel.height))
  const normalWindowTop = nextCanvasTop - PET_WINDOW_TOP_RESERVE - (requestedHeight - base.height)
  const normalWindowLeft = nextBaseLeft - sideWidth
  const nextFlipped = adjustFlip(flipped, normalWindowTop, normalWindowLeft, sideWidth, workArea)
  const nextBase: PetWindowRect = {
    x: nextBaseLeft,
    y: nextCanvasTop - (nextFlipped.vertical ? 0 : PET_WINDOW_TOP_RESERVE),
    width: base.width,
    height: base.height
  }
  return {
    bounds: layoutPetWindow(nextBase, panel, nextFlipped, workArea),
    base: nextBase,
    flipped: nextFlipped
  }
}
