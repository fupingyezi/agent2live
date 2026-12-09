export interface PixelPoint {
  x: number
  y: number
}

export interface DisplaySize {
  width: number
  height: number
}

export interface CropSelection {
  x: number
  y: number
  width: number
  height: number
}

export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

export const MIN_CROP_DISPLAY_SIZE = 8

const MIN_SOURCE_CROP_SIZE = 1

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function selectionFromPoints(start: PixelPoint, end: PixelPoint): CropSelection {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y)
  }
}

export function isCropSelectionUsable(selection: CropSelection): boolean {
  return selection.width >= MIN_CROP_DISPLAY_SIZE && selection.height >= MIN_CROP_DISPLAY_SIZE
}

export function toSourceCropRect(
  selection: CropSelection,
  display: DisplaySize,
  source: DisplaySize
): PixelRect | null {
  if (display.width <= 0 || display.height <= 0 || source.width <= 0 || source.height <= 0) return null
  const scaleX = source.width / display.width
  const scaleY = source.height / display.height
  const x = clamp(Math.round(selection.x * scaleX), 0, source.width - MIN_SOURCE_CROP_SIZE)
  const y = clamp(Math.round(selection.y * scaleY), 0, source.height - MIN_SOURCE_CROP_SIZE)
  return {
    x,
    y,
    width: clamp(Math.round(selection.width * scaleX), MIN_SOURCE_CROP_SIZE, source.width - x),
    height: clamp(Math.round(selection.height * scaleY), MIN_SOURCE_CROP_SIZE, source.height - y)
  }
}
