import { isBlockedProviderHost, isLoopbackProviderHost } from '@agent2live/contracts'
import { ProviderError, providerHttpError, safeProviderCode } from './errors'
import type { ProviderRequestContext } from './types'

const MAX_TEXT_BYTES = 2 * 1024 * 1024

const MAX_IMAGE_REDIRECTS = 4

function invalidImageUrl(message: string): ProviderError {
  return new ProviderError('PROVIDER_INVALID_RESPONSE', message)
}

function isLoopbackImageHost(hostname: string): boolean {
  return isLoopbackProviderHost(hostname)
}

function isBlockedImageHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  if (isLoopbackProviderHost(host)) return false
  if (host.endsWith('.localhost')) return true
  return isBlockedProviderHost(host)
}

export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now())
}

interface TimedSignal {
  signal: AbortSignal
  didTimeout(): boolean
  cleanup(): void
}

function timedSignal(context: ProviderRequestContext, fallbackMs: number): TimedSignal {
  const controller = new AbortController()
  let timedOut = false
  const timeoutMs = context.timeoutMs ?? fallbackMs
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = (): void => controller.abort()
  if (context.signal) {
    if (context.signal.aborted) controller.abort()
    else context.signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      clearTimeout(timer)
      context.signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** 网络失败统一映射：调用方取消优先于超时，其余按不可用处理并保留上游错误码。 */
function networkFailure(error: unknown, context: ProviderRequestContext, timed: TimedSignal): ProviderError {
  if (context.signal?.aborted) {
    return new ProviderError('PROVIDER_CANCELLED', 'provider request cancelled')
  }
  if (timed.didTimeout()) {
    return new ProviderError('PROVIDER_TIMEOUT', 'provider request timed out')
  }
  const cause = typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : null
  const causeCode =
    typeof cause === 'object' && cause !== null ? safeProviderCode((cause as { code?: unknown }).code) : null
  return new ProviderError(
    'PROVIDER_UNAVAILABLE',
    error instanceof Error ? `provider request failed: ${error.name}` : 'provider request failed',
    { providerCode: causeCode }
  )
}

async function fetchChecked(
  url: string,
  init: RequestInit,
  context: ProviderRequestContext,
  fallbackTimeoutMs: number
): Promise<Response> {
  const timed = timedSignal(context, fallbackTimeoutMs)
  try {
    return await fetch(url, { ...init, signal: timed.signal })
  } catch (error) {
    throw networkFailure(error, context, timed)
  } finally {
    timed.cleanup()
  }
}

async function errorFromResponse(response: Response): Promise<ProviderError> {
  let body = ''
  try {
    body = (await response.text()).slice(0, 4096)
  } catch {
    body = ''
  }
  return providerHttpError(response.status, body, parseRetryAfter(response.headers.get('retry-after')))
}

function authHeaders(apiKey: string, contentType: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiKey}`,
    'content-type': contentType,
    accept: 'application/json'
  }
}

async function readJsonResponse(
  response: Response
): Promise<{ json: Record<string, unknown>; headers: Headers }> {
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider response too large')
  }
  try {
    const json = JSON.parse(text) as unknown
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error('not an object')
    }
    return { json: json as Record<string, unknown>, headers: response.headers }
  } catch {
    throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider returned invalid JSON')
  }
}

export async function postJson(
  url: string,
  apiKey: string,
  body: unknown,
  context: ProviderRequestContext,
  timeoutMs = 60_000
): Promise<{ json: Record<string, unknown>; headers: Headers }> {
  const response = await fetchChecked(
    url,
    {
      method: 'POST',
      headers: authHeaders(apiKey, 'application/json'),
      body: JSON.stringify(body)
    },
    context,
    timeoutMs
  )
  if (!response.ok) throw await errorFromResponse(response)
  return readJsonResponse(response)
}

export async function getJson(
  url: string,
  apiKey: string,
  context: ProviderRequestContext,
  timeoutMs = 30_000
): Promise<{ json: Record<string, unknown>; headers: Headers }> {
  const response = await fetchChecked(
    url,
    { method: 'GET', headers: authHeaders(apiKey, 'application/json') },
    context,
    timeoutMs
  )
  if (!response.ok) throw await errorFromResponse(response)
  return readJsonResponse(response)
}

export interface ProviderTextStream {
  headers: Headers
  chunks: AsyncIterable<string>
}

/**
 * 流式 POST：await 完成时已确认 2xx，正文按解码后的文本块异步产出。
 * 超时计时覆盖整个读取过程；消费方提前结束迭代时由生成器清理计时器与读锁。
 */
export async function postTextStream(
  url: string,
  apiKey: string,
  body: unknown,
  context: ProviderRequestContext,
  timeoutMs = 60_000
): Promise<ProviderTextStream> {
  const timed = timedSignal(context, timeoutMs)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { ...authHeaders(apiKey, 'application/json'), accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: timed.signal
    })
  } catch (error) {
    timed.cleanup()
    throw networkFailure(error, context, timed)
  }
  if (!response.ok) {
    timed.cleanup()
    throw await errorFromResponse(response)
  }
  const readable = response.body
  if (!readable) {
    timed.cleanup()
    throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider returned an empty stream')
  }
  const reader = readable.getReader()
  const decoder = new TextDecoder()
  async function* chunks(): AsyncGenerator<string> {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        if (text.length > 0) yield text
      }
      const tail = decoder.decode()
      if (tail.length > 0) yield tail
    } catch (error) {
      throw networkFailure(error, context, timed)
    } finally {
      timed.cleanup()
      // 消费方提前断开（取消或解析失败）时释放底层连接，避免服务端一直写下去。
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
  return { headers: response.headers, chunks: chunks() }
}

export function assertSafeImageUrl(value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalidImageUrl('provider returned an invalid image url')
  }
  if (url.username || url.password) {
    throw invalidImageUrl('provider image url must not include credentials')
  }
  const hostname = url.hostname.toLowerCase().replace(/\.+$/, '')
  if (isBlockedImageHost(hostname)) {
    throw invalidImageUrl('provider image url targets a blocked host')
  }
  const loopback = isLoopbackProviderHost(hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw invalidImageUrl('provider image url must use HTTPS or loopback HTTP')
  }
}

async function fetchImageResponse(
  url: string,
  context: ProviderRequestContext,
  timeoutMs: number
): Promise<Response> {
  let currentUrl = url
  for (let redirects = 0; ; redirects += 1) {
    assertSafeImageUrl(currentUrl)
    const response = await fetchChecked(currentUrl, { method: 'GET', redirect: 'manual' }, context, timeoutMs)
    if (response.status < 300 || response.status >= 400) return response
    if (redirects >= MAX_IMAGE_REDIRECTS) {
      throw invalidImageUrl('provider image redirect limit exceeded')
    }
    const location = response.headers.get('location')
    if (!location) {
      throw invalidImageUrl('provider image redirect missing location')
    }
    let next: URL
    try {
      next = new URL(location, currentUrl)
    } catch {
      throw invalidImageUrl('provider image redirect location invalid')
    }
    assertSafeImageUrl(next.toString())
    const currentIsLoopback = isLoopbackImageHost(new URL(currentUrl).hostname)
    if (!currentIsLoopback && isLoopbackImageHost(next.hostname)) {
      throw invalidImageUrl('provider image redirect must not target a loopback host')
    }
    await response.body?.cancel().catch(() => {})
    currentUrl = next.toString()
  }
}

export async function fetchImageBytes(
  url: string,
  context: ProviderRequestContext,
  options: { maxBytes: number; timeoutMs?: number }
): Promise<{ bytes: Buffer; contentType: string | null }> {
  const response = await fetchImageResponse(url, context, options.timeoutMs ?? 60_000)
  if (!response.ok) throw await errorFromResponse(response)
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > options.maxBytes) {
    throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider image too large')
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length === 0 || bytes.length > options.maxBytes) {
    throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider image size invalid')
  }
  return { bytes, contentType: response.headers.get('content-type') }
}
