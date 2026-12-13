import { AgentRuntimeError } from '../contracts'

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

/** 指数退避并封顶；server 的 Retry-After 优先，但不越过上限。 */
export function apiRetryDelay(baseMs: number, attempt: number, retryAfterMs: number | null): number {
  const backoff = Math.min(baseMs * 2 ** (attempt - 1), MAX_API_RETRY_DELAY_MS)
  return retryAfterMs === null ? backoff : Math.min(Math.max(retryAfterMs, backoff), MAX_API_RETRY_DELAY_MS)
}
