import type { Live2DModel } from 'pixi-live2d-display-lipsyncpatch'
import { Point, Rectangle, type Application } from 'pixi.js'
import { hitAnyDrawable, measureDrawableBounds, type DrawableBounds, type Live2DMetrics } from './metrics'

export interface Live2DGeometry {
  metrics(): Live2DMetrics
  hitTest(clientX: number, clientY: number): boolean
}

function fallbackMetrics(model: Live2DModel, app: Application): Live2DMetrics {
  const width = Number.isFinite(model.width) && model.width > 0 ? model.width : app.screen.width
  const height = Number.isFinite(model.height) && model.height > 0 ? model.height : app.screen.height
  return {
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    headAnchor: { x: width / 2, y: 0 },
    viewport: { width: app.screen.width, height: app.screen.height }
  }
}

export function createLive2DGeometry(model: Live2DModel, app: Application): Live2DGeometry {
  const count = model.internalModel.getDrawableIDs().length
  const drawableBounds = new Rectangle()
  const hitPoint = new Point()
  const hitModelPoint = new Point()
  const boundsOf = (index: number): DrawableBounds => {
    const bounds = model.internalModel.getDrawableBounds(index, drawableBounds)
    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height
    }
  }

  return {
    metrics() {
      return (
        measureDrawableBounds(boundsOf, count, {
          width: app.screen.width,
          height: app.screen.height
        }) ?? fallbackMetrics(model, app)
      )
    },
    hitTest(clientX, clientY) {
      if (model.hitTest(clientX, clientY).length > 0) return true
      const modelPoint = model.toModelPosition(hitPoint.set(clientX, clientY), hitModelPoint)
      return hitAnyDrawable(boundsOf, count, modelPoint.x, modelPoint.y)
    }
  }
}
