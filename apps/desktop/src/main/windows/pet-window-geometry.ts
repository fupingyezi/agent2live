import type { PetWindowConfig } from '@agent2live/contracts'
import type { PetPanelRequest } from '@desktop/shared'

export type { PetPanelRequest } from '@desktop/shared'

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

/** 模型重新测量时保持底部中点不动，避免人物在缩放后跳动。 */
export function resizeToModelBounds(
  current: PetWindowRect,
  baseSize: PetWindowSize,
  workArea: PetWindowRect
): PetWindowRect {
  const size = roundedSize(baseSize, workArea)
  return clampRect(
    {
      x: current.x + current.width / 2 - size.width / 2,
      y: current.y + current.height - size.height,
      ...size
    },
    workArea
  )
}

/**
 * 面板只扩大窗口左、右或上方；底边和侧边锚点保持稳定，超出工作区时裁掉窗口扩展。
 */
export function expandForPanel(
  _current: PetWindowRect,
  base: PetWindowRect,
  panel: PetPanelRequest,
  workArea: PetWindowRect
): PetWindowRect {
  const bottom = base.y + base.height
  const requestedHeight = Math.max(base.height, Math.round(panel.height))
  const top = Math.max(workArea.y, bottom - requestedHeight)
  const height = Math.max(1, bottom - top)

  if (panel.side === 'right') {
    const available = Math.max(0, workArea.x + workArea.width - base.x)
    const requested = base.width + Math.round(panel.width)
    return {
      x: base.x,
      y: top,
      width: Math.min(Math.max(base.width, requested), Math.max(base.width, available)),
      height
    }
  }

  const requestedWidth = Math.max(base.width, Math.round(panel.width))
  const width = Math.min(requestedWidth, workArea.width)
  const x =
    panel.side === 'left'
      ? Math.max(workArea.x, base.x - Math.round(panel.width))
      : Math.max(workArea.x, base.x + base.width - width)

  return {
    x,
    y: top,
    width: panel.side === 'left' ? Math.max(base.width, base.x + base.width - x) : width,
    height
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
