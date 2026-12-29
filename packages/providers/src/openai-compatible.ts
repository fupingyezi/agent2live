import { postJson, postTextStream, type ProviderTextStream } from './http'
import {
  ProviderError,
  providerCodeFromBody,
  providerContentFilteredError,
  providerMessageFromValue,
  type ProviderErrorCode
} from './errors'
import type {
  ChatMessage,
  ChatFinishReason,
  ChatProvider,
  ChatRequest,
  ChatResult,
  ChatStreamEvent,
  ChatToolCall,
  ChatToolSpec,
  ChatUsage,
  ProviderRequestContext
} from './types'

export interface OpenAIChatConfig {
  baseUrl: string
  apiKey: string
  model: string
}

function dataUrl(mimeType: string, data: Buffer): string {
  return `data:${mimeType};base64,${data.toString('base64')}`
}

interface ToolWireNames {
  tools: ChatToolSpec[]
  /** 运行时工具 ID → 线上函数名；历史消息里的调用也走同一映射。 */
  wire(name: string): string
  /** 线上函数名 → 运行时工具 ID；未知名称原样返回。 */
  restore(name: string): string
}

function sanitizeToolName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '_')
  return sanitized.length > 0 ? sanitized : 'tool'
}

function isSchemaNode(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 定长 tuple 的分支类型一致时折叠为该类型，否则用 anyOf 保留各位置的分支。 */
function tupleItemsSchema(branches: readonly unknown[]): Record<string, unknown> {
  const types = branches.map((branch) => (isSchemaNode(branch) ? branch.type : undefined))
  const uniform = branches.length > 0 && types.every((type) => typeof type === 'string' && type === types[0])
  if (uniform) return { type: types[0] }
  return { anyOf: branches.map(normalizeToolSchema) }
}

/**
 * JSON Schema draft-07 用 `items: [a, b]` 表达定长 tuple，而 OpenAI 兼容端点
 * （DeepSeek 实测）要求 `items` 必须是对象，一个工具不合规就会拒绝整批 tools。
 * 这里折叠成单一 items + minItems/maxItems；`additionalItems` 允许变长时退化为该 schema。
 */
function normalizeToolSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeToolSchema)
  if (!isSchemaNode(node)) return node
  const tuple = Array.isArray(node.items)
    ? node.items
    : Array.isArray(node.prefixItems)
      ? node.prefixItems
      : null
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (tuple !== null && (key === 'items' || key === 'prefixItems' || key === 'additionalItems')) continue
    normalized[key] = normalizeToolSchema(value)
  }
  if (tuple === null) return normalized
  if (isSchemaNode(node.additionalItems)) {
    normalized.items = normalizeToolSchema(node.additionalItems)
    return normalized
  }
  normalized.items = tuple.length > 0 ? tupleItemsSchema(tuple) : {}
  if (typeof node.minItems !== 'number') normalized.minItems = tuple.length
  if (typeof node.maxItems !== 'number') normalized.maxItems = tuple.length
  return normalized
}

/**
 * OpenAI 兼容端点只接受 [A-Za-z0-9_-] 的函数名，而运行时工具 ID 使用点分命名，
 * 因此以稳定的线上名发送并在响应中映射回原 ID。线上名冲突时按出现顺序追加后缀；
 * 历史 assistant 消息中的工具调用复用同一张映射表，保证多轮请求名称一致。
 * 入参 schema 同时按端点要求补齐 tuple 写法，避免单个工具导致整批 tools 被拒。
 */
function toolWireNames(tools: readonly ChatToolSpec[] | undefined): ToolWireNames {
  const originalByWire = new Map<string, string>()
  const wireByOriginal = new Map<string, string>()
  const wireTools: ChatToolSpec[] = []
  for (const tool of tools ?? []) {
    const base = sanitizeToolName(tool.function.name)
    let wire = base
    let suffix = 2
    while (originalByWire.has(wire) && originalByWire.get(wire) !== tool.function.name) {
      wire = `${base}_${suffix}`
      suffix += 1
    }
    originalByWire.set(wire, tool.function.name)
    wireByOriginal.set(tool.function.name, wire)
    wireTools.push({
      ...tool,
      function: {
        ...tool.function,
        name: wire,
        parameters: normalizeToolSchema(tool.function.parameters) as Record<string, unknown>
      }
    })
  }
  return {
    tools: wireTools,
    wire: (name) => wireByOriginal.get(name) ?? sanitizeToolName(name),
    restore: (name) => originalByWire.get(name) ?? name
  }
}

