import { z } from 'zod'
import { AppError } from '../../errors'
import { readLimitedResponseBytes } from './see-through-download'
import {
  normalizeHfSpaceUrl,
  type SeeThroughFetch,
  type SeeThroughProvider,
  type SeeThroughProviderInput,
  type SeeThroughProviderResult,
  type SeeThroughTiming
} from './see-through-provider'

const DEFAULT_TIMEOUT_MS = 600_000

const DEFAULT_REVISION = 'main'

const PSD_SIGNATURE = '8BPS'

const CONSENT_HASH_PATTERN = /^[a-f0-9]{64}$/

const QUOTA_PATTERN = /zero\s*gpu.*quota|quota\s+exceeded/i

/** Space 的 /inference 接口参数；缺失任一参数都视为 schema 漂移而不是猜测参数。 */
const REQUIRED_PARAMETERS = ['image', 'resolution', 'seed', 'tblr_split'] as const

const infoEndpointSchema = z.object({ parameters: z.array(z.record(z.string(), z.unknown())) }).passthrough()

const infoSchema = z
  .object({ named_endpoints: z.record(z.string(), infoEndpointSchema).optional() })
  .passthrough()

const uploadResponseSchema = z.array(z.string().min(1)).min(1)

const queueResponseSchema = z.object({ event_id: z.string().min(1) }).strict()

export interface SeeThroughHfConfig {
  spaceUrl: string
  spaceId?: string
  revision?: string
  token?: string
  timeoutMs?: number
  /** 下载 PSD 的硬上限；默认与 worker 契约一致。 */
  maxPsdBytes?: number
  fetch?: SeeThroughFetch
  timing?: SeeThroughTiming
}

interface SseTerminal {
  event: 'complete' | 'error'
  data: string
}

