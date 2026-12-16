export interface ProviderToolCall {
  id: string
  name: string
  argumentsJson: string
}

export interface AgentImagePart {
  assetId: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  data: Buffer
  hash: string
  width?: number
  height?: number
}

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  text: string
  images?: AgentImagePart[]
  toolCalls?: ProviderToolCall[]
  toolCallId?: string
  /** 每步装配的投影、Skill 清单与输出契约；只作为当前请求上下文，不进入后续请求历史。 */
  contextOnly?: true
  /** 从装配消息中保留到后续步骤的用户转向或补充上下文。 */
  retainedText?: string
}

export interface AgentUsage {
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
}

export interface ProviderResponseSchemaFormat {
  type: 'json_schema'
  name: string
  strict: true
  schema: Record<string, unknown>
}

export type ProviderResponseFormat = 'json' | ProviderResponseSchemaFormat
export type ProviderFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other'

/** 剥掉图片字节，只保留资产引用，供请求 hash 与事件持久化使用。 */
export function serializableMessages(messages: AgentMessage[]): unknown {
  return messages.map((message) => ({
    role: message.role,
    text: message.text,
    images: (message.images ?? []).map((image) => ({
      assetId: image.assetId,
      mimeType: image.mimeType,
      hash: image.hash
    })),
    ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {})
  }))
}
