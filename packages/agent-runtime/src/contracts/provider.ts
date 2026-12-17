import type {
  AgentMessage,
  AgentUsage,
  ProviderFinishReason,
  ProviderResponseFormat,
  ProviderToolCall
} from './messages'

export interface ProviderToolSpec {
  name: string
  description: string
  parametersJson: Record<string, unknown>
}

export interface ProviderChatInput {
  runId: string
  stepIndex: number
  definitionId: string
  connectionId: string
  modelId: string
  messages: AgentMessage[]
  tools: ProviderToolSpec[]
  maxTokens: number
  responseFormat: ProviderResponseFormat | null
  promptCacheKey?: string
  signal: AbortSignal
  /** 流式期间逐段回调展示文本；无流式能力时只在完成后回调一次完整文本。 */
  onDelta?: (text: string) => void
  /** 推理模型的 thinking 片段；只用于折叠展示，不进入最终可见文本。 */
  onReasoningDelta?: (text: string) => void
}

export interface ProviderChatResult {
  text: string
  toolCalls: ProviderToolCall[]
  usage: AgentUsage | null
  providerRequestId: string | null
  finishReason?: ProviderFinishReason
}

export interface AgentProviderCapabilities {
  structuredOutputs: boolean
  promptCache: boolean
  maxOutputTokens?: number
  contextWindowTokens?: number
  /** Provider 服务端上下文管理能力；工具结果清理与缓存友好清理各自声明。 */
  contextManagement?: {
    toolResultClearing?: boolean
    cacheFriendly?: boolean
  }
}

export interface AgentProviderGateway {
  chat(input: ProviderChatInput): Promise<ProviderChatResult>
  capabilities?(input: { connectionId: string; modelId: string }): Promise<AgentProviderCapabilities>
}
