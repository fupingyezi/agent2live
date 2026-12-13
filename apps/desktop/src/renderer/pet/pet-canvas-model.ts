import type { PetRuntimeDto } from '@agent2live/contracts'
import {
  loadLive2DModel,
  resizeStage,
  type LoadedLive2D,
  type Live2DMetrics
} from '@agent2live/live2d-runtime'

const MEASUREMENT_VIEWPORT = 640

/** 画布等比缩放到屏幕可用高度约 22%，并夹在可读范围内。 */
const TARGET_HEIGHT_RATIO = 0.22

const TARGET_HEIGHT_MIN = 180

const TARGET_HEIGHT_MAX = 380

/** 脚底距窗口下沿的站台偏移。 */
const PLATFORM_OFFSET = 8

export interface FittedModel {
  metrics: Live2DMetrics
  width: number
  height: number
}

export interface ModelCallbacks {
  onMetrics(metrics: Live2DMetrics): Promise<void>
  onReady(idleReady: boolean): Promise<void>
}

function targetCanvasHeight(): number {
  const available = window.screen.availHeight || window.innerHeight || 900
  return Math.min(Math.max(Math.round(available * TARGET_HEIGHT_RATIO), TARGET_HEIGHT_MIN), TARGET_HEIGHT_MAX)
}

function fitModelToWindow(loaded: LoadedLive2D, userScale: number): FittedModel {
  const metrics = loaded.metrics()
  // 绘制范围以模型本地画布为单位；测量时舞台视口只是临时容器，尺寸与模型画布无关。
  // 窗口按本地画布等比缩放，用户缩放只叠加一次；载入时锚点固定为 (0.5, 1)。
  const baseScaleX = loaded.model.scale.x > 0 ? loaded.model.scale.x : 1
  const baseScaleY = loaded.model.scale.y > 0 ? loaded.model.scale.y : 1
  const localWidth = loaded.model.width / baseScaleX
  const localHeight = loaded.model.height / baseScaleY
  const canvasWidth = Number.isFinite(localWidth) && localWidth > 0 ? localWidth : metrics.viewport.width
  const canvasHeight = Number.isFinite(localHeight) && localHeight > 0 ? localHeight : metrics.viewport.height
  const scale = (targetCanvasHeight() / canvasHeight) * userScale
  const width = Math.max(1, Math.ceil(canvasWidth * scale))
  const height = Math.max(1, Math.ceil(canvasHeight * scale) + PLATFORM_OFFSET)

  loaded.model.scale.x = scale
  loaded.model.scale.y = scale
  const modelX = width / 2
  const modelY = height - PLATFORM_OFFSET
  loaded.model.x = modelX
  loaded.model.y = modelY

  const contentWidth = Math.max(1, Math.ceil(metrics.width * scale))
  const contentHeight = Math.max(1, Math.ceil(metrics.height * scale))
  const contentLeft = modelX + (metrics.left - canvasWidth / 2) * scale
  const contentTop = modelY + (metrics.top - canvasHeight) * scale

  return {
    metrics: {
      left: contentLeft,
      top: contentTop,
      right: contentLeft + contentWidth,
      bottom: contentTop + contentHeight,
      width: contentWidth,
      height: contentHeight,
      headAnchor: {
        x: modelX + (metrics.headAnchor.x - canvasWidth / 2) * scale,
        y: modelY + (metrics.headAnchor.y - canvasHeight) * scale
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
