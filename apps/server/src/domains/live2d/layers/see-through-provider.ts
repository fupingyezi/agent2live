import {
  LIVE2D_DECOMPOSE_PROVIDER_MODES,
  LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES,
  type Live2DDecomposeProviderConfig,
  type Live2DDecomposeParameters,
  type Live2DDecomposeProviderMode,
  type Live2DDecomposeRunProviderMode
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { createHfSeeThroughProvider, type SeeThroughHfConfig } from './see-through-hf'
import { createWorkerSeeThroughProvider, type SeeThroughWorkerConfig } from './see-through-worker'

export type SeeThroughProviderMode = Live2DDecomposeProviderMode

export type SeeThroughRemoteProviderMode = Live2DDecomposeRunProviderMode

export { LIVE2D_DECOMPOSE_PROVIDER_MODES, LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES }

export type SeeThroughFetch = (input: string, init?: RequestInit) => Promise<Response>

/** 适配器的等待与截止时间经同一抽象注入，测试无需依赖真实时钟。 */
export interface SeeThroughTiming {
  now(): number
  sleep(ms: number, signal: AbortSignal): Promise<void>
}

/** 远程分解的完整参数；运行上下文里的可选字段在进入提供方前补成确定值。 */
export interface SeeThroughRunParameters {
  resolution: number
  seed: number
  split: boolean
}

export const DEFAULT_SEE_THROUGH_PARAMETERS: SeeThroughRunParameters = {
  resolution: 1280,
  seed: 0,
  split: false
}

/** 缺省参数沿用适配器一直以来的行为；只有显式传入的字段才覆盖缺省值。 */
export function resolveSeeThroughParameters(
  parameters: Live2DDecomposeParameters | null | undefined
): SeeThroughRunParameters {
  return {
    resolution: parameters?.resolution ?? DEFAULT_SEE_THROUGH_PARAMETERS.resolution,
    seed: parameters?.seed ?? DEFAULT_SEE_THROUGH_PARAMETERS.seed,
    split: parameters?.split ?? DEFAULT_SEE_THROUGH_PARAMETERS.split
  }
}

/** 分解输入只携带当前接受的分层用立绘字节、运行参数与上传授权；资产与版本由宿主解析。 */
export interface SeeThroughProviderInput {
  imageBytes: Buffer
  contentType: 'image/png' | 'image/jpeg' | 'image/webp'
  originalName: string
  /** 运行路径传入冻结后的确定值；直接调用适配器时按缺省参数补齐。 */
  parameters?: Live2DDecomposeParameters
  consentHash: string | null
}

export interface SeeThroughProviderResult {
  psdBytes: Buffer
  providerVersion: string
  /** HF Space revision 等不可从版本串还原的部署标识；worker 可省略。 */
  providerRevision?: string
  elapsedMs: number
  warnings: string[]
}

/** 每条提供方路径都只执行一次远程任务，不在适配器内部重试或补救。 */
export interface SeeThroughProvider {
  run(input: SeeThroughProviderInput, signal: AbortSignal): Promise<SeeThroughProviderResult>
}

export interface SeeThroughProviderConfig {
  worker?: SeeThroughWorkerConfig
  hf?: SeeThroughHfConfig
}

export type SeeThroughProviderFactory = (
  mode: SeeThroughRemoteProviderMode,
  config?: SeeThroughProviderConfig
) => SeeThroughProvider | Promise<SeeThroughProvider>

export const SEE_THROUGH_TIMEOUT_MS = 600_000

/** 已验证 Space 的运行时域是 {owner}-{repo}.hf.space；展示页不是 Gradio 入口。 */
export const DEFAULT_HF_SPACE_ID = '24yearsold/see-through-demo'

export const DEFAULT_HF_SPACE_URL = 'https://24yearsold-see-through-demo.hf.space'

export const DEFAULT_HF_REVISION = 'main'

export interface HfSpaceTarget {
  spaceUrl: string
  spaceId: string | null
}

/**
 * 展示页地址与运行时地址一一对应，接受任何一个配置值都归一化到可直接调用 Gradio 的域。
 * 直接给出的 hf.space 或本地地址保持原样，canonical id 无法从域可靠反推时交给调用方覆盖。
 */
export function normalizeHfSpaceUrl(rawUrl: string): HfSpaceTarget {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { spaceUrl: trimmed, spaceId: null }
  }
  const match = /^\/spaces\/([^/]+)\/([^/]+)(?:\/.*)?$/.exec(url.pathname)
  if (url.hostname === 'huggingface.co' && match !== null) {
    const owner = match[1]!
    const repo = match[2]!
    return { spaceUrl: `https://${owner}-${repo}.hf.space`, spaceId: `${owner}/${repo}` }
  }
  return { spaceUrl: trimmed, spaceId: null }
}

