import type { Live2DModel } from 'pixi-live2d-display-lipsyncpatch'
import type { Application } from 'pixi.js'
import { live2DExperienceAction, type Live2DExperienceId } from './experience'
import { loadCubismCore } from './loader'
import { createManualExperience, type ManualExperience } from './manual-experience'
import type { Live2DMetrics } from './metrics'
import { createLive2DGeometry } from './model-geometry'
import type { Live2DMotionCapabilities } from './motion'
import { initStage } from './stage'
import { probeMoc3, readCoreVersion, type MocProbe } from './probe'

interface ParameterModel {
  getParameterIndex(parameterId: string): number
  setParameterValueById(parameterId: string, value: number): void
}

interface BeforeModelUpdateSource {
  on(event: 'beforeModelUpdate', listener: () => void): void
}

interface MotionFinishSource {
  once(event: 'motionFinish', listener: () => void): void
}

export interface Live2DProbe extends MocProbe {
  coreVersion: string | null
  motionGroups: Record<string, number>
  expressions: string[]
  idleStarted: boolean
}

export interface LoadedLive2D {
  model: Live2DModel
  app: Application
  metrics(): Live2DMetrics
  idleReady(): boolean
  motionCapabilities(): Live2DMotionCapabilities
  hitTest(clientX: number, clientY: number): boolean
  probe(): Promise<Live2DProbe>
  playExperience(id: Live2DExperienceId): Promise<boolean>
}

async function mocUrlFor(modelUrl: string): Promise<string> {
  const response = await fetch(modelUrl)
  if (!response.ok) throw new Error(`MODEL_ENTRY_NOT_FOUND_${response.status}`)
  const json = (await response.json()) as { FileReferences?: { Moc?: string } }
  const moc = json.FileReferences?.Moc
  if (!moc) throw new Error('MODEL_REFERENCE_INVALID')
  return new URL(moc, modelUrl).href
}

function fitModel(app: Application, model: Live2DModel): void {
  // renderer.width 是设备像素；居中与缩放必须使用逻辑视口，否则高 DPI 下模型会偏到右侧。
  const width = app.screen.width
  const height = app.screen.height
  const scale = Math.min(width / model.width, height / model.height) * 0.9
  model.scale.set(Number.isFinite(scale) && scale > 0 ? scale : 1)
  model.anchor.set(0.5, 1)
  model.x = width / 2
  model.y = height
}

function readModelCapabilities(model: Live2DModel): {
  definitions: Record<string, unknown[]>
  motionGroups: string[]
  expressions: string[]
} {
  const definitions = model.internalModel.motionManager.definitions as Record<string, unknown[]>
  const settings = model.internalModel.settings as unknown as {
    expressions?: Array<{ Name?: string; name?: string }>
  }
  return {
    definitions,
    motionGroups: Object.keys(definitions).filter((group) => group.trim().length > 0),
    expressions: (settings.expressions ?? [])
      .map((expression) => expression.Name ?? expression.name ?? '')
      .filter((name) => name.length > 0)
  }
}

async function startInitialIdle(
  model: Live2DModel,
  motionGroups: string[],
  expressions: string[]
): Promise<boolean> {
  const action = live2DExperienceAction('idle', motionGroups, expressions)
  if (action.kind !== 'motion') return false
  try {
    return await model.motion(action.group)
  } catch (error) {
    console.warn('idle motion failed to start', error)
    return false
  }
}