interface HfFileReference {
  path: string | null
  url: string | null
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

function quotaExceeded(): AppError {
  return new AppError('LIVE2D_DECOMPOSE_QUOTA', { provider: 'hf_space' })
}

function unavailable(reason: string): AppError {
  return new AppError('LIVE2D_DECOMPOSE_UNAVAILABLE', {
    provider: 'hf_space',
    reason: reason.slice(0, 200)
  })
}

function outputInvalid(reason: string): AppError {
  return new AppError('LIVE2D_DECOMPOSE_OUTPUT_INVALID', {
    provider: 'hf_space',
    reason: reason.slice(0, 200)
  })
}

function gradioApiBase(spaceUrl: string): string {
  const trimmed = spaceUrl.replace(/\/+$/, '')
  return trimmed.endsWith('/gradio_api') ? trimmed : `${trimmed}/gradio_api`
}

/** 凭据只发往同一 origin；字符串前缀比较会把扩写域名当作 Space 自身。 */
export function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

function canonicalSpaceIdOf(spaceUrl: string, configured: string | undefined): string {
  if (configured !== undefined && configured.length > 0) return configured
  try {
    return new URL(spaceUrl).host
  } catch {
    return spaceUrl
  }
}

function parameterNameOf(parameter: Record<string, unknown>): string | null {
  const name = parameter.parameter_name ?? parameter.label
  return typeof name === 'string' && name.length > 0 ? name : null
}

function parseSseBlock(block: string): SseTerminal | null {
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (event !== 'complete' && event !== 'error') return null
  return { event, data: data.join('\n') }
}

async function readSseTerminal(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal
): Promise<SseTerminal | null> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      if (signal.aborted) throw abortError()
      const chunk = await reader.read()
      if (chunk.done) return null
      buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const terminal = parseSseBlock(block)
        if (terminal !== null) return terminal
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function fileReferenceOf(value: unknown): HfFileReference | null {
  if (typeof value === 'string' && value.length > 0) return { path: value, url: null }
  if (Array.isArray(value) && value.length === 1) return fileReferenceOf(value[0])
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const path = typeof record.path === 'string' && record.path.length > 0 ? record.path : null
  const url = typeof record.url === 'string' && record.url.length > 0 ? record.url : null
  return path === null && url === null ? null : { path, url }
}

/**
 * Hugging Face Space 适配器：探测公开接口 schema，上传一次，排队一次，读取 SSE 终态并下载 PSD。
 * 配额、schema 漂移与超时都直接失败；不自动重排队，也不把图层 gallery 当作语义事实源。
 */
export function createHfSeeThroughProvider(config: SeeThroughHfConfig): SeeThroughProvider {
  const target = normalizeHfSpaceUrl(config.spaceUrl)
  const apiBase = gradioApiBase(target.spaceUrl)
  const spaceOrigin = new URL(apiBase).origin
  const spaceId = canonicalSpaceIdOf(target.spaceUrl, config.spaceId ?? target.spaceId ?? undefined)
  const revision = config.revision ?? DEFAULT_REVISION
  const providerVersion = `${spaceId}@${revision}`
  const fetchImpl: SeeThroughFetch = config.fetch ?? ((input, init) => fetch(input, init))
  const timing = config.timing ?? defaultTiming()
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const authHeaders: Record<string, string> =
    config.token === undefined ? {} : { authorization: `Bearer ${config.token}` }

  return {
    async run(input: SeeThroughProviderInput, signal: AbortSignal): Promise<SeeThroughProviderResult> {
      if (input.consentHash === null || !CONSENT_HASH_PATTERN.test(input.consentHash)) {
        throw new AppError('LIVE2D_DECOMPOSE_CONSENT_REQUIRED', {})
      }
      const startedAt = timing.now()
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const combined = AbortSignal.any([signal, controller.signal])
      const request = async (pathOrUrl: string, init: RequestInit = {}): Promise<Response> => {
        const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${apiBase}${pathOrUrl}`
        // 只有 Space 自身的请求携带凭据；结果文件若指向别的站点，token 不外发。
        const credentials = sameOrigin(url, spaceOrigin) ? authHeaders : {}
        try {
          return await fetchImpl(url, {
            ...init,
            signal: combined,
            headers: {
              ...credentials,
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
        const info = await request('/info', { headers: { accept: 'application/json' } })
        if (!info.ok) throw unavailable(`info_http_${info.status}`)
        const parsedInfo = infoSchema.safeParse(await info.json().catch(() => null))
        const endpoint = parsedInfo.success ? parsedInfo.data.named_endpoints?.['/inference'] : undefined
        if (endpoint === undefined) throw outputInvalid('schema_drift')
        const parameterNames = new Set(
          endpoint.parameters
            .map((parameter) => parameterNameOf(parameter))
            .filter((name): name is string => name !== null)
        )
        if (!REQUIRED_PARAMETERS.every((name) => parameterNames.has(name))) {
          throw outputInvalid('schema_drift')
        }

        const form = new FormData()
        form.append(
          'files',
          new Blob([new Uint8Array(input.imageBytes)], { type: input.contentType }),
          input.originalName
        )
        const upload = await request('/upload', { method: 'POST', body: form })
        if (!upload.ok) throw unavailable(`upload_http_${upload.status}`)
        const uploaded = uploadResponseSchema.safeParse(await upload.json().catch(() => null))
        if (!uploaded.success) throw outputInvalid('schema_drift')

        const queued = await request('/call/inference', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            data: [
              {
                path: uploaded.data[0],
                meta: { _type: 'gradio.FileData' },
                orig_name: input.originalName,
                mime_type: input.contentType
              },
              1280,
              0,
              false
            ]
          })
        })
        if (!queued.ok) {
          const text = await queued.text().catch(() => '')
          if (QUOTA_PATTERN.test(text)) throw quotaExceeded()
          throw unavailable(`queue_http_${queued.status}`)
        }
        const queue = queueResponseSchema.safeParse(await queued.json().catch(() => null))
        if (!queue.success) throw outputInvalid('schema_drift')

        const stream = await request(`/call/inference/${encodeURIComponent(queue.data.event_id)}`, {
          headers: { accept: 'text/event-stream' }
        })
        if (!stream.ok) throw unavailable(`stream_http_${stream.status}`)
        if (stream.body === null) throw outputInvalid('schema_drift')
        const terminal = await readSseTerminal(stream.body, combined)
        if (terminal === null) throw outputInvalid('schema_drift')
        if (QUOTA_PATTERN.test(terminal.data)) throw quotaExceeded()
        if (terminal.event === 'error') throw unavailable('provider_error')

        let payload: unknown
        try {
          payload = JSON.parse(terminal.data)
        } catch {
          throw outputInvalid('schema_drift')
        }
        const data = Array.isArray(payload) ? payload : null
        if (data === null || data.length === 0) throw outputInvalid('schema_drift')
        const file = fileReferenceOf(data[0])
        if (file === null) throw outputInvalid('schema_drift')
        const rawPath = file.url ?? file.path
        if (rawPath === null) throw outputInvalid('schema_drift')
        const target = /^https?:\/\//.test(rawPath)
          ? rawPath
          : rawPath.startsWith('/gradio_api/')
            ? `${spaceOrigin}${rawPath}`
            : `${apiBase}/file=${rawPath}`

        const download = await request(target, {})
        if (!download.ok) throw unavailable(`download_http_${download.status}`)
        const bytes = await readLimitedResponseBytes(download, {
          ...(config.maxPsdBytes === undefined ? {} : { maxBytes: config.maxPsdBytes }),
          tooLarge: outputInvalid,
          sizeMismatch: outputInvalid
        })
        if (bytes.length === 0) throw outputInvalid('empty_psd')
        if (bytes.subarray(0, 4).toString('ascii') !== PSD_SIGNATURE) {
          throw outputInvalid('psd_signature_missing')
        }
        const gallery = data[1]
        const warnings =
          Array.isArray(gallery) && gallery.length === 0 ? ['provider returned an empty layer gallery'] : []
        return {
          psdBytes: bytes,
          providerVersion,
          providerRevision: revision,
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
