export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: Buffer }

export interface ChatToolCall {
  id: string
  name: string
  argumentsJson: string
}

export interface ChatToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ChatMessage {
  role: ChatRole
  content: string | ChatContentPart[]
  toolCalls?: ChatToolCall[]
  toolCallId?: string
}

export interface ChatRequest {
  messages: ChatMessage[]
  model?: string
  temperature?: number
  maxTokens?: number
  responseFormat?: 'json' | ChatJsonSchemaFormat
  promptCacheKey?: string
  tools?: ChatToolSpec[]
  toolChoice?: 'auto' | 'none'
}

export interface ChatUsage {
  inputTokens: number | null
  outputTokens: number | null
}

export interface ChatJsonSchemaFormat {
  type: 'json_schema'
  name: string
  strict: true
  schema: Record<string, unknown>
}

export type ChatFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other'

export interface ChatResult {
  text: string
  model: string
  providerRequestId: string | null
  usage: ChatUsage | null
  toolCalls?: ChatToolCall[]
  finishReason?: ChatFinishReason
}

export interface ImageReference {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  data: Buffer
  role?: string
  weight?: number
  note?: string
}

export interface ImageRequest {
  prompt: string
  negativePrompt?: string
  referenceImages?: ImageReference[]
  count?: number
  size: string
  seed?: number
}

export interface GeneratedImage {
  data: Buffer
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  sha256: string
  width: number
  height: number
}

export interface ImageResult {
  images: GeneratedImage[]
  model: string
  providerRequestId: string | null
}

export interface ProviderRequestContext {
  requestId: string
  signal?: AbortSignal
  timeoutMs?: number
}

/** 流式聊天把可见文本与 reasoning 分开；工具调用仍只随最终结果出现。 */
export type ChatStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'completed'; result: ChatResult }

export interface ChatProvider {
  readonly kind: 'chat'
  generate(request: ChatRequest, context: ProviderRequestContext): Promise<ChatResult>
  /** 可选流式能力；未实现时调用方回退到 generate 并在完成后一次性拿到全文。 */
  generateStream?(request: ChatRequest, context: ProviderRequestContext): AsyncIterable<ChatStreamEvent>
}

export interface ImageProvider {
  readonly kind: 'image'
  generate(request: ImageRequest, context: ProviderRequestContext): Promise<ImageResult>
}
