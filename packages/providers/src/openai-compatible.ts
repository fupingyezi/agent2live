import { postJson, postTextStream, type ProviderTextStream } from './http'
import { ProviderError, providerCodeFromBody, type ProviderErrorCode } from './errors'
import type {
  ChatMessage,
  ChatFinishReason,
  ChatProvider,
  ChatRequest,
  ChatResult,
  ChatStreamEvent,
  ChatToolCall,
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

function toOpenAIMessage(message: ChatMessage): Record<string, unknown> {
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
      function: { name: call.name, arguments: call.argumentsJson }
    }))
  }
  return body
}

function toolCallsFrom(message: { tool_calls?: unknown }): ChatToolCall[] {
  if (!Array.isArray(message.tool_calls)) return []
  return message.tool_calls
    .filter(
      (call): call is { id?: unknown; function?: { name?: unknown; arguments?: unknown } } =>
        Boolean(call) && typeof call === 'object'
    )
    .map((call, index) => ({
      id: typeof call.id === 'string' ? call.id : `call_${index + 1}`,
      name: typeof call.function?.name === 'string' ? call.function.name : '',
      argumentsJson: typeof call.function?.arguments === 'string' ? call.function.arguments : '{}'
    }))
    .filter((call) => call.name.length > 0)
}

function requestBody(
  request: ChatRequest,
  defaultModel: string,
  stream: boolean,
  includeUsage = false
): Record<string, unknown> {
  return {
    model: request.model ?? defaultModel,
    messages: request.messages.map(toOpenAIMessage),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.promptCacheKey === undefined ? {} : { prompt_cache_key: request.promptCacheKey }),
    ...(request.responseFormat === 'json'
      ? { response_format: { type: 'json_object' } }
      : request.responseFormat === undefined
        ? {}
        : {
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: request.responseFormat.name,
                strict: request.responseFormat.strict,
                schema: request.responseFormat.schema
              }
            }
          }),
    ...(request.tools && request.tools.length > 0
      ? { tools: request.tools, tool_choice: request.toolChoice ?? 'auto' }
      : {}),
    ...(stream ? { stream: true } : {}),
    // 多数兼容实现只在显式请求时于终帧返回 usage；不支持该字段的实现由 400 回退兜底。
    ...(stream && includeUsage ? { stream_options: { include_usage: true } } : {})
  }
}

function finishReasonOf(value: unknown): ChatFinishReason {
  if (value === 'stop' || value === 'length' || value === 'tool_calls') return value
  return 'other'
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

function completedToolCalls(calls: Map<number, AggregatedToolCall>): ChatToolCall[] {
  return [...calls.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([index, call]) => ({
      id: call.id.length > 0 ? call.id : `call_${index + 1}`,
      name: call.name,
      argumentsJson: call.arguments.length > 0 ? call.arguments : '{}'
    }))
    .filter((call) => call.name.length > 0)
}

function usageOf(value: unknown): ChatUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const usage = value as { prompt_tokens?: unknown; completion_tokens?: unknown }
  return {
    inputTokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
    outputTokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null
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
    const { json, headers } = await postJson(
      `${base}/chat/completions`,
      this.config.apiKey,
      requestBody(request, this.config.model, false),
      context
    )

    const choices = json.choices
    const first = Array.isArray(choices)
      ? (choices[0] as
          | { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }
          | undefined)
      : undefined
    const text = textFromContent(first?.message?.content)
    const toolCalls = toolCallsFrom(first?.message ?? {})
    if (!text && toolCalls.length === 0) {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider returned no text')
    }

    const usage = json.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined
    return {
      text: text ?? '',
      model: typeof json.model === 'string' ? json.model : (request.model ?? this.config.model),
      providerRequestId: headers.get('x-request-id'),
      finishReason: finishReasonOf(first?.finish_reason),
      usage: usage
        ? {
            inputTokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
            outputTokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null
          }
        : null,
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
    let stream: ProviderTextStream
    try {
      stream = await postTextStream(
        url,
        this.config.apiKey,
        requestBody(request, this.config.model, true, true),
        context
      )
    } catch (error) {
      // 只对显式拒绝该字段的 400 回退一次：认证、限流与取消都不能被重试掩盖。
      if (!(error instanceof ProviderError) || error.providerStatus !== 400) throw error
      stream = await postTextStream(
        url,
        this.config.apiKey,
        requestBody(request, this.config.model, true),
        context
      )
    }
    let text = ''
    let model = request.model ?? this.config.model
    let usage: ChatUsage | null = null
    let finishReason: ChatFinishReason = 'other'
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
        throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider returned an invalid stream frame')
      }
      if (payload.error !== undefined) {
        throw new ProviderError(streamErrorCode(payload), 'provider stream failed', {
          providerCode: providerCodeFromBody(data)
        })
      }
      if (typeof payload.model === 'string') model = payload.model
      const frameUsage = usageOf(payload.usage)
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
      mergeToolCallFragments(toolCalls, toolCallFragments((delta as { tool_calls?: unknown }).tool_calls))
    }
    const calls = completedToolCalls(toolCalls)
    if (text.length === 0 && calls.length === 0) {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider returned no text')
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
