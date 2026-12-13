import type { PetRuntimeDto } from '@agent2live/contracts'
import {
  loadLive2DModel,
  resizeStage,
  type LoadedLive2D,
  type Live2DMetrics
} from '@agent2live/live2d-runtime'

const MEASUREMENT_VIEWPORT = 640

const SAFE_MARGIN = 4

export interface FittedModel {
  metrics: Live2DMetrics
  width: number
  height: number
}

export interface ModelCallbacks {
  onMetrics(metrics: Live2DMetrics): Promise<void>
  onReady(idleReady: boolean): Promise<void>
}

function fitModelToWindow(loaded: LoadedLive2D, scale: number): FittedModel {
  const metrics = loaded.metrics()
  const contentWidth = Math.max(1, Math.ceil(metrics.width * scale))
  const contentHeight = Math.max(1, Math.ceil(metrics.height * scale))
  const width = contentWidth + SAFE_MARGIN * 2
  const height = contentHeight + SAFE_MARGIN * 2

  loaded.model.scale.x = scale
  loaded.model.scale.y = scale

  const relativeLeft = (metrics.left - metrics.viewport.width / 2) * scale
  const relativeTop = (metrics.top - metrics.viewport.height) * scale
  const modelX = SAFE_MARGIN - relativeLeft
  const modelY = SAFE_MARGIN - relativeTop
  loaded.model.x = modelX
  loaded.model.y = modelY

  return {
    metrics: {
      left: SAFE_MARGIN,
      top: SAFE_MARGIN,
      right: SAFE_MARGIN + contentWidth,
      bottom: SAFE_MARGIN + contentHeight,
      width: contentWidth,
      height: contentHeight,
      headAnchor: {
        x: modelX + (metrics.headAnchor.x - metrics.viewport.width / 2) * scale,
        y: modelY + (metrics.headAnchor.y - metrics.viewport.height) * scale
      },
      viewport: { width, height }
    },
    width,
    height
  }
}

export function applyCanvasSize(canvas: HTMLCanvasElement, frame: FittedModel): void {
  canvas.style.width = `${frame.width}px`
  canvas.style.height = `${frame.height}px`
  resizeStage(canvas, frame.width, frame.height)
}

function renderFrame(loaded: LoadedLive2D): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(() => {
      loaded.app.renderer.render(loaded.app.stage)
      resolve()
    }, 0)
  })
}

export function restoreFrame(canvas: HTMLCanvasElement, loaded: LoadedLive2D, frame: FittedModel): void {
  applyCanvasSize(canvas, frame)
  loaded.model.alpha = 1
  loaded.app.renderer.render(loaded.app.stage)
}

export function disposeModel(loaded: LoadedLive2D): void {
  loaded.model.parent?.removeChild(loaded.model)
  loaded.model.destroy()
}

export async function prepareModel(
  canvas: HTMLCanvasElement,
  runtime: PetRuntimeDto,
  callbacks: ModelCallbacks
): Promise<{ loaded: LoadedLive2D; frame: FittedModel }> {
  canvas.style.width = `${MEASUREMENT_VIEWPORT}px`
  canvas.style.height = `${MEASUREMENT_VIEWPORT}px`
  const loaded = await loadLive2DModel(canvas, runtime.modelUrl, {
    cubismCoreUrl: window.agent2live.cubismCoreUrl,
    alpha: 0,
    fit: false
  })
  try {
    if (!loaded.idleReady()) throw new Error('LIVE2D_IDLE_NOT_STARTED')
    const frame = fitModelToWindow(loaded, runtime.window.scale)
    loaded.model.alpha = 0
    applyCanvasSize(canvas, frame)
    await renderFrame(loaded)
    await callbacks.onMetrics(frame.metrics)
    await callbacks.onReady(loaded.idleReady())
    return { loaded, frame }
  } catch (error) {
    disposeModel(loaded)
    throw error
  }
}

export function describeProbeError(error: unknown): void {
  console.warn('[agent2live] pet probe unavailable', error)
}
