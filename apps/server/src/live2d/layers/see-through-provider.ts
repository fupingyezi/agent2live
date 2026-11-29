import {
  LIVE2D_DECOMPOSE_PROVIDER_MODES,
  LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES,
  type Live2DDecomposeProviderMode,
  type Live2DDecomposeRunProviderMode
} from '@agent2live/contracts'
import { AppError } from '../../errors'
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

/** 分解输入只携带当前接受的分层用立绘字节与上传授权；资产与版本由宿主解析。 */
export interface SeeThroughProviderInput {
  imageBytes: Buffer
  contentType: 'image/png' | 'image/jpeg' | 'image/webp'
  originalName: string
  consentHash: string | null
}

export interface SeeThroughProviderResult {
  psdBytes: Buffer
  providerVersion: string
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
  mode: SeeThroughRemoteProviderMode
) => SeeThroughProvider | Promise<SeeThroughProvider>

export const SEE_THROUGH_TIMEOUT_MS = 600_000

const DEFAULT_HF_SPACE_URL = 'https://huggingface.co/spaces/24yearsold/see-through-demo'

const DEFAULT_HF_REVISION = 'main'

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
 * 部署地址由环境变量提供，仓库不预置 token；HF Space 默认指向已验证的公开 Space，
 * revision 缺省为 main，调用方仍必须显式携带上传授权。
 */
export function seeThroughProviderConfigFromEnv(
  env: Record<string, string | undefined>
): SeeThroughProviderConfig {
  const workerUrl = env.AGENT2LIVE_SEE_THROUGH_WORKER_URL
  const workerToken = env.AGENT2LIVE_SEE_THROUGH_WORKER_TOKEN
  const hfSpaceUrl = env.AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL ?? DEFAULT_HF_SPACE_URL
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
      spaceUrl: hfSpaceUrl,
      revision: hfRevision,
      ...(hfToken === undefined ? {} : { token: hfToken })
    }
  }
}
