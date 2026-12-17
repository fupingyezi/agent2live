import type { ProviderChatInput, ProviderChatResult } from '../contracts'
import { pause } from '../harness/timing'
import {
  apiRetryDelay,
  apiRetryInfo,
  DEFAULT_API_RETRY_BASE_MS,
  DEFAULT_MAX_API_RETRIES,
  isContextOverflowError
} from './provider-retry'
import { budgetErrorCode } from './step-budget'
import { cancelled, type LoopInput } from './types'

export type ChatAttemptResult =
  | { status: 'ok'; response: ProviderChatResult }
  | { status: 'failed'; code: string }
  | { status: 'context_overflow' }
  | { status: 'cancelled' }

type RetryDecision = { kind: 'retry'; attempt: number } | { kind: 'done'; result: ChatAttemptResult }

/** 一次重试的判定与等待：不可重试/耗尽/取消/预算终止都收敛成 done，否则返回下一次尝试序号。 */
async function nextChatAttempt(
  input: LoopInput,
  request: Omit<ProviderChatInput, 'signal' | 'onDelta' | 'onReasoningDelta'>,
  error: unknown,
  attempt: number,
  maxRetries: number,
  baseMs: number
): Promise<RetryDecision> {
  if (cancelled(input.signal)) return { kind: 'done', result: { status: 'cancelled' } }
  const info = apiRetryInfo(error)
  if (!info.retryable || attempt >= maxRetries) {
    await input.emitter.emit({
      kind: 'error',
      code: info.code,
      retryable: info.retryable,
      ...(info.retryAfterMs === null ? {} : { details: { retryAfterMs: info.retryAfterMs } })
    })
    return { kind: 'done', result: { status: 'failed', code: info.code } }
  }
  const nextAttempt = attempt + 1
  const beforeDelay = input.budget.status()
  if (beforeDelay.stage === 'exhausted' || beforeDelay.remainingWallTimeMs <= 0) {
    const reason = beforeDelay.reason ?? 'wall_time'
    const code = budgetErrorCode(reason)
    await input.emitter.emit({ kind: 'budget.exhausted', reason, usage: beforeDelay.usage })
    await input.emitter.emit({ kind: 'error', code, retryable: false })
    return { kind: 'done', result: { status: 'failed', code } }
  }
  // 退避不得越过剩余墙钟：否则会先睡过墙钟上限再补一次失败事件。
  const delayMs = Math.min(
    apiRetryDelay(baseMs, nextAttempt, info.retryAfterMs),
    beforeDelay.remainingWallTimeMs
  )
  await input.emitter.emit({
    kind: 'api.retry',
    code: info.code,
    attempt: nextAttempt,
    maxRetries,
    delayMs,
    retryAfterMs: info.retryAfterMs,
    stepIndex: request.stepIndex
  })
  // pause 可被中断：取消后立即返回，重试等待不拖住用户停止操作。
  await pause(delayMs, input.signal)
  if (cancelled(input.signal)) return { kind: 'done', result: { status: 'cancelled' } }
  const afterDelay = input.budget.status()
  if (afterDelay.stage === 'exhausted') {
    const code = budgetErrorCode(afterDelay.reason)
    await input.emitter.emit({ kind: 'budget.exhausted', reason: afterDelay.reason, usage: afterDelay.usage })
    await input.emitter.emit({ kind: 'error', code, retryable: false })
    return { kind: 'done', result: { status: 'failed', code } }
  }
  return { kind: 'retry', attempt: nextAttempt }
}

/**
 * 一次请求的所有尝试共享同一个 chatInput：重试只重发字节，不重跑装配。
 * 首次尝试的增量照常投影；一旦进入重试，后续增量全部抑制，最终以 assistant.message 为准。
 */
export async function requestChatWithRetry(
  input: LoopInput,
  request: Omit<ProviderChatInput, 'signal' | 'onDelta' | 'onReasoningDelta'>
): Promise<ChatAttemptResult> {
  const maxRetries = input.definition.limits.maxApiRetries ?? DEFAULT_MAX_API_RETRIES
  const baseMs = input.definition.limits.apiRetryBaseMs ?? DEFAULT_API_RETRY_BASE_MS
  let attempt = 0
  const chatInput: ProviderChatInput = {
    ...request,
    signal: input.signal,
    onDelta: (text) => {
      if (cancelled(input.signal) || attempt > 0) return
      void input.emitter
        .emit({ kind: 'message.delta', text, stepIndex: request.stepIndex })
        .catch(() => undefined)
    },
    onReasoningDelta: (text) => {
      if (cancelled(input.signal) || attempt > 0) return
      void input.emitter
        .emit({ kind: 'reasoning.delta', text, stepIndex: request.stepIndex })
        .catch(() => undefined)
    }
  }
  for (;;) {
    try {
      return { status: 'ok', response: await input.gateway.chat(chatInput) }
    } catch (error) {
      if (isContextOverflowError(error)) return { status: 'context_overflow' }
      const decision = await nextChatAttempt(input, request, error, attempt, maxRetries, baseMs)
      if (decision.kind === 'done') return decision.result
      attempt = decision.attempt
    }
  }
}