/** Reuse the actual outgoing tool transformation for context-budget estimation. */
export function openAIWireTools(tools: readonly ChatToolSpec[]): ChatToolSpec[] {
  return toolWireNames(tools).tools
}

function toOpenAIMessage(
  message: ChatMessage,
  wireToolName: (name: string) => string
): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId ?? null, content: message.content }
  }
  const body: Record<string, unknown> = {
    role: message.role,
    content:
      typeof message.content === 'string'
        ? message.content
        : message.content.map((part) =>
            part.type === 'text'
              ? { type: 'text', text: part.text }
              : { type: 'image_url', image_url: { url: dataUrl(part.mimeType, part.data) } }
          )
  }
  if (message.toolCalls && message.toolCalls.length > 0) {
    body.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: wireToolName(call.name), arguments: call.argumentsJson }
    }))
  }
  return body
}

function toolCallsFrom(
  message: { tool_calls?: unknown },
  restoreToolName: (name: string) => string
): ChatToolCall[] {
  if (!Array.isArray(message.tool_calls)) return []
  return message.tool_calls
    .filter(
      (call): call is { id?: unknown; function?: { name?: unknown; arguments?: unknown } } =>
        Boolean(call) && typeof call === 'object'
    )
    .map((call, index) => ({
      id: typeof call.id === 'string' ? call.id : `call_${index + 1}`,
      name: restoreToolName(typeof call.function?.name === 'string' ? call.function.name : ''),
      argumentsJson: typeof call.function?.arguments === 'string' ? call.function.arguments : '{}'
    }))
    .filter((call) => call.name.length > 0)
}

function requestBody(
  request: ChatRequest,
  defaultModel: string,
  stream: boolean,
  names: ToolWireNames,
  includeUsage = false
): Record<string, unknown> {
  return {
    model: request.model ?? defaultModel,
    messages: request.messages.map((message) => toOpenAIMessage(message, names.wire)),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
    ...(names.tools.length > 0 ? { tools: names.tools, tool_choice: request.toolChoice ?? 'auto' } : {}),
    ...(stream ? { stream: true } : {}),
    // 多数兼容实现只在显式请求时于终帧返回 usage；不支持该字段的实现由 400 回退兜底。
    ...(stream && includeUsage ? { stream_options: { include_usage: true } } : {})
  }
}

function finishReasonOf(value: unknown): ChatFinishReason {
  if (value === 'content_filter' || value === 'content_filtered') return 'content_filter'
  if (value === 'stop' || value === 'length' || value === 'tool_calls') return value
  return 'other'
}

/** 内容审查拒绝即使带有部分文本也不能当成功结果；统一在流式与非流式路径抛出。 */
function failIfContentFiltered(finishReason: ChatFinishReason): void {
  if (finishReason === 'content_filter') throw providerContentFilteredError(finishReason)
}

/**
 * 空正文是本地判定的失败：message 只用于抛错，providerMessage 让诊断记录能留下原因。
 * reasoning-only 标记出推理模型「只想了没说」这种空响应。
 */
function noTextError(finishReason: ChatFinishReason, reasoningOnly: boolean): ProviderError {
  const message = `provider returned no text (finish_reason=${finishReason}${reasoningOnly ? ', reasoning-only' : ''})`
  return new ProviderError('PROVIDER_INVALID_RESPONSE', message, { providerMessage: message })
}

/**
 * 按行切分 SSE：写入块可能在任意字节处断开，只有完整行才交给调用方；
 * 非 data 字段（注释、event、id）与空载荷不产生事件。
 */
async function* sseDataLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let buffer = ''
  for await (const chunk of chunks) {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const end = newline > 0 && buffer[newline - 1] === '\r' ? newline - 1 : newline
      const line = buffer.slice(0, end)
      buffer = buffer.slice(newline + 1)
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim()
        if (data.length > 0) yield data
      }
      newline = buffer.indexOf('\n')
    }
  }
  const end = buffer.endsWith('\r') ? buffer.length - 1 : buffer.length
  const line = buffer.slice(0, end)
  if (line.startsWith('data:')) {
    const data = line.slice(5).trim()
    if (data.length > 0) yield data
  }
}

interface ToolCallFragment {
  index: number
  id?: string
  name?: string
  arguments?: string
}

/** 流式工具调用片段：缺省 index 时按它在数组中的位置归组。 */
function toolCallFragments(value: unknown): ToolCallFragment[] {
  if (!Array.isArray(value)) return []
  const fragments: ToolCallFragment[] = []
  value.forEach((entry, position) => {
    if (!entry || typeof entry !== 'object') return
    const call = entry as {
      index?: unknown
      id?: unknown
      function?: { name?: unknown; arguments?: unknown }
    }
    fragments.push({
      index: typeof call.index === 'number' && Number.isInteger(call.index) ? call.index : position,
      ...(typeof call.id === 'string' ? { id: call.id } : {}),
      ...(typeof call.function?.name === 'string' ? { name: call.function.name } : {}),
      ...(typeof call.function?.arguments === 'string' ? { arguments: call.function.arguments } : {})
    })
  })
  return fragments
}

