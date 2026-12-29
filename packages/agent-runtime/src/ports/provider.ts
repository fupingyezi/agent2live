import type {
  AgentMessage,
  AgentUsage,
  ProviderFinishReason,
  ProviderResponseFormat,
  ProviderToolCall
} from '../loop/messages'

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

/** Model-specific local estimate of the complete provider tool envelope; no network requests. */
export type ToolTokenEstimator = (tools: readonly ProviderToolSpec[]) => number

export interface AgentProviderCapabilities {
  estimateToolTokens?: ToolTokenEstimator
  /** Snapshot of the observed input estimate ratio for this connection/model. */
  inputTokenEstimateRatio?: number
  recordInputTokenEstimateRatio?: (ratio: number) => void
  maxOutputTokens?: number
  contextWindowTokens?: number
}

export interface AgentProviderGateway {
  chat(input: ProviderChatInput): Promise<ProviderChatResult>
  capabilities?(input: { connectionId: string; modelId: string }): Promise<AgentProviderCapabilities>
}