export async function loadLive2DModel(
  canvas: HTMLCanvasElement,
  url: string,
  options: { cubismCoreUrl?: string; alpha?: number; fit?: boolean } = {}
): Promise<LoadedLive2D> {
  await loadCubismCore(options.cubismCoreUrl)
  const app = initStage(canvas)
  // `./cubism4` avoids the package's root entry, which requires the Cubism 2
  // `live2d.min.js` runtime to be present on `window`.
  const mod = await import('pixi-live2d-display-lipsyncpatch/cubism4')
  const model = await mod.Live2DModel.from(url, { autoHitTest: false, autoFocus: false })
  model.alpha = options.alpha ?? 1
  app.stage.addChild(model)
  if (options.fit === false) {
    model.anchor.set(0.5, 1)
  } else {
    fitModel(app, model)
  }
  const mocUrl = await mocUrlFor(url)
  const { definitions, motionGroups, expressions } = readModelCapabilities(model)
  const idleStarted = await startInitialIdle(model, motionGroups, expressions)
  const coreModel = model.internalModel.coreModel as unknown as ParameterModel
  const geometry = createLive2DGeometry(model, app)
  let manual: ManualExperience | null = null
  const stopManual = (): void => {
    manual?.reset()
    manual = null
  }
  const updateSource = model.internalModel as unknown as BeforeModelUpdateSource
  updateSource.on('beforeModelUpdate', () => {
    if (manual === null) return
    if (!manual.update(performance.now())) manual = null
  })
  const hasParameter = (id: string): boolean => coreModel.getParameterIndex(id) >= 0
  const setParameter = (id: string, value: number): void => {
    if (hasParameter(id)) coreModel.setParameterValueById(id, value)
  }
  const setEyes = (value: number): void => {
    setParameter('ParamEyeLOpen', value)
    setParameter('ParamEyeROpen', value)
  }
  const startMouth = (): Promise<boolean> => {
    if (!hasParameter('ParamMouthOpenY')) return Promise.resolve(false)
    stopManual()
    manual = createManualExperience({
      durationMs: 2400,
      startedAt: performance.now(),
      onFrame(elapsed) {
        setParameter('ParamMouthOpenY', 0.15 + 0.7 * Math.abs(Math.sin(elapsed / 140)))
        return true
      },
      onReset() {
        setParameter('ParamMouthOpenY', 0)
      }
    })
    return manual.done
  }
  const startBlink = (): Promise<boolean> => {
    if (!hasParameter('ParamEyeLOpen') && !hasParameter('ParamEyeROpen')) return Promise.resolve(false)
    stopManual()
    manual = createManualExperience({
      durationMs: 340,
      startedAt: performance.now(),
      onFrame(elapsed) {
        const progress = elapsed / 340
        const value = progress < 0.3 ? 1 - progress / 0.3 : progress < 0.45 ? 0 : (progress - 0.45) / 0.55
        setEyes(value)
        return true
      },
      onReset() {
        setEyes(1)
      }
    })
    return manual.done
  }
  const playMotionUntilFinish = async (group: string): Promise<boolean> => {
    const started = await model.motion(group)
    if (!started) return false
    return new Promise<boolean>((resolve) => {
      const source = model.internalModel.motionManager as unknown as MotionFinishSource
      source.once('motionFinish', () => resolve(true))
    })
  }
  const playExperience = async (id: Live2DExperienceId): Promise<boolean> => {
    const action = live2DExperienceAction(id, motionGroups, expressions)
    switch (action.kind) {
      case 'motion':
        stopManual()
        if (id === 'idle') model.internalModel.motionManager.expressionManager?.resetExpression()
        return playMotionUntilFinish(action.group)
      case 'expression':
        stopManual()
        return model.expression(action.name)
      case 'mouth':
        return startMouth()
      case 'blink':
        return startBlink()
      case 'none':
        return false
    }
  }
  return {
    model,
    app,
    metrics: geometry.metrics,
    idleReady: () => idleStarted,
    motionCapabilities: () => ({ motionGroups, expressions }),
    hitTest: geometry.hitTest,
    playExperience,
    async probe() {
      const moc = await probeMoc3(mocUrl)
      return {
        ...moc,
        coreVersion: readCoreVersion(),
        motionGroups: Object.fromEntries(
          Object.entries(definitions).map(([name, list]) => [name, list.length])
        ),
        expressions,
        idleStarted
      }
    }
  }
}