interface AggregatedToolCall {
  id: string
  name: string
  arguments: string
}

/** 同一 index 的 id、name 与 arguments 都是可跨块拆分的片段，按到达顺序拼接。 */
function mergeToolCallFragments(
  calls: Map<number, AggregatedToolCall>,
  fragments: readonly ToolCallFragment[]
): void {
  for (const fragment of fragments) {
    const call = calls.get(fragment.index) ?? { id: '', name: '', arguments: '' }
    if (fragment.id !== undefined) call.id += fragment.id
    if (fragment.name !== undefined) call.name += fragment.name
    if (fragment.arguments !== undefined) call.arguments += fragment.arguments
    calls.set(fragment.index, call)
  }
}

function completedToolCalls(
  calls: Map<number, AggregatedToolCall>,
  restoreToolName: (name: string) => string
): ChatToolCall[] {
  return [...calls.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([index, call]) => ({
      id: call.id.length > 0 ? call.id : `call_${index + 1}`,
      name: restoreToolName(call.name),
      argumentsJson: call.arguments.length > 0 ? call.arguments : '{}'
    }))
    .filter((call) => call.name.length > 0)
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function cachedTokensOf(usage: Record<string, unknown>, inputTokens: number | null): number | null {
  if (inputTokens === null) return null
  const promptDetails = recordOf(usage.prompt_tokens_details)
  const inputDetails = recordOf(usage.input_tokens_details)
  const candidates = [
    usage.prompt_cache_hit_tokens,
    promptDetails?.cached_tokens,
    inputDetails?.cached_tokens,
    usage.cached_tokens
  ]
  const raw = candidates.find((value) => value !== undefined && value !== null)
  const cached = nonNegativeInteger(raw)
  if (cached === null || cached > inputTokens) return null
  return cached
}

function chatUsageOf(value: unknown): ChatUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const usage = value as Record<string, unknown>
  const inputTokens = nonNegativeInteger(usage.prompt_tokens)
  const outputTokens = nonNegativeInteger(usage.completion_tokens)
  const cachedInputTokens = cachedTokensOf(usage, inputTokens)
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === null ? {} : { cachedInputTokens })
  }
}

/** 流中的错误帧没有 HTTP 状态；按上游错误码与正文归类到既有 Provider 错误码。 */
function streamErrorCode(payload: Record<string, unknown>): ProviderErrorCode {
  const serialized = JSON.stringify(payload)
  const code = providerCodeFromBody(serialized) ?? ''
  if (/rate.?limit/i.test(code)) return 'PROVIDER_RATE_LIMITED'
  if (/(auth|api.?key|invalid_key)/i.test(code)) return 'PROVIDER_AUTH_FAILED'
  if (/(content|policy|sensitive|moderation|safety)/i.test(serialized)) {
    return 'PROVIDER_CONTENT_REJECTED'
  }
  if (/(invalid.?request|context.?length|bad.?request)/i.test(code)) {
    return 'PROVIDER_INVALID_REQUEST'
  }
  return 'PROVIDER_UNAVAILABLE'
}

function textFromContent(content: unknown): string | null {
  if (typeof content === 'string' && content.length > 0) return content
  if (Array.isArray(content)) {
    const parts = content
      .filter(
        (part): part is { type: string; text?: unknown } =>
          Boolean(part) && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
      )
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
    return parts.length > 0 ? parts.join('') : null
  }
  return null
}

export class OpenAIChatProvider implements ChatProvider {
  readonly kind = 'chat' as const

  constructor(private readonly config: OpenAIChatConfig) {
    if (!config.baseUrl || !config.apiKey || !config.model) {
      throw new ProviderError('PROVIDER_INVALID_REQUEST', 'OpenAI-compatible config is incomplete')
    }
  }

