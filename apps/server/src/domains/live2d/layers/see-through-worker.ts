import type { z } from 'zod'
import {
  SEE_THROUGH_PROTOCOL_VERSION,
  createJobRequestSchema,
  healthResponseSchema,
  jobResponseSchema,
  sha256Hex,
  uploadResponseSchema
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { readLimitedResponseBytes } from './see-through-download'
import type {
  SeeThroughFetch,
  SeeThroughProvider,
  SeeThroughProviderInput,
  SeeThroughProviderResult,
  SeeThroughTiming
} from './see-through-provider'

/** worker v1 契约把客户端轮询上限定为 10 分钟；单次运行只用一个总超时。 */
const DEFAULT_TIMEOUT_MS = 600_000

const DEFAULT_POLL_INTERVAL_MS = 500

const PSD_SIGNATURE = '8BPS'

export interface SeeThroughWorkerConfig {
  baseUrl: string
  token?: string
  timeoutMs?: number
  pollIntervalMs?: number
  /** 下载 PSD 的硬上限；默认与 worker 契约一致。 */
  maxPsdBytes?: number
  fetch?: SeeThroughFetch
  timing?: SeeThroughTiming
}

function abortError(): Error {
  const error = new Error('see-through request aborted')
  error.name = 'AbortError'
  return error
}

function defaultTiming(): SeeThroughTiming {
  return {
    now: () => Date.now(),
    sleep(ms, signal) {
      return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError())
          return
        }
        const onAbort = (): void => {
          clearTimeout(timer)
          reject(abortError())
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  }
}

function unavailable(reason: string): AppError {
  return new AppError('LIVE2D_DECOMPOSE_UNAVAILABLE', {
    provider: 'private_worker',
    reason: reason.slice(0, 200)
  })
}

function outputInvalid(reason: string): AppError {
  return new AppError('LIVE2D_DECOMPOSE_OUTPUT_INVALID', {
    provider: 'private_worker',
    reason: reason.slice(0, 200)
  })
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}

async function expectJson<T>(response: Response, schema: z.ZodType<T>, label: string): Promise<T> {
  if (!response.ok) throw unavailable(`${label}_http_${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw outputInvalid(`${label}_not_json`)
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw outputInvalid(`${label}_schema_drift`)
  return parsed.data
}

/**
 * worker v1 客户端：上传按内容寻址，创建任务后轮询到终态，下载时重验 checksum。
 * 适配器不重试任务；超时、取消或输出不合格都只报告一次失败。
 */
export function createWorkerSeeThroughProvider(config: SeeThroughWorkerConfig): SeeThroughProvider {
  const baseUrl = trimBaseUrl(config.baseUrl)
  const fetchImpl: SeeThroughFetch = config.fetch ?? ((input, init) => fetch(input, init))
  const timing = config.timing ?? defaultTiming()
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const authHeaders: Record<string, string> =
    config.token === undefined ? {} : { authorization: `Bearer ${config.token}` }

  return {
    async run(input: SeeThroughProviderInput, signal: AbortSignal): Promise<SeeThroughProviderResult> {
      const startedAt = timing.now()
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const combined = AbortSignal.any([signal, controller.signal])
      const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
        try {
          return await fetchImpl(`${baseUrl}${path}`, {
            ...init,
            signal: combined,
            headers: {
              ...authHeaders,
              ...((init.headers as Record<string, string> | undefined) ?? {})
            }
          })
        } catch (error) {
          if (timedOut) throw unavailable('timeout')
          if (signal.aborted) throw abortError()
          throw unavailable(error instanceof Error ? error.name : 'network')
        }
      }

      try {
        const health = await expectJson(await request('/v1/health'), healthResponseSchema, 'health')
        const imageSha256 = sha256Hex(input.imageBytes)
        const uploaded = await expectJson(
          await request('/v1/uploads', {
            method: 'POST',
            headers: { 'content-type': input.contentType, 'x-content-sha256': imageSha256 },
            body: new Uint8Array(input.imageBytes)
          }),
          uploadResponseSchema,
          'upload'
        )
        // worker protocol v1 没有可调参数；分辨率/种子/拆分只作用于支持它们的远程服务。
        const jobRequest = createJobRequestSchema.parse({
          protocolVersion: SEE_THROUGH_PROTOCOL_VERSION,
          requestId: imageSha256,
          uploadId: uploaded.uploadId,
          sha256: uploaded.sha256
        })
        let job = await expectJson(
          await request('/v1/jobs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(jobRequest)
          }),
          jobResponseSchema,
          'job'
        )
        const deadline = timing.now() + timeoutMs
        while (job.status === 'queued' || job.status === 'running') {
          if (timing.now() >= deadline) throw unavailable('timeout')
          await timing.sleep(pollIntervalMs, combined)
          job = await expectJson(
            await request(`/v1/jobs/${encodeURIComponent(job.id)}`),
            jobResponseSchema,
            'job'
          )
        }
        if (job.status !== 'succeeded' || job.result === null) {
          const code = job.error?.code ?? job.status
          throw unavailable(`job_${job.status}:${code}`)
        }
        const result = job.result
        const download = await request(result.psd.downloadPath)
        if (!download.ok) throw unavailable(`download_http_${download.status}`)
        const bytes = await readLimitedResponseBytes(download, {
          ...(config.maxPsdBytes === undefined ? {} : { maxBytes: config.maxPsdBytes }),
          declaredBytes: result.psd.byteSize,
          tooLarge: outputInvalid,
          sizeMismatch: outputInvalid
        })
        if (bytes.length !== result.psd.byteSize) throw outputInvalid('psd_size_mismatch')
        const checksum = sha256Hex(bytes)
        // 没有声明 checksum 的下载无法证明与任务结果一致，按输出无效失败而不是信任实际字节。
        const declared = download.headers.get('x-content-sha256')
        if (declared === null || declared.length === 0) throw outputInvalid('psd_checksum_missing')
        if (checksum !== result.psd.sha256 || declared !== result.psd.sha256) {
          throw outputInvalid('psd_checksum_mismatch')
        }
        if (bytes.subarray(0, 4).toString('ascii') !== PSD_SIGNATURE) {
          throw outputInvalid('psd_signature_missing')
        }
        const warnings = result.metrics.missingRequiredRoles.map(
          (role) => `provider reported missing required role: ${role}`
        )
        return {
          psdBytes: bytes,
          providerVersion: health.workerVersion,
          elapsedMs: Math.max(0, Math.round(timing.now() - startedAt)),
          warnings
        }
      } catch (error) {
        if (error instanceof AppError) throw error
        if (timedOut) throw unavailable('timeout')
        if (signal.aborted) throw abortError()
        throw unavailable(error instanceof Error ? error.name : 'network')
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
