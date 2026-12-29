import { AgentRuntimeError } from '../agent/errors'

/** 模型可见错误摘要的长度上限；完整结构化诊断只进入调用审计。 */
export const TOOL_DETAIL_MAX_CHARS = 500

/** 单次调用的审计诊断序列化字节上限；超出时保留截断标记与文本前缀。 */
export const TOOL_DIAGNOSTICS_MAX_BYTES = 16 * 1024

/** 单次工具调用可追加的后续上下文条数与单条字符上限。 */
export const TOOL_ADDITIONAL_CONTEXT_MAX_ITEMS = 8

export const TOOL_ADDITIONAL_CONTEXT_MAX_CHARS = 2000

/** 宿主把自身错误类型映射为运行时错误的注入点；agent-runtime 不依赖宿主错误实现。 */
export type ToolErrorNormalizer = (error: unknown) => AgentRuntimeError | null

function stringOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function sliceUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let end = text.length
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.8)
  }
  return text.slice(0, end)
}

/**
 * 工具错误统一进入运行时错误契约；未识别异常收敛到 TOOL_EXECUTION_BLOCKED，
 * 可选的 reason 只用于区分阻止来源，不携带异常 message 或堆栈。
 */
export function normalizeToolError(
  error: unknown,
  normalizer?: ToolErrorNormalizer,
  fallbackReason?: string
): AgentRuntimeError {
  if (error instanceof AgentRuntimeError) return error
  const normalized = normalizer?.(error)
  if (normalized instanceof AgentRuntimeError) return normalized
  return new AgentRuntimeError(
    'TOOL_EXECUTION_BLOCKED',
    fallbackReason === undefined ? {} : { reason: fallbackReason }
  )
}

function detailOf(error: AgentRuntimeError): string | undefined {
  const details = typeof error.details === 'object' && error.details !== null ? error.details : {}
  const parts: string[] = []
  const explicitDetail = stringOf(details['detail'])
  if (explicitDetail !== null) {
    parts.push(explicitDetail)
  } else {
    const reason = stringOf(details['reason'])
    if (reason !== null) parts.push(reason)
    const exitCode = details['exitCode']
    if (typeof exitCode === 'number' || (typeof exitCode === 'string' && exitCode.length > 0)) {
      parts.push(`exit:${String(exitCode)}`)
    }
    const signal = stringOf(details['signal'])
    if (signal !== null) parts.push(`signal:${signal}`)
  }
  const stderrPreview = stringOf(details['stderrPreview'])
  if (stderrPreview !== null) parts.push(stderrPreview)
  if (parts.length === 0) return undefined
  return parts.join('\n').slice(0, TOOL_DETAIL_MAX_CHARS)
}

function diagnosticsOf(error: AgentRuntimeError): Record<string, unknown> | undefined {
  const details = error.details
  if (typeof details !== 'object' || details === null || Object.keys(details).length === 0) {
    return undefined
  }
  let serialized: string
  try {
    const json = JSON.stringify(details)
    if (typeof json !== 'string') {
      return { truncated: true, reason: 'diagnostics_not_serializable' }
    }
    serialized = json
  } catch {
    return { truncated: true, reason: 'diagnostics_not_serializable' }
  }
  if (Buffer.byteLength(serialized, 'utf8') <= TOOL_DIAGNOSTICS_MAX_BYTES) {
    return JSON.parse(serialized) as Record<string, unknown>
  }
  return {
    truncated: true,
    preview: sliceUtf8(serialized, TOOL_DIAGNOSTICS_MAX_BYTES - 64)
  }
}

export interface ToolFailureSummary {
  code: string
  detail?: string
  diagnostics?: Record<string, unknown>
}

/** 把运行时错误拆成模型可见摘要与仅供审计的完整诊断。 */
export function summarizeToolFailure(error: AgentRuntimeError): ToolFailureSummary {
  const detail = detailOf(error)
  const diagnostics = diagnosticsOf(error)
  return {
    code: error.code,
    ...(detail === undefined ? {} : { detail }),
    ...(diagnostics === undefined ? {} : { diagnostics })
  }
}

/** 规范化 post-tool hook 追加的上下文：逐条裁剪、去重、限条数。 */
export function normalizeAdditionalContexts(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined || values.length === 0) return undefined
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text.length === 0 || seen.has(text)) continue
    seen.add(text)
    normalized.push(text.slice(0, TOOL_ADDITIONAL_CONTEXT_MAX_CHARS))
    if (normalized.length >= TOOL_ADDITIONAL_CONTEXT_MAX_ITEMS) break
  }
  return normalized.length > 0 ? normalized : undefined
}