  async generate(request: ChatRequest, context: ProviderRequestContext): Promise<ChatResult> {
    const base = this.config.baseUrl.replace(/\/+$/, '')
    const names = toolWireNames(request.tools)
    const { json, headers } = await postJson(
      `${base}/chat/completions`,
      this.config.apiKey,
      requestBody(request, this.config.model, false, names),
      context
    )

    const choices = json.choices
    const first = Array.isArray(choices)
      ? (choices[0] as
          | {
              message?: { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown }
              finish_reason?: unknown
            }
          | undefined)
      : undefined
    const text = textFromContent(first?.message?.content)
    const toolCalls = toolCallsFrom(first?.message ?? {}, names.restore)
    const finishReason = finishReasonOf(first?.finish_reason)
    failIfContentFiltered(finishReason)
    // 输出预算耗尽且没有正文是截断，不是坏响应：保留 finishReason 交给调用方归类。
    if (!text && toolCalls.length === 0 && finishReason !== 'length') {
      const reasoning = first?.message?.reasoning_content
      throw noTextError(finishReason, typeof reasoning === 'string' && reasoning.length > 0)
    }

    return {
      text: text ?? '',
      model: typeof json.model === 'string' ? json.model : (request.model ?? this.config.model),
      providerRequestId: headers.get('x-request-id'),
      finishReason,
      usage: chatUsageOf(json.usage),
      ...(toolCalls.length > 0 ? { toolCalls } : {})
    }
  }

  /**
   * 流式响应逐帧产出文本增量；工具调用按 index 在内部聚合，只随最终结果出现，
   * 因此半截的 arguments 永远不会被调用方当成可执行调用。
   */
  async *generateStream(
    request: ChatRequest,
    context: ProviderRequestContext
  ): AsyncGenerator<ChatStreamEvent> {
    const base = this.config.baseUrl.replace(/\/+$/, '')
    const url = `${base}/chat/completions`
    const names = toolWireNames(request.tools)
    let stream: ProviderTextStream
    try {
      stream = await postTextStream(
        url,
        this.config.apiKey,
        requestBody(request, this.config.model, true, names, true),
        context
      )
    } catch (error) {
      // 只对显式拒绝该字段的 400 回退一次：认证、限流与取消都不能被重试掩盖。
      if (!(error instanceof ProviderError) || error.providerStatus !== 400) throw error
      stream = await postTextStream(
        url,
        this.config.apiKey,
        requestBody(request, this.config.model, true, names),
        context
      )
    }
    let text = ''
    let model = request.model ?? this.config.model
    let usage: ChatUsage | null = null
    let finishReason: ChatFinishReason = 'other'
    // 推理模型的思考片段不进正文；只记下它出现过，空响应时用来区分「只想了没说」。
    let reasoningSeen = false
    const toolCalls = new Map<number, AggregatedToolCall>()
    for await (const data of sseDataLines(stream.chunks)) {
      if (data === '[DONE]') break
      let payload: Record<string, unknown>
      try {
        const parsed = JSON.parse(data) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not a frame')
        }
        payload = parsed as Record<string, unknown>
      } catch {
        throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider returned an invalid stream frame', {
          providerMessage: 'provider returned an invalid stream frame'
        })
      }
      if (payload.error !== undefined) {
        throw new ProviderError(streamErrorCode(payload), 'provider stream failed', {
          providerCode: providerCodeFromBody(data),
          providerMessage: providerMessageFromValue(payload)
        })
      }
      if (typeof payload.model === 'string') model = payload.model
      const frameUsage = chatUsageOf(payload.usage)
      if (frameUsage) usage = frameUsage
      const choices = payload.choices
      const choice = Array.isArray(choices)
        ? (choices[0] as { delta?: unknown; finish_reason?: unknown } | undefined)
        : undefined
      if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReason = finishReasonOf(choice.finish_reason)
      }
      const delta = choice?.delta
      if (!delta || typeof delta !== 'object') continue
      const content = (delta as { content?: unknown }).content
      if (typeof content === 'string' && content.length > 0) {
        text += content
        yield { type: 'text_delta', text: content }
      }
      const reasoning =
        (delta as { reasoning_content?: unknown }).reasoning_content ??
        (delta as { reasoning?: unknown }).reasoning
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        reasoningSeen = true
        yield { type: 'reasoning_delta', text: reasoning }
      }
      mergeToolCallFragments(toolCalls, toolCallFragments((delta as { tool_calls?: unknown }).tool_calls))
    }
    const calls = completedToolCalls(toolCalls, names.restore)
    failIfContentFiltered(finishReason)
    // 输出预算耗尽且没有正文是截断，不是坏响应：保留 finishReason 交给调用方归类。
    if (text.length === 0 && calls.length === 0 && finishReason !== 'length') {
      throw noTextError(finishReason, reasoningSeen)
    }
    yield {
      type: 'completed',
      result: {
        text,
        model,
        providerRequestId: stream.headers.get('x-request-id'),
        usage,
        finishReason,
        ...(calls.length > 0 ? { toolCalls: calls } : {})
      }
    }
  }
}
