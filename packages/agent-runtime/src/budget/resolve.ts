import type { AgentDefinitionLimits } from '../contracts'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '../context/tokens'

/** 单次请求的默认输出上限；未知模型回落到保守值。 */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 65_536

/** Provider 未声明输出上限时使用的保守请求值。 */
export const FALLBACK_MAX_OUTPUT_TOKENS = 12_000

/** 为完成输出预留的 token 上限：对齐 Claude COMPACT_MAX_OUTPUT_TOKENS。 */
export const RESERVED_COMPLETION_TOKENS_CAP = 20_000

export interface BudgetCapabilities {
  maxOutputTokens?: number
  contextWindowTokens?: number
}

export interface MessageBudgetInput {
  definitionLimits: Pick<AgentDefinitionLimits, 'maxWallTimeMs' | 'maxOutputTokens' | 'contextBudgetTokens'>
  capabilities: BudgetCapabilities | null
}

export interface ResolvedMessageBudget {
  /** 单次请求可用于输入上下文的 token 上限。 */
  messageBudgetTokens: number
  /** 为本次输出预留的 token，从模型窗口中扣除。 */
  reservedCompletionTokens: number
  source: 'explicit' | 'window' | 'fallback'
  clamped: { requested: number; ceiling: number } | null
  windowUnknown: boolean
}

export interface TokenBudgetInput {
  tokenBudget?: number | undefined
  rolloutTokenLimit?: number | undefined
}

export interface ResolvedTokenBudget {
  /** 未配置且无账本上限时为 undefined，表示不做 token 维度判定。 */
  tokenBudget: number | undefined
  sources: Array<'definition' | 'rollout_budget'>
}

export function effectiveMaxOutputTokens(
  limits: Pick<AgentDefinitionLimits, 'maxOutputTokens'>,
  capabilities: BudgetCapabilities | null
): number {
  const providerCap = capabilities?.maxOutputTokens
  const requested =
    limits.maxOutputTokens ??
    (providerCap === undefined
      ? FALLBACK_MAX_OUTPUT_TOKENS
      : Math.min(providerCap, DEFAULT_MODEL_MAX_OUTPUT_TOKENS))
  return providerCap === undefined ? requested : Math.min(requested, providerCap)
}

/**
 * 解析单次请求的输入上下文预算：模型窗口优先（扣除输出预留，对齐 DeepSeek messageBudgetTokens /
 * Claude reservedTokensForSummary），显式定义上限只作更紧的上限；窗口未知时才回落 32k。
 */
export function resolveMessageBudget(input: MessageBudgetInput): ResolvedMessageBudget {
  const effectiveMaxOutput = effectiveMaxOutputTokens(input.definitionLimits, input.capabilities)
  const reservedCompletionTokens = Math.min(effectiveMaxOutput, RESERVED_COMPLETION_TOKENS_CAP)
  const window = input.capabilities?.contextWindowTokens
  const explicit = input.definitionLimits.contextBudgetTokens
  if (window !== undefined) {
    const usable = Math.max(1, window - reservedCompletionTokens)
    const messageBudgetTokens = Math.min(explicit ?? usable, usable)
    return {
      messageBudgetTokens,
      reservedCompletionTokens,
      source: explicit === undefined ? 'window' : 'explicit',
      clamped: explicit !== undefined && explicit > usable ? { requested: explicit, ceiling: usable } : null,
      windowUnknown: false
    }
  }
  return {
    messageBudgetTokens: explicit ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
    reservedCompletionTokens,
    source: explicit === undefined ? 'fallback' : 'explicit',
    clamped: null,
    windowUnknown: true
  }
}

/** 解析跨轮累计 token 上限：定义与共享预算上限取最小；没有配置就保持无上限。 */
export function resolveTokenBudget(input: TokenBudgetInput): ResolvedTokenBudget {
  const caps: Array<{ value: number; source: 'definition' | 'rollout_budget' }> = []
  if (input.tokenBudget !== undefined) {
    caps.push({ value: input.tokenBudget, source: 'definition' })
  }
  if (input.rolloutTokenLimit !== undefined) {
    caps.push({ value: input.rolloutTokenLimit, source: 'rollout_budget' })
  }
  if (caps.length === 0) return { tokenBudget: undefined, sources: [] }
  const tokenBudget = Math.min(...caps.map((cap) => cap.value))
  const sources = [...new Set(caps.filter((cap) => cap.value === tokenBudget).map((cap) => cap.source))]
  return { tokenBudget, sources }
}