/** 配置里实际可执行的远程模式；未配置的模式在运行创建前就会被拒绝。 */
export function seeThroughConfiguredModes(config: SeeThroughProviderConfig): SeeThroughRemoteProviderMode[] {
  const modes: SeeThroughRemoteProviderMode[] = []
  if (config.worker !== undefined) modes.push('private_worker')
  if (config.hf !== undefined) modes.push('hf_space')
  return modes
}

/** 单次运行覆盖只替换地址与 Token，保留原配置中的超时、revision 和证据字段。 */
export function resolveSeeThroughProviderConfig(
  base: SeeThroughProviderConfig,
  mode: SeeThroughRemoteProviderMode,
  override: Live2DDecomposeProviderConfig | undefined,
  token: string | undefined
): SeeThroughProviderConfig {
  if (override === undefined) return base
  if (mode === 'private_worker') {
    const baseUrl = override.baseUrl ?? base.worker?.baseUrl
    if (baseUrl === undefined) return base
    const sameAddress = base.worker?.baseUrl?.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '')
    const resolvedToken = token ?? (sameAddress ? base.worker?.token : undefined)
    const worker = { ...base.worker, baseUrl }
    if (resolvedToken === undefined) {
      delete worker.token
    } else {
      worker.token = resolvedToken
    }
    return {
      ...base,
      worker
    }
  }
  const target =
    override.baseUrl === undefined
      ? {
          spaceUrl: base.hf?.spaceUrl ?? DEFAULT_HF_SPACE_URL,
          spaceId: base.hf?.spaceId ?? DEFAULT_HF_SPACE_ID
        }
      : normalizeHfSpaceUrl(override.baseUrl)
  const baseTarget = base.hf === undefined ? null : normalizeHfSpaceUrl(base.hf.spaceUrl)
  const sameAddress = baseTarget?.spaceUrl === target.spaceUrl
  const resolvedToken = token ?? (sameAddress ? base.hf?.token : undefined)
  const hf = {
    ...base.hf,
    spaceUrl: target.spaceUrl,
    revision: base.hf?.revision ?? DEFAULT_HF_REVISION
  }
  delete hf.token
  delete hf.spaceId
  const spaceId = target.spaceId ?? (sameAddress ? base.hf?.spaceId : undefined)
  if (spaceId !== undefined) hf.spaceId = spaceId
  if (resolvedToken !== undefined) hf.token = resolvedToken
  return {
    ...base,
    hf
  }
}

function unavailable(mode: SeeThroughRemoteProviderMode, reason: string): AppError {
  return new AppError('LIVE2D_DECOMPOSE_UNAVAILABLE', {
    provider: mode,
    reason: reason.slice(0, 200)
  })
}

/** 远程地址与凭据只来自宿主配置；未配置的提供方在运行时按不可用拒绝。 */
export function createSeeThroughProvider(
  mode: SeeThroughProviderMode,
  config: SeeThroughProviderConfig
): SeeThroughProvider {
  if (mode === 'private_worker') {
    if (config.worker === undefined) throw unavailable('private_worker', 'not_configured')
    return createWorkerSeeThroughProvider(config.worker)
  }
  if (mode === 'hf_space') {
    if (config.hf === undefined) throw unavailable('hf_space', 'not_configured')
    return createHfSeeThroughProvider(config.hf)
  }
  throw new AppError('REQUEST_INVALID', {
    reason: 'manual_psd is served by the PSD import route'
  })
}

/**
 * 部署地址由环境变量提供，仓库不预置 token；HF 默认指向已验证 Space 的直连运行时域，
 * revision 缺省为 main，调用方仍必须显式携带上传授权。展示页地址会归一化到 hf.space，
 * canonical Space id 可由 AGENT2LIVE_SEE_THROUGH_HF_SPACE_ID 覆盖。
 */
export function seeThroughProviderConfigFromEnv(
  env: Record<string, string | undefined>
): SeeThroughProviderConfig {
  const workerUrl = env.AGENT2LIVE_SEE_THROUGH_WORKER_URL
  const workerToken = env.AGENT2LIVE_SEE_THROUGH_WORKER_TOKEN
  const rawSpaceUrl = env.AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL
  const target =
    rawSpaceUrl === undefined
      ? { spaceUrl: DEFAULT_HF_SPACE_URL, spaceId: DEFAULT_HF_SPACE_ID }
      : normalizeHfSpaceUrl(rawSpaceUrl)
  const spaceId = env.AGENT2LIVE_SEE_THROUGH_HF_SPACE_ID ?? target.spaceId
  const hfRevision = env.AGENT2LIVE_SEE_THROUGH_HF_REVISION ?? DEFAULT_HF_REVISION
  const hfToken = env.AGENT2LIVE_SEE_THROUGH_HF_TOKEN
  return {
    ...(workerUrl === undefined
      ? {}
      : {
          worker: {
            baseUrl: workerUrl,
            ...(workerToken === undefined ? {} : { token: workerToken })
          }
        }),
    hf: {
      spaceUrl: target.spaceUrl,
      ...(spaceId === null ? {} : { spaceId }),
      revision: hfRevision,
      ...(hfToken === undefined ? {} : { token: hfToken })
    }
  }
}
