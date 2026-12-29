import { AgentRuntimeError } from '../agent/errors'

export const DEFAULT_MAX_API_RETRIES = 2

export const DEFAULT_API_RETRY_BASE_MS = 500

export const MAX_API_RETRY_DELAY_MS = 8_000

/**
 * 从 AgentRuntimeError.details 读取重试判定；只有 Provider 网关透传的字段才算数。
 * 不按 code 猜：SYS_INTERNAL 之类的兜底码可能来自任意失败。
 */
export function apiRetryInfo(error: unknown): {
  code: string
  retryable: boolean
  retryAfterMs: number | null
} {
  const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_PROVIDER_FAILED'
  const details =
    error instanceof AgentRuntimeError && error.details && typeof error.details === 'object'
      ? error.details
      : {}
  return {
    code,
    retryable: details['retryable'] === true,
    retryAfterMs:
      typeof details['retryAfterMs'] === 'number' && Number.isFinite(details['retryAfterMs'])
        ? Math.max(0, details['retryAfterMs'])
        : null
  }
}

/**
 * 识别 Provider 返回的上下文超限错误：仅 400/422 且安全字段命中集中模式时判定，
 * 供循环触发一次强制 prune/compact 重试，不把普通参数错误误判成上下文超限。
 */
const CONTEXT_OVERFLOW_PATTERN =
  /context[_ -]?length[_ -]?exceeded|context[_ -]?window|maximum context length|prompt (?:is )?too long|too many tokens|input length/i

export function isContextOverflowError(error: unknown): boolean {
  if (!(error instanceof AgentRuntimeError)) return false
  const details =
    error.details && typeof error.details === 'object' ? (error.details as Record<string, unknown>) : {}
  const status = details['providerStatus']
  if (status !== 400 && status !== 422) return false
  const providerCode = typeof details['providerCode'] === 'string' ? details['providerCode'] : ''
  const providerMessage = typeof details['providerMessage'] === 'string' ? details['providerMessage'] : ''
  return CONTEXT_OVERFLOW_PATTERN.test(providerCode) || CONTEXT_OVERFLOW_PATTERN.test(providerMessage)
}

/** 指数退避并封顶；server 的 Retry-After 优先，但不越过上限。 */
export function apiRetryDelay(baseMs: number, attempt: number, retryAfterMs: number | null): number {
  const backoff = Math.min(baseMs * 2 ** (attempt - 1), MAX_API_RETRY_DELAY_MS)
  return retryAfterMs === null ? backoff : Math.min(Math.max(retryAfterMs, backoff), MAX_API_RETRY_DELAY_MS)
}
